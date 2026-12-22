// The links between a task or deadline and Back Office records, as LegalWork before records syncs them
// (`/api/back-office/native-links`). Once the firm's tasks (calendar entries) are records (old-sync.ts), a link
// to a matter, client, person or company is a field of the task's own record: served from there, and a change of
// one is written there. Rows of native_record_links keep the links no field takes.

import { createHash } from "node:crypto";
import { z } from "zod";
import { and, eq, isNull, sql } from "drizzle-orm";
import { BackOfficeModelSchema, backOfficeProjectAllowed, backOfficeRoleAllows, isInternalBackOfficeObject, type BackOfficeAccessRole, type BackOfficeRecord } from "../contract/index.ts";
import { LINK_FIELDS, writeContentRecord } from "./task-records.ts";
import { visibleDeadlineRecords } from "./old-calendar.ts";
import { recordModel } from "./old-sync.ts";
import { visibleTaskRecords } from "./old-tasks.ts";
import { lockBackOfficeRevisions, withBackOfficeRevisions } from "./revision-history.ts";
import { db, type Tx } from "../db/client.ts";
import {
  backOfficeModels,
  backOfficeRecords,
  intakeTasks,
  nativeLinkReceipts,
  nativeRecordLinks,
  projectCalendars,
  projects,
} from "../db/schema.ts";
import { projectVisible } from "../projects/access.ts";
import { directoryActor } from "./service.ts";
import { canReadDirectoryRecord, directoryProjectIds, parseDirectoryRecord } from "./permissions.ts";
import { accessRecords } from "./sync-page.ts";
import { recordData } from "./timesheet-storage.ts";
import { taskQuery, visibilityPredicate } from "../tasks/wire.ts";
import { type DataCaller } from "../host/contract.ts";

const edge = z.object({
  kind: z.enum(["task", "deadline"]),
  sourceId: z.uuid(),
  projectKey: z.union([z.literal(""), z.uuid()]),
  recordId: z.uuid(),
});
const state = edge.extend({ present: z.boolean(), generation: z.uuid().nullable() });
export const linkSyncInput = z.object({
  generations: z.boolean().optional(),
  changes: z.array(edge.extend({ stamp: z.uuid(), present: z.boolean(), generation: z.uuid().nullable().optional() })).max(200),
});
type Edge = z.infer<typeof edge>;
function key(row: Edge) {
  return [row.kind, row.projectKey, row.sourceId, row.recordId].join(":");
}
/** The signed history's action for a link an old computer changed. */
const OLD_LINKS = "links.legacy";
const TYPE = { task: "tasks", deadline: "calendarEntries" } as const;

/** The links in the fields of the firm's records of these kinds. */
async function fieldLinks(tx: Tx, orgId: string, kinds: Edge["kind"][]): Promise<Edge[]> {
  if (!kinds.length) return [];
  const rows = await tx.execute(sql`SELECT i.object_id, i.container, i.record_id AS source, lower(r.target_id) AS target FROM back_office_record_index i
    JOIN back_office_record_relations r ON r.org_id = i.org_id AND r.record_id = i.record_id AND r.field_id = ANY(${sql.param([...LINK_FIELDS])}::text[])
    WHERE i.org_id = ${orgId} AND i.object_id = ANY(${sql.param(kinds.map((kind) => TYPE[kind]))}::text[]) AND i.archived_at IS NULL`);
  return rows.rows.flatMap((row) => {
    const kind = row.object_id === TYPE.task ? "task" : "deadline";
    const link = edge.safeParse({ kind, sourceId: row.source, projectKey: kind === "task" ? "" : String(row.container).replace(/^project:/, ""), recordId: row.target });
    return link.success ? [link.data] : [];
  });
}

