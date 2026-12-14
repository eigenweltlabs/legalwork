import { ApiError } from "../errors.js";
import { intakeRequest, requireIntakeClient } from "../eigenwelt-intake.js";
import { ensureFreshPlatformToken } from "../eigenwelt-refresh.js";
import { taskStore } from "../task-store.js";
import { removeErasedItemFiles } from "../project-item-records.js";
import { calendarStore } from "../calendar/store.js";
import { announceSyncChange } from "../app-sync-events.js";
import type { ServerConfig } from "../types.js";
import { requireBackOfficePrincipal } from "./accounts.js";
import type { BackOfficeStore } from "./store.js";
import type { BackOfficeActor } from "./schema.js";

/**
 * Erase (docs/back-office.md, "Erase"): whether `actor` may erase the record here. In a firm's directory the
 * firm decides again; its project's switch is read as this computer knows it (unknown: shared).
 */
export async function eraseRefusal(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor, id: string) {
  const record = store.raw(scope, id);
  if (!record || !store.canRead(scope, record, actor)) throw new ApiError(404, "back_office_record", "The record is unavailable.");
  const project = record.values.project;
  const content = record.objectId === "tasks" ? "tasks" : record.objectId === "notes" ? "notes" : record.objectId === "reviews" ? "reviews" : "calendar";
  const shared = typeof project === "string" ? (await taskStore(config)).projectShared(project, content) ?? true : false;
  // This computer's copy of a firm's note or review, kept while the firm's directory does not hold its project: the firm's copy would come back.
  if (scope === "local" && store.db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_item_records'")
      && store.db.get("SELECT 1 FROM project_item_records WHERE record_id = ? AND scope <> 'local'", [id]))
    return { record, refusal: new ApiError(409, "back_office_erase_firm_copy", "This item belongs to your firm's directory. Erase it there once its project syncs again.") };
  return { record, refusal: store.eraseRefusal(scope, actor, record, shared) };
}

/** The firm erases the record (`POST /api/back-office/records/:id/erase`) and answers its tombstone; its refusals as it words them. */
async function firmErase(config: ServerConfig, scope: string, actor: BackOfficeActor, id: string): Promise<unknown> {
  if (!actor.principalKey) throw new ApiError(403, "back_office_firm", "Sign in to your firm to erase this item.");
  await ensureFreshPlatformToken(config);
  const connection = await requireBackOfficePrincipal(config, actor.principalKey);
  if (connection.account?.orgId !== scope)
    throw new ApiError(409, "back_office_account_changed", "The requested directory belongs to another connected account.");
  try {
    return await intakeRequest(requireIntakeClient(connection), "POST", `/api/back-office/records/${encodeURIComponent(id)}/erase`);
  } catch (error) {
    // A firm's server from before erase does not know the route.
    if (error instanceof ApiError && error.status === 404 && error.message !== "The record is unavailable.")
      throw new ApiError(404, "back_office_erase_unsupported", "Erase needs a newer firm server.");
    throw error;
  }
}

/** Erases a record: here in `local`, at the firm in its directory; then this computer's copy and what the task and calendar stores keep of it (BackOfficeStore.onErase). */
export async function eraseRecord(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor, id: string) {
  if (actor.agentId) throw new ApiError(403, "back_office_erase_agent", "Only a person can erase an item: Erase permanently in its panel in Back Office.");
  const { record, refusal } = await eraseRefusal(config, store, scope, actor, id);
  // In a firm's directory the firm decides who may erase (`back_office_erase`); what this computer knows it refuses itself.
  if (refusal && (scope === "local" || refusal.code !== "back_office_erase")) throw refusal;
  // The stores that keep more of it are open, so that their part goes in the erase's transaction.
  await calendarStore(config);
  // A review goes with its earlier runs: the firm erases them with it and answers each one's tombstone.
  const ids = [id, ...record.objectId === "reviews" ? store.runsOf(scope, id).filter(run => !store.isErased(scope, run.id)).map(run => run.id) : []];
  const tombstones: unknown[] = [];
  for (const each of ids) tombstones.push(scope === "local" ? undefined : await firmErase(config, scope, actor, each));
  const erased = store.transaction(() => ids.map((each, index) => store.erase(scope, actor, each, tombstones[index])))[0];
  await (await taskStore(config)).sweepErased();
  // A note's or review's files here go at once.
  if (record.objectId === "notes" || record.objectId === "reviews") await removeErasedItemFiles(config);
  announceSyncChange(config, record.objectId === "tasks" ? "tasks" : "projects");
  return erased;
}
