// Changes of who may read a Back Office record (docs/back-office.md, "Containers
// and protocol 2"). A write that may change it first notes the records whose
// readers it may change, with who reads them then; once the transaction's writes
// are done, each of those whose readers changed gets an access change at the
// transaction's cursor, with who could read it before. Protocol 2 sends such a
// record to who gained it and its id to who lost it, and nothing to anyone else.
//
// Who reads a record is evaluated as the firm serves it (directorySnapshotRecords):
// for every person the records at hand name (owners, person entries, the people
// of the projects time entries need) and for ANYONE, who stands for every other
// member: the evaluation depends on nothing else about a member.

import { and, eq, inArray, sql } from "drizzle-orm";
import {
  BACK_OFFICE_FOLLOW_DEPTH,
  backOfficeAccessRule,
  backOfficeProjectAllowed,
  backOfficeRecordRole,
  backOfficeRelationIds,
  backOfficeSharing,
  canonicalBackOfficeAudit,
  z,
  type BackOfficeAccessLookup,
  type BackOfficeModel,
  type BackOfficeRecord,
} from "../contract/index.ts";
import type { Tx } from "../db/client.ts";
import { backOfficeAccessChanges, backOfficeRecordIndex, backOfficeRecords, projects } from "../db/schema.ts";
import { projectVisible } from "../projects/access.ts";
import { parseDirectoryRecord } from "./permissions.ts";
import { accessRecords, recordsById } from "./sync-page.ts";
import { firmFinance } from "./finance.ts";
import { isInternalBillingObject, recordData } from "./timesheet-storage.ts";

/** Who reads a record: a listed person as listed, every other member as `others`. */
export const BackOfficeReadersSchema = z.object({ others: z.boolean(), users: z.record(z.string(), z.boolean()) });
export type BackOfficeReaders = z.infer<typeof BackOfficeReadersSchema>;
export const readsRecord = (readers: BackOfficeReaders, userId: string) =>
  Object.hasOwn(readers.users, userId) ? readers.users[userId] : readers.others;

/** A user id no member has: every member the records do not name. */
const ANYONE = "legalwork:anyone";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const chunks = <T>(items: T[], size = 1000) => Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
const projectOf = (record: BackOfficeRecord) =>
  (record.objectId === "timeEntries" || record.objectId === "projectLinks") && typeof record.values.projectId === "string" ? record.values.projectId : null;

/** Whether a write changes who may read another record: a link some record is followed by, or follows. */
export function changesFollowing(model: BackOfficeModel, before: BackOfficeRecord | undefined, after: BackOfficeRecord) {
  if (model.templateVersion >= 14 && after.objectId === "folderLinks" &&
    (before?.values.visibility !== after.values.visibility || before?.archivedAt !== after.archivedAt)) return true;
  return model.objects.some(object => {
    const follow = backOfficeAccessRule(object).follow;
    if (!follow || (follow.objectId ?? object.id) !== after.objectId) return false;
    if (!follow.objectId && !(before && (backOfficeSharing(before).follows || backOfficeSharing(after).follows))) return false;
    return canonicalBackOfficeAudit(before?.values[follow.fieldId] ?? null) !== canonicalBackOfficeAudit(after.values[follow.fieldId] ?? null);
  });
}

/** Whether writing `after` over `before` may change who reads some record (it, or what depends on it). */
export function mayChangeAccess(model: BackOfficeModel, before: BackOfficeRecord | undefined, after: BackOfficeRecord) {
  if (!before) return after.objectId === "projects" || changesFollowing(model, before, after);
  return before.ownerId !== after.ownerId || before.access !== after.access || canonicalBackOfficeAudit(before.members) !== canonicalBackOfficeAudit(after.members) ||
    canonicalBackOfficeAudit(backOfficeSharing(before)) !== canonicalBackOfficeAudit(backOfficeSharing(after)) ||
    before.values.matter !== after.values.matter || before.values.projectId !== after.values.projectId || changesFollowing(model, before, after);
}

/** Role lookups over records at hand, by id and by the links naming one. */
function lookupOf(records: BackOfficeRecord[]): BackOfficeAccessLookup {
  const byId = new Map<string, BackOfficeRecord>(), links = new Map<string, BackOfficeRecord[]>();
  for (const record of records) {
    byId.set(record.id, record);
    for (const [fieldId, value] of Object.entries(record.values))
      for (const id of backOfficeRelationIds(value)) {
        const key = `${record.objectId}\n${fieldId}\n${id}`;
        links.set(key, [...(links.get(key) ?? []), record]);
      }
  }
  return { record: id => byId.get(id), linking: (objectId, fieldId, id) => links.get(`${objectId}\n${fieldId}\n${id}`) ?? [] };
}

