import { ApiError } from "../errors.js";
import { intakeRequest, requireIntakeClient } from "../eigenwelt-intake.js";
import { ensureFreshPlatformToken } from "../eigenwelt-refresh.js";
import { taskStore } from "../task-store.js";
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
  const shared = typeof project === "string" ? (await taskStore(config)).projectShared(project, record.objectId === "tasks" ? "tasks" : "calendar") ?? true : false;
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

/** Erases a record: here in `local`, at the firm in its directory; then this computer's copy and what the task and calendar stores keep of it. */
export async function eraseRecord(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor, id: string) {
  if (actor.agentId) throw new ApiError(403, "back_office_erase_agent", "Only a person can erase an item: Erase permanently in its panel in Back Office.");
  const { record, refusal } = await eraseRefusal(config, store, scope, actor, id);
  // In a firm's directory the firm decides; what this computer does not erase yet it refuses itself.
  if (refusal && (scope === "local" || refusal.code === "back_office_erase_later")) throw refusal;
  const tombstone = scope === "local" ? undefined : await firmErase(config, scope, actor, id);
  const tasks = await taskStore(config);
  const calendar = record.objectId === "calendarEntries" ? await calendarStore(config) : null;
  const erased = store.erase(scope, actor, id, tombstone, () => calendar?.forgetErased(id));
  if (record.objectId === "tasks") await tasks.forgetErased(id);
  announceSyncChange(config, record.objectId === "tasks" ? "tasks" : "projects");
  return erased;
}