export async function syncNativeLinks(caller: DataCaller, input: z.infer<typeof linkSyncInput>) {
  return db.transaction(async (tx) => {
    if (input.changes.length) await lockBackOfficeRevisions(tx, caller.orgId);
    if (input.changes.length) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"LegalWork.NativeLinks:" + caller.orgId},0))`);
    const actor = await directoryActor(caller);
    const [definition] = await tx
      .select()
      .from(backOfficeModels)
      .where(eq(backOfficeModels.orgId, caller.orgId));
    const model = definition ? BackOfficeModelSchema.parse(definition.model) : { templateVersion: 0, objects: [] };
    // While they move the caller tries again later: neither the rows nor the records have all links.
    const taskModel = await recordModel(tx, caller.orgId, "tasks"), entryModel = await recordModel(tx, caller.orgId, "calendarEntries");
    const recorded = (kind: Edge["kind"]) => (kind === "task" ? taskModel : entryModel) !== null;
    const fields = (await fieldLinks(tx, caller.orgId, (["task", "deadline"] as const).filter(recorded))).map((row) => ({ ...row, present: true, generation: null }));
    const rows = z
      .array(state)
      .parse(await tx.select().from(nativeRecordLinks).where(eq(nativeRecordLinks.orgId, caller.orgId)));
    const { changes } = input;
    const candidates = [...rows, ...fields, ...changes];
    if (!candidates.length) return input.generations ? { links: [], accepted: [], states: [] } : { links: [], accepted: [] };
    // Each source the caller sees, with its record once it is one and their role on that.
    const sources = new Map<string, { record: BackOfficeRecord | null; role: BackOfficeAccessRole }>();
    const tasks = [...new Set(candidates.filter((e) => e.kind === "task").map((e) => e.sourceId))];
    if (taskModel) for (const [id, task] of await visibleTaskRecords(tx, caller, taskModel, tasks)) sources.set("task::" + id, task);
    else if (tasks.length) {
      const rows = await taskQuery().where(
        and(
          eq(intakeTasks.orgId, caller.orgId),
          isNull(intakeTasks.deletedAt),
          sql`${intakeTasks.id} = ANY(${sql.param(tasks)}::uuid[])`,
          visibilityPredicate(caller),
        ),
      );
      for (const row of rows) sources.set("task::" + row.id, { record: null, role: "edit" });
    }
    const deadlines = [...new Set(candidates.filter((e) => e.kind === "deadline").map((e) => e.sourceId))];
    if (entryModel) for (const [id, entry] of await visibleDeadlineRecords(tx, caller, entryModel, deadlines))
      sources.set("deadline:" + String(entry.record.values.project).toLowerCase() + ":" + id, entry);
    else if (deadlines.length) {
      const rows = await tx
        .select({ id: projectCalendars.id, project: projects.id })
        .from(projectCalendars)
        .innerJoin(projects, eq(projects.id, projectCalendars.projectId))
        .where(
          and(
            sql`${projectCalendars.id} = ANY(${sql.param(deadlines)}::uuid[])`,
            projectVisible(caller),
            sql`coalesce((${projects.scope}->>'calendar')::boolean,true) and ${projectCalendars.data}->>'kind'='deadline' and ${projectCalendars.data}->>'deletedAt' is null`,
          ),
        );
      for (const row of rows) sources.set("deadline:" + row.project + ":" + row.id, { record: null, role: "edit" });
    }
    const objects = new Set(model.objects.filter((o) => !o.archived && !isInternalBackOfficeObject(o.id, model)).map((o) => o.id));
    const getRecords = async (ids: string[]) =>
      ids.length
        ? (
            await tx
              .select({ data: recordData() })
              .from(backOfficeRecords)
              .where(and(eq(backOfficeRecords.orgId, caller.orgId), sql`${backOfficeRecords.id} = ANY(${sql.param(ids)}::uuid[])`))
          ).map((r) => parseDirectoryRecord(r.data))
        : [];
    const records = await getRecords([...new Set(candidates.map((e) => e.recordId))]);
    const parents = await accessRecords(tx, caller.orgId, model, records);
    const byId = new Map([...records, ...parents].map((r) => [r.id, r]));
    const projectIds = records.some(record => typeof record.values.projectId === "string")
      ? await directoryProjectIds(tx, caller) : new Set<string>();
    const targets = new Set(
      records
        .filter((r) => !r.archivedAt && objects.has(r.objectId) && canReadDirectoryRecord(r, byId, actor, model) &&
          backOfficeProjectAllowed(r, projectIds))
        .map((r) => r.id),
    );
    const sourceOf = (e: Edge) => sources.get([e.kind, e.projectKey, e.sourceId].join(":"));
    const allowed = (e: Edge) => sourceOf(e) !== undefined && targets.has(e.recordId);
    /** The field of its source's record a link is in; null for one that is a row. */
    const fieldOf = (e: Edge) => {
      const type = byId.get(e.recordId)?.objectId;
      return recorded(e.kind) && type && LINK_FIELDS.includes(type) ? type : null;
    };
    const links = new Map([...rows.filter((row) => !fieldOf(row)), ...fields].filter(allowed).map((row) => [key(row), row]));
    /** The records whose links change: as they are, and as they are to be. */
    const written = new Map<string, { existing: BackOfficeRecord; next: BackOfficeRecord }>();
    const accepted: string[] = [];
    let changed = false;
    for (const change of changes) {
      if (!actor.edit || !allowed(change)) continue;
      const row = edge.parse(change);
      const hash = createHash("sha256")
        .update(JSON.stringify(change.generation == null ? [key(row), change.present] : [key(row), change.present, change.generation]))
        .digest("hex");
      const receipt = { orgId: caller.orgId, userId: caller.userId, stamp: change.stamp, hash };
      const inserted = await tx
        .insert(nativeLinkReceipts)
        .values(receipt)
        .onConflictDoNothing()
        .returning({ stamp: nativeLinkReceipts.stamp });
      if (!inserted.length) {
        const [previous] = await tx
          .select({ hash: nativeLinkReceipts.hash })
          .from(nativeLinkReceipts)
          .where(
            and(
              eq(nativeLinkReceipts.orgId, caller.orgId),
              eq(nativeLinkReceipts.userId, caller.userId),
              eq(nativeLinkReceipts.stamp, change.stamp),
            ),
          );
        if (previous?.hash === hash) accepted.push(change.stamp);
        continue;
      }
      accepted.push(change.stamp);
      const previous = links.get(key(row)), field = fieldOf(row), source = sourceOf(row);
      if (field && source?.record) {
        // Who may only view the task sees its links as they are again.
        if (change.present === Boolean(previous) || !backOfficeRoleAllows(source.role, "edit")) continue;
        const { existing, next } = written.get(row.sourceId) ?? { existing: source.record, next: source.record }, value = next.values[field];
        const ids = (Array.isArray(value) ? value : []).filter((id) => typeof id === "string" && id.toLowerCase() !== row.recordId.toLowerCase()).map(String);
        if (change.present) ids.push(row.recordId);
        written.set(row.sourceId, { existing, next: { ...next, values: { ...next.values, [field]: ids.length ? ids : null } } });
        if (change.present) links.set(key(row), { ...row, present: true, generation: null });
        else links.delete(key(row));
        continue;
      }
      // A removal starts a new generation. An offline addition based on the
      // preceding generation cannot bring a removed link back on either device.
      if ((previous?.generation ?? null) !== (change.generation ?? null)) continue;
      if (change.present && previous?.present) continue;
      const next = { ...row, present: change.present, generation: change.present ? previous?.generation ?? null : change.stamp };
      await tx.insert(nativeRecordLinks).values({ ...next, orgId: caller.orgId }).onConflictDoUpdate({
        target: [nativeRecordLinks.orgId, nativeRecordLinks.kind, nativeRecordLinks.sourceId, nativeRecordLinks.projectKey, nativeRecordLinks.recordId],
        set: { present: next.present, generation: next.generation },
      });
      links.set(key(row), next);
      changed = true;
    }
    if (written.size) await withBackOfficeRevisions(caller, OLD_LINKS, async (tx) => {
      for (const { existing, next } of written.values()) await writeContentRecord(tx, caller.orgId, next, { existing });
    }, tx);
    if (changed)
      await tx.execute(
        sql`select pg_notify('eigenwelt_sync',${JSON.stringify({ org: caller.orgId, kind: "backOffice" })})`,
      );
    const states = [...links.values()];
    const active = states.filter(row => row.present).map(row => edge.parse(row));
    return input.generations ? { links: active, accepted, states } : { links: active, accepted };
  });
}