/** Who reads each of these records now, as the firm serves them. */
async function readersOf(tx: Tx, orgId: string, model: BackOfficeModel, records: BackOfficeRecord[]) {
  const all = [...records, ...await accessRecords(tx, orgId, model, records)];
  const lookup = lookupOf(all);
  const people = new Set<string>();
  for (const record of all) {
    people.add(record.ownerId);
    for (const entry of backOfficeSharing(record).entries) if (entry.kind === "user") people.add(entry.id);
  }
  // Time entries and project links need their project: who sees which of those.
  const bound = [...new Set(records.flatMap(record => projectOf(record) ?? []))].filter(id => uuid.test(id));
  const visible = new Map<string, ReadonlySet<string>>();
  if (bound.length) {
    const named = await tx.execute(sql`SELECT owner_user_id AS id FROM projects WHERE org_id = ${orgId} AND id = ANY(${sql.param(bound)}::uuid[])
      UNION SELECT user_id FROM project_members WHERE project_id = ANY(${sql.param(bound)}::uuid[])
      UNION SELECT t.owner_id FROM back_office_record_relations r JOIN back_office_record_index t ON t.org_id = r.org_id AND t.record_id::text = r.target_id
        WHERE r.org_id = ${orgId} AND r.record_id = ANY(${sql.param(bound)}::uuid[])
      UNION SELECT a.principal_id FROM back_office_record_relations r JOIN back_office_record_access a ON a.org_id = r.org_id AND a.record_id::text = r.target_id AND a.kind = 'user'
        WHERE r.org_id = ${orgId} AND r.record_id = ANY(${sql.param(bound)}::uuid[])`);
    for (const row of named.rows) if (typeof row.id === "string") people.add(row.id);
    for (const userId of [...people, ANYONE]) {
      const rows = await tx.select({ id: projects.id }).from(projects).where(and(inArray(projects.id, bound), projectVisible({ orgId, userId })));
      visible.set(userId, new Set(rows.map(row => row.id)));
    }
  }
  // Each with their finance. While it is restricted ANYONE has none, so who has it is named too; one
  // named only for it sees the projects ANYONE sees (no project names them).
  const finance = await firmFinance(tx, orgId), listed = finance.members.filter(id => !people.has(id));
  for (const userId of listed) visible.set(userId, visible.get(ANYONE) ?? new Set());
  const objects = new Set(model.objects.map(object => object.id));
  const none = new Set<string>();
  const reads = (record: BackOfficeRecord, userId: string) => objects.has(record.objectId) && !isInternalBillingObject(record.objectId) &&
    backOfficeRecordRole(record, { userId, model: true, edit: true, finance: userId === ANYONE ? !finance.restricted : finance.has(userId) }, model, lookup) !== null &&
    backOfficeProjectAllowed(record, visible.get(userId) ?? none);
  return new Map(records.map((record): [string, BackOfficeReaders] => {
    const others = reads(record, ANYONE);
    const users: Record<string, boolean> = {};
    for (const userId of [...people, ...listed]) if (reads(record, userId) !== others) users[userId] = !others;
    return [record.id, { others, users }];
  }));
}

/**
 * The records whose readers may change with these (as before and as after the write) and
 * with these projects: they, what names them in `matter` or follows them, what they follow
 * back, and a project's time entries and links, as many links deep as access follows.
 */
