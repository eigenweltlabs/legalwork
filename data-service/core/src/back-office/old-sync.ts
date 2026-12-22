// LegalWork before records (up to 0.3.37) keeps a project's tasks, calendar entries, notes and Tabular Reviews in
// step with the firm through routes of their own (`/api/intake/tasks`, `/api/projects/:id/calendar`,
// `/api/projects/:id/items`). Once the firm's are Back Office records (a computer with a newer
// LegalWork upgraded the model), those routes read and write the records, so both versions work on
// the same content (docs/back-office.md, "LegalWork before records"). This file holds what the three share.

import { eq } from "drizzle-orm";
import { BackOfficeModelSchema, builtInBackOfficeObject, type BackOfficeModel, type BackOfficeRecord } from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import { backOfficeModels } from "../db/schema.ts";
import type { DataCaller } from "../host/contract.ts";
import { IntakeError } from "../http/errors.ts";
import { backfillProjects } from "../projects/record-sharing.ts";
import { backfillCalendar } from "./calendar-records.ts";
import { backfillFolderConnections } from "./folder-connections.ts";
import { firmFinance } from "./finance.ts";
import { directoryRole } from "./permissions.ts";
import { backfillProjectItems } from "./project-item-records.ts";
import { lockBackOfficeRevisions, withBackOfficeRevisions } from "./revision-history.ts";
import { accessRecords, recordsById } from "./sync-page.ts";
import { backfillPending, backfillTasks, type ProjectContentType } from "./task-records.ts";

async function storedModel(tx: Tx, orgId: string) {
  const [root] = await tx.select({ model: backOfficeModels.model }).from(backOfficeModels).where(eq(backOfficeModels.orgId, orgId));
  return root ? BackOfficeModelSchema.parse(root.model) : null;
}

/**
 * The firm's model once its records of `type` are the truth; null before: the old tables are. While they are
 * being moved the caller is told to try again, as neither has all of them.
 */
export async function recordModel(tx: Tx, orgId: string, type: ProjectContentType): Promise<BackOfficeModel | null> {
  const model = await storedModel(tx, orgId);
  if (!model || !builtInBackOfficeObject(model, type)) return null;
  // At a calendar that is not there those computers go on with the rest of their round; any other answer ends it.
  if (await backfillPending(tx, orgId, model, type)) throw new IntakeError(type === "calendarEntries" ? 404 : 409, type === "calendarEntries" ? "not_found" : "conflict", "The firm is still moving its projects into Back Office. LegalWork tries again shortly.");
  return model;
}

/**
 * An old route's write: `run` gets the firm's model when it has to write records, as the caller's signed change
 * `action`, and null when it has to write the old tables. Either way under the firm's revision lock, which the
 * move into records holds too: a write to the old tables ends before it and is moved, or comes after it.
 */
export function changeContent<T>(caller: DataCaller, type: ProjectContentType, action: string, run: (tx: Tx, model: BackOfficeModel | null) => Promise<T>): Promise<T> {
  return db.transaction(async tx => {
    await lockBackOfficeRevisions(tx, caller.orgId);
    const model = await recordModel(tx, caller.orgId, type);
    return model ? withBackOfficeRevisions(caller, action, tx => run(tx, model), tx) : run(tx, null);
  });
}

/** The caller's role on each of these records, by id; none on what they may not read. */
export async function rolesOn(tx: Tx, caller: Pick<DataCaller, "orgId" | "userId">, model: BackOfficeModel, records: BackOfficeRecord[]) {
  const lookup = new Map([...records, ...await accessRecords(tx, caller.orgId, model, records)].map(record => [record.id, record]));
  const actor = { userId: caller.userId, model: true, edit: true, finance: (await firmFinance(tx, caller.orgId)).has(caller.userId) };
  return new Map(records.flatMap(record => {
    const role = directoryRole(record, lookup, actor, model);
    return role ? [[record.id, role] as const] : [];
  }));
}

/**
 * The project's record, made now if it has none (LegalWork before records makes none for a project it shares), with
 * what waited for it in the old tables. Its content can only be records in one. In a signed change (changeContent).
 */
export async function ensureProjectRecord(tx: Tx, caller: DataCaller, model: BackOfficeModel, projectId: string) {
  if ((await recordsById(tx, caller.orgId, [projectId])).length) return;
  const [root] = await tx.select({ cursor: backOfficeModels.cursor }).from(backOfficeModels).where(eq(backOfficeModels.orgId, caller.orgId)).for("update");
  const seq = root.cursor + 1, only = { projectId };
  if (!(await backfillProjects(tx, caller.orgId, model, seq, projectId)).length) return;
  await backfillTasks(tx, caller.orgId, model, seq, only);
  await backfillCalendar(tx, caller.orgId, model, seq, caller.userId, only);
  await backfillProjectItems(tx, caller.orgId, model, seq, caller.userId, only);
  await backfillFolderConnections(tx, caller.orgId, model, seq, only);
  await tx.update(backOfficeModels).set({ cursor: seq }).where(eq(backOfficeModels.orgId, caller.orgId));
}

/**
 * A project just made at the firm gets its record, once the firm's tasks are records: its people's newer computers
 * put nothing into a project without one. Before that, and while tasks move, the move makes it (backfillProjects).
 */
export async function recordNewProject(caller: DataCaller, projectId: string) {
  await db.transaction(async tx => {
    await lockBackOfficeRevisions(tx, caller.orgId);
    const model = await storedModel(tx, caller.orgId);
    if (!model || !builtInBackOfficeObject(model, "tasks") || await backfillPending(tx, caller.orgId, model, "tasks")) return;
    if ((await recordsById(tx, caller.orgId, [projectId])).length) return;
    await withBackOfficeRevisions(caller, "projects.legacy", tx => ensureProjectRecord(tx, caller, model, projectId), tx);
  });
}