async function affected(tx: Tx, orgId: string, model: BackOfficeModel, seeds: BackOfficeRecord[], projectIds: string[]) {
  const found = new Set(seeds.map(record => record.id));
  let round = seeds, bound = projectIds;
  for (let depth = 0; depth <= BACK_OFFICE_FOLLOW_DEPTH + 1 && (round.length || bound.length); depth++) {
    const ids = new Set(round.map(record => record.id));
    const next: BackOfficeRecord[] = [];
    if (ids.size) {
      const naming = await tx.select({ data: recordData() }).from(backOfficeRecords).where(and(eq(backOfficeRecords.orgId, orgId),
        sql`EXISTS (SELECT 1 FROM back_office_record_relations l WHERE l.org_id = ${orgId} AND l.record_id = ${backOfficeRecords.id} AND l.target_id = ANY(${sql.param([...ids])}::text[]))`));
      for (const record of naming.map(row => parseDirectoryRecord(row.data))) {
        const object = model.objects.find(item => item.id === record.objectId);
        const follow = object && backOfficeSharing(record).follows ? backOfficeAccessRule(object).follow : undefined;
        if ((typeof record.values.matter === "string" && ids.has(record.values.matter)) ||
            (follow && !follow.objectId && backOfficeRelationIds(record.values[follow.fieldId]).some(id => ids.has(id)))) next.push(record);
      }
      // What follows these from the other side: the records they name in a relation that a type follows back.
      const back = new Map<string, string>();
      for (const record of round) for (const object of model.objects) {
        const follow = backOfficeAccessRule(object).follow;
        if (follow?.objectId === record.objectId) for (const id of backOfficeRelationIds(record.values[follow.fieldId])) back.set(id, object.id);
      }
      for (const record of await recordsById(tx, orgId, back.keys()))
        if (back.get(record.id) === record.objectId && backOfficeSharing(record).follows) next.push(record);
    }
    // A project's time entries and links, which need it.
    const projectIdsNow = [...bound, ...round.filter(record => record.objectId === "projects").map(record => record.id)];
    if (projectIdsNow.length) {
      const rows = await tx.select({ data: recordData() }).from(backOfficeRecords).where(and(eq(backOfficeRecords.orgId, orgId),
        inArray(backOfficeRecords.objectId, ["timeEntries", "projectLinks"]),
        sql`(${backOfficeRecords.data}->'values'->>'projectId' = ANY(${sql.param(projectIdsNow)}::text[]) OR ${backOfficeRecords.data}->'timesheet'->'entry'->>'projectId' = ANY(${sql.param(projectIdsNow)}::text[])
          OR EXISTS (SELECT 1 FROM back_office_time_states t WHERE t.org_id = ${orgId} AND t.id = ${backOfficeRecords.id} AND t.project_id = ANY(${sql.param(projectIdsNow)}::text[])))`));
      next.push(...rows.map(row => parseDirectoryRecord(row.data)));
    }
    bound = [];
    round = next.filter(record => !found.has(record.id) && Boolean(found.add(record.id)));
  }
  return [...found];
}

/** Notes, in one transaction, who read what before its writes; `finish` keeps what changed. */
export function trackAccess(tx: Tx, orgId: string) {
  const before = new Map<string, BackOfficeReaders>();
  const changes = async (model: BackOfficeModel) => {
    const rows = await recordsById(tx, orgId, before.keys());
    const after = await readersOf(tx, orgId, model, rows);
    return rows.flatMap(row => {
      const was = before.get(row.id), now = after.get(row.id);
      return was && now && canonicalBackOfficeAudit(was) !== canonicalBackOfficeAudit(now) ? [{ recordId: row.id, readers: was }] : [];
    });
  };
  const write = async (changed: { recordId: string; readers: BackOfficeReaders }[], seq: number) => {
    // The time by this service's clock, as a record's `updatedAt`: the old task sync orders by both (old-tasks.ts).
    const recordedAt = new Date();
    for (const part of chunks(changed)) {
      await tx.insert(backOfficeAccessChanges).values(part.map(change => ({ orgId, seq, recordedAt, ...change }))).onConflictDoNothing();
      await tx.update(backOfficeRecordIndex).set({ syncSeq: sql`GREATEST(${backOfficeRecordIndex.syncSeq}, ${seq})` })
        .where(and(eq(backOfficeRecordIndex.orgId, orgId), inArray(backOfficeRecordIndex.recordId, part.map(change => change.recordId))));
    }
  };
  return {
    /** Before these records (as they are about to be written) or projects change: who reads what they may change. */
    async note(model: BackOfficeModel, records: BackOfficeRecord[], projectIds: string[] = []) {
      const current = await recordsById(tx, orgId, records.map(record => record.id));
      const ids = (await affected(tx, orgId, model, [...current, ...records], projectIds)).filter(id => !before.has(id));
      for (const part of chunks(ids))
        for (const [id, readers] of await readersOf(tx, orgId, model, await recordsById(tx, orgId, part))) before.set(id, readers);
    },
    /** The noted records whose readers changed, with who could read them before. */
    changes,
    /** Keeps these as access changes at `seq`. */
    write,
    /** Once the writes are done: an access change at `seq` for each noted record whose readers changed. */
    async finish(model: BackOfficeModel, seq: number) {
      if (before.size) await write(await changes(model), seq);
    },
  };
}
