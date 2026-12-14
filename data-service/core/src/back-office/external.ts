// Records from another system at the firm (LegalWork docs/back-office.md, "Records from other
// systems"). A firm's matters (and clients) marked `external` are an index of a practice-management
// system's records: name, file number and client, written only here, as signed revisions at the
// model's next cursor, so every computer gets them by protocol 1 and 2 as any record. Who calls the
// source runs passes over it, one at a time per source and type by lease: each connected computer
// (runner "computer") pages it and uploads the pages here. A full pass archives what it no longer
// saw, within the removal guard. Access keys stay with whoever calls the source: none of these
// answers, records, revisions or errors carries one.
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  BACK_OFFICE_ERASED,
  BackOfficeAgentIdSchema,
  BackOfficeExternalSchema,
  BackOfficeModelSchema,
  BackOfficeRecordSchema,
  ExternalItemSchema,
  assertModelChange,
  backOfficeMatterProject,
  backOfficeMatterProjectUpdate,
  backOfficeNewSharing,
  canonicalBackOfficeAudit,
  defaultBackOfficeModel,
  defaultBackOfficeValues,
  externalChanged,
  externalIndexValues,
  externalSource,
  validateBackOfficeValues,
  withBackOfficeSharing,
  type BackOfficeExternal,
  type BackOfficeModel,
  type BackOfficeObject,
  type BackOfficeRecord,
  type ExternalItem,
  type ExternalProblem,
} from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import { backOfficeExternalPasses, backOfficeExternalRecords, backOfficeExternalSources, backOfficeModels, backOfficeRecords, projects } from "../db/schema.ts";
import { type DataCaller } from "../host/contract.ts";
import { IntakeError } from "../http/errors.ts";
import { externalRecordId } from "./external-ids.ts";
import { matterProjectId } from "./matter-projects.ts";
import { withBackOfficeRevisions } from "./revision-history.ts";
import { directoryActor } from "./service.ts";
import { erasedRecord, recordsById } from "./sync-page.ts";
import { asBackfill } from "./task-records.ts";

/** Who owns what another system brings: no member, as no member owns Intake's tasks. */
export const EXTERNAL_OWNER = "firm:external";
/** A page uploaded at once: within one request's limits. */
export const EXTERNAL_PAGE_ITEMS = 200;
const ObjectIdSchema = z.enum(["matters", "clients"]);
const agent = { agentId: BackOfficeAgentIdSchema.nullable().optional() };
export const ExternalSourceChangeSchema = z.object({
  objectId: ObjectIdSchema, revision: z.number().int().nonnegative(), external: BackOfficeExternalSchema.nullable(),
  accessKey: z.string().min(1).max(4096).optional(), ...agent,
});
const SOURCE_PROBLEMS = z.enum(["unreachable", "refused", "invalid_answer", "too_large", "address", "timeout"]);
export const ExternalPassSchema = z.union([
  z.object({ key: z.uuid(), objectId: ObjectIdSchema, start: z.literal(true), now: z.boolean().optional(), full: z.literal(true).optional(), ...agent }),
  z.object({ key: z.uuid(), objectId: ObjectIdSchema, pass: z.uuid(), items: z.array(ExternalItemSchema).max(EXTERNAL_PAGE_ITEMS), done: z.boolean(),
    confirmRemovals: z.boolean().optional(), ...agent }),
  // A pass that failed at the source: it ends uncompleted, the index as it is.
  z.object({ key: z.uuid(), objectId: ObjectIdSchema, pass: z.uuid(), problem: SOURCE_PROBLEMS, ...agent }),
]);
/**
 * A page's answer, also the closing request's: what this request created or changed (`written`),
 * archived and restored. A computer syncs after a pass only when one of them is above 0.
 */
export type ExternalPageAnswer = {
  written: number; unchanged: number; archived: number; restored: number; refused: { id: string; message: string }[]; heldRemovals: number | null;
};
export type ExternalSourceState = {
  key: string; objectId: "matters" | "clients"; system: string; runner: BackOfficeExternal["runner"]; keySaved: boolean;
  lastUpdatedAt: string | null; lastFullAt: string | null; count: number; problem: { reason: ExternalProblem; at: string } | null;
  heldRemovals: number | null; passActive: boolean;
};

const AGENT = "Only a person can connect, change or disconnect another system, or update its records: the type's Settings in Back Office > Data model.";
const ADMINS = "Only firm administrators may connect, change or disconnect another system.";
const FIRM_RUNNER = "Your firm's server cannot call other systems yet. Choose \"From the computers in your office\".";
const KEY_ON_COMPUTERS = "The access key of a system your office's computers reach stays on each computer. Send the change without it.";
const STALE_MODEL = "The shared model changed. Refresh and review the change.";
const UNAVAILABLE = "This record type is unavailable. Refresh the data model.";
const NOT_CONNECTED = "This system is not connected to this record type. Refresh the data model.";
const LOST = "Another computer is updating these records.";
const KEY_FOR_ADDRESS = "The access key was saved for the old address. Enter it again for the new address.";
const CONFIRM = "Only firm administrators may remove records the other system no longer has.";

const iso = (column: string) => sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const StateRowSchema = z.object({
  last_completed_start: z.string().nullable(), last_full_at: z.string().nullable(), problem: z.enum(["unreachable", "refused", "invalid_answer", "too_large",
    "address", "timeout", "removals_held"]).nullable(), problem_at: z.string().nullable(), held_removals: z.number().nullable(), active: z.boolean(),
});
const CountSchema = z.object({ count: z.number() });
const rows = async <T>(tx: Tx, schema: z.ZodType<T>, query: ReturnType<typeof sql>) => z.array(schema).parse((await tx.execute(query)).rows);

/** Of a source and type: their records here that still come from it and are not archived. */
const current = (orgId: string, key: string, objectId: string) => sql`FROM back_office_external_records e
  JOIN back_office_records r ON r.org_id = e.org_id AND r.id = e.record_id
  WHERE e.org_id = ${orgId} AND e.source_key = ${key} AND e.object_id = ${objectId}
    AND r.data->>'archivedAt' IS NULL AND r.data->>'sourceId' = 'external:' || e.source_key::text || ':' || e.external_id`;

async function sourceState(tx: Tx, orgId: string, object: BackOfficeObject, external: BackOfficeExternal): Promise<ExternalSourceState> {
  const objectId = ObjectIdSchema.parse(object.id);
  const [pass] = await rows(tx, StateRowSchema, sql`SELECT ${iso("last_completed_start")} AS last_completed_start, ${iso("last_full_at")} AS last_full_at,
    problem, ${iso("problem_at")} AS problem_at, held_removals, COALESCE(pass_id IS NOT NULL AND lease_until > now(), false) AS active
    FROM back_office_external_passes WHERE org_id = ${orgId} AND source_key = ${external.key} AND object_id = ${objectId}`);
  const [{ count }] = await rows(tx, CountSchema, sql`SELECT count(*)::int AS count ${current(orgId, external.key, objectId)}`);
  const saved = await tx.select({ key: backOfficeExternalSources.sourceKey }).from(backOfficeExternalSources)
    .where(and(eq(backOfficeExternalSources.orgId, orgId), eq(backOfficeExternalSources.sourceKey, external.key))).limit(1);
  return {
    key: external.key, objectId, system: external.system, runner: external.runner, keySaved: saved.length > 0,
    lastUpdatedAt: pass?.last_completed_start ?? null, lastFullAt: pass?.last_full_at ?? null, count,
    problem: pass?.problem && pass.problem_at ? { reason: pass.problem, at: pass.problem_at } : null,
    heldRemovals: pass?.held_removals ?? null, passActive: pass?.active ?? false,
  };
}

async function storedModel(tx: Tx, orgId: string, lock: boolean) {
  const query = tx.select().from(backOfficeModels).where(eq(backOfficeModels.orgId, orgId));
  const [root] = lock ? await query.for("update") : await query;
  return root && { root, model: BackOfficeModelSchema.parse(root.model) };
}

/** GET /api/back-office/external: the firm's sources, by type; which runners it serves. Members. */
export async function externalSources(caller: DataCaller) {
  await directoryActor(caller);
  return db.transaction(async tx => {
    const stored = await storedModel(tx, caller.orgId, false);
    const sources: ExternalSourceState[] = [];
    for (const object of stored?.model.objects ?? [])
      if (object.external) sources.push(await sourceState(tx, caller.orgId, object, object.external));
    return { sources, runners: ["computer"] };
  });
}

/**
 * PUT /api/back-office/external: connects, changes or disconnects a type's other system (firm
 * admins, never the agent), as a model change at the next revision and cursor. Its records keep
 * their markers on a disconnect: ordinary records, no longer updated. Only the computer runner yet.
 */
export async function changeExternalSource(caller: DataCaller, raw: unknown) {
  await directoryActor(caller);
  const input = ExternalSourceChangeSchema.parse(raw);
  if (input.agentId) throw new IntakeError(403, "forbidden", AGENT);
  if (caller.orgRole !== "org:admin") throw new IntakeError(403, "forbidden", ADMINS);
  if (input.external?.runner === "firm") throw new IntakeError(400, "invalid_request", FIRM_RUNNER);
  if (input.accessKey !== undefined) throw new IntakeError(400, "invalid_request", KEY_ON_COMPUTERS);
  return withBackOfficeRevisions(caller, input.external ? "external.connect" : "external.disconnect", async tx => {
    await tx.insert(backOfficeModels).values({ orgId: caller.orgId, model: defaultBackOfficeModel() }).onConflictDoNothing();
    const stored = await storedModel(tx, caller.orgId, true);
    if (!stored || stored.model.revision !== input.revision) throw new IntakeError(409, "conflict", STALE_MODEL);
    const { root, model } = stored;
    const object = model.objects.find(item => item.id === input.objectId && !item.archived);
    if (!object) throw new IntakeError(409, "conflict", UNAVAILABLE);
    const { external: before, ...rest } = object;
    // A sealed key belongs to its source and address: never sent on to another one.
    const sealed = before ? await tx.select({ key: backOfficeExternalSources.sourceKey }).from(backOfficeExternalSources)
      .where(and(eq(backOfficeExternalSources.orgId, caller.orgId), eq(backOfficeExternalSources.sourceKey, before.key))) : [];
    if (sealed.length && before && input.external?.key === before.key && input.external.address !== before.address)
      throw new IntakeError(409, "conflict", KEY_FOR_ADDRESS);
    const changed: BackOfficeObject = input.external ? { ...rest, external: input.external } : rest;
    const candidate: BackOfficeModel = { ...model, revision: model.revision + 1, objects: model.objects.map(item => item.id === object.id ? changed : item) };
    try {
      assertModelChange(model, candidate);
    } catch (error) {
      throw new IntakeError(409, "conflict", error instanceof Error ? error.message : STALE_MODEL);
    }
    const changes = externalChanged(model, candidate);
    if (changes) {
      await tx.update(backOfficeModels).set({ model: candidate, revision: candidate.revision, cursor: root.cursor + 1 }).where(eq(backOfficeModels.orgId, caller.orgId));
      // A source this type no longer has: its passes and its key go; its records' rows stay, to find them again on reconnecting.
      if (before && before.key !== input.external?.key) {
        await tx.delete(backOfficeExternalPasses).where(and(eq(backOfficeExternalPasses.orgId, caller.orgId),
          eq(backOfficeExternalPasses.sourceKey, before.key), eq(backOfficeExternalPasses.objectId, object.id)));
        if (!model.objects.some(item => item.id !== object.id && item.external?.key === before.key))
          await tx.delete(backOfficeExternalSources).where(and(eq(backOfficeExternalSources.orgId, caller.orgId), eq(backOfficeExternalSources.sourceKey, before.key)));
      }
    }
    return { model: changes ? candidate : model, source: input.external ? await sourceState(tx, caller.orgId, changed, input.external) : null };
  });
}

/** The type `objectId` from the source `key`, which the office computers call. */
function computerSource(model: BackOfficeModel, key: string, objectId: string) {
  const object = model.objects.find(item => item.id === objectId && !item.archived);
  const external = object?.external;
  if (!object || !external || external.key !== key) throw new IntakeError(409, "conflict", NOT_CONNECTED);
  if (external.runner !== "computer") throw new IntakeError(409, "conflict", "Your firm's server updates these records.");
  return { object, external };
}

/**
 * POST /api/back-office/external/pass: a computer starts a pass (`start`) when one is due (full:
 * 24 hours after the last full one, else 15 minutes after the last start; `now`: at once; `full`: a
 * full one at once) and no other computer holds the lease (5 minutes, renewed by each page), uploads
 * a page of it (the last with `done`), or ends it with the source's `problem`.
 */
export async function externalPass(caller: DataCaller, raw: unknown) {
  await directoryActor(caller);
  const input = ExternalPassSchema.parse(raw);
  if (input.agentId) throw new IntakeError(403, "forbidden", AGENT);
  if ("start" in input) return startPass(caller, input);
  if ("problem" in input) return failedPass(caller, input);
  if (input.confirmRemovals && caller.orgRole !== "org:admin") throw new IntakeError(403, "forbidden", CONFIRM);
  return withBackOfficeRevisions(caller, "external.index", async tx => {
    const stored = await storedModel(tx, caller.orgId, true);
    if (!stored) throw new IntakeError(409, "conflict", NOT_CONNECTED);
    const { object, external } = computerSource(stored.model, input.key, input.objectId);
    const held = await tx.update(backOfficeExternalPasses).set({ leaseUntil: sql`now() + interval '5 minutes'` }).where(and(
      eq(backOfficeExternalPasses.orgId, caller.orgId), eq(backOfficeExternalPasses.sourceKey, external.key), eq(backOfficeExternalPasses.objectId, object.id),
      eq(backOfficeExternalPasses.passId, input.pass), sql`${backOfficeExternalPasses.leaseUntil} > now()`)).returning({ full: backOfficeExternalPasses.full });
    if (!held.length) throw new IntakeError(409, "conflict", LOST);
    const seq = stored.root.cursor + 1;
    const written = await writeExternalItems(tx, caller.orgId, stored.model, object, external, input.items, seq, input.pass);
    const finished = input.done ? await finishPass(tx, caller.orgId, stored.model, object, external, held[0].full, Boolean(input.confirmRemovals), seq, input.pass) : null;
    if (written.changed || finished?.archived)
      await tx.update(backOfficeModels).set({ cursor: seq }).where(eq(backOfficeModels.orgId, caller.orgId));
    const heldRemovals = finished ? finished.heldRemovals : (await sourceState(tx, caller.orgId, object, external)).heldRemovals;
    const answer: ExternalPageAnswer = { written: written.written, unchanged: written.unchanged, archived: finished?.archived ?? 0, restored: written.restored,
      refused: written.refused, heldRemovals };
    return answer;
  });
}

const DueSchema = z.object({ leased: z.boolean(), full: z.boolean(), due: z.boolean(), changed_since: z.string().nullable() });

/** A pass the source failed: its lease released, the problem kept for the type's Settings; nothing archived. */
async function failedPass(caller: DataCaller, input: { key: string; objectId: string; pass: string; problem: z.infer<typeof SOURCE_PROBLEMS> }) {
  return db.transaction(async tx => {
    const stored = await storedModel(tx, caller.orgId, false);
    if (!stored) throw new IntakeError(409, "conflict", NOT_CONNECTED);
    const { object, external } = computerSource(stored.model, input.key, input.objectId);
    const ended = await tx.update(backOfficeExternalPasses).set({ passId: null, leaseUntil: null, problem: input.problem, problemAt: sql`now()` }).where(and(
      eq(backOfficeExternalPasses.orgId, caller.orgId), eq(backOfficeExternalPasses.sourceKey, external.key), eq(backOfficeExternalPasses.objectId, object.id),
      eq(backOfficeExternalPasses.passId, input.pass), sql`${backOfficeExternalPasses.leaseUntil} > now()`)).returning({ key: backOfficeExternalPasses.sourceKey });
    if (!ended.length) throw new IntakeError(409, "conflict", LOST);
    return { source: await sourceState(tx, caller.orgId, object, external) };
  });
}

async function startPass(caller: DataCaller, input: { key: string; objectId: string; now?: boolean; full?: true }) {
  return db.transaction(async tx => {
    const stored = await storedModel(tx, caller.orgId, false);
    if (!stored) throw new IntakeError(409, "conflict", NOT_CONNECTED);
    const { object, external } = computerSource(stored.model, input.key, input.objectId);
    const where = and(eq(backOfficeExternalPasses.orgId, caller.orgId), eq(backOfficeExternalPasses.sourceKey, external.key), eq(backOfficeExternalPasses.objectId, object.id));
    await tx.insert(backOfficeExternalPasses).values({ orgId: caller.orgId, sourceKey: external.key, objectId: object.id }).onConflictDoNothing();
    // A full pass is due a day after the last one (or never completed); `full` asks for one at once (an admin's "Remove N").
    const [state] = await rows(tx, DueSchema, sql`SELECT COALESCE(pass_id IS NOT NULL AND lease_until > now(), false) AS leased,
      (last_full_at IS NULL OR last_completed_start IS NULL OR last_full_at < now() - interval '24 hours' OR ${Boolean(input.full)}) AS full,
      (started_at IS NULL OR started_at < now() - interval '15 minutes') AS due,
      to_char((last_completed_start - interval '5 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS changed_since
      FROM back_office_external_passes WHERE ${where} FOR UPDATE`);
    if (state.leased || !(state.full || state.due || input.now || input.full)) return { pass: null };
    const pass = randomUUID();
    await tx.update(backOfficeExternalPasses).set({ passId: pass, full: state.full, startedAt: sql`now()`, leaseUntil: sql`now() + interval '5 minutes'` }).where(where);
    return { pass, full: state.full, changedSince: state.full ? null : state.changed_since };
  });
}

/** The record of ours of each of their ids of `objectId` this source has a row for. */
async function mappedIds(tx: Tx, orgId: string, key: string, objectId: string, ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const found = await tx.select({ externalId: backOfficeExternalRecords.externalId, recordId: backOfficeExternalRecords.recordId }).from(backOfficeExternalRecords)
    .where(and(eq(backOfficeExternalRecords.orgId, orgId), eq(backOfficeExternalRecords.sourceKey, key), eq(backOfficeExternalRecords.objectId, objectId),
      inArray(backOfficeExternalRecords.externalId, ids)));
  return new Map(found.map(row => [row.externalId, row.recordId]));
}

const AdoptedSchema = z.object({ id: z.string(), source: z.string() });

/**
 * Writes a page of their records (`items`) as the index of `object`, at `seq`, in a signed
 * transaction. Each item's record: the one its row names; else the one record of the type the
 * firm had with their id as its source ID and no source of its own yet (an import), adopted
 * under its id; else a new one under externalRecordId, owned by no member, shared by the
 * type's rule, with its automatic project. Written only when its index values, marker or
 * archive differ (an archived one is restored); each one here is seen by `pass`, also when refused.
 * A record with an `external:` marker is its source's: never adopted, whatever their id is.
 */
export async function writeExternalItems(tx: Tx, orgId: string, model: BackOfficeModel, object: BackOfficeObject, external: BackOfficeExternal,
  items: ExternalItem[], seq: number, pass: string) {
  const page = [...new Map(items.map(item => [item.id, item])).values()];
  const ids = page.map(item => item.id);
  const mapped = await mappedIds(tx, orgId, external.key, object.id, ids);
  const unmapped = ids.filter(id => !mapped.has(id));
  const candidates = unmapped.length ? await rows(tx, AdoptedSchema, sql`SELECT r.id::text AS id, r.data->>'sourceId' AS source FROM back_office_records r
    WHERE r.org_id = ${orgId} AND r.object_id = ${object.id} AND r.data->>'sourceId' = ANY (${sql.param(unmapped)}::text[]) AND r.data->>'sourceId' NOT LIKE 'external:%'
      AND NOT EXISTS (SELECT 1 FROM back_office_external_records e WHERE e.org_id = r.org_id AND e.record_id = r.id)`) : [];
  const adopted = new Map(unmapped.flatMap(id => {
    const found = candidates.filter(row => row.source === id);
    return found.length === 1 ? [[id, found[0].id]] : [];
  }));
  // A matter's clients, as ours: those of the source found by their rows, others under their derived ids.
  const related = new Map<string, Map<string, string>>();
  for (const field of object.fields)
    if (field.type === "relation" && field.target && !related.has(field.target))
      related.set(field.target, await mappedIds(tx, orgId, external.key, field.target, [...new Set(page.flatMap(item => item.clientIds ?? []))]));
  const idOf = (objectId: string, theirs: readonly string[]) => theirs.map(id => related.get(objectId)?.get(id) ?? externalRecordId(external.key, objectId, id));
  const targets = new Map(page.map(item => [item.id, mapped.get(item.id) ?? adopted.get(item.id) ?? externalRecordId(external.key, object.id, item.id)]));
  const existing = new Map((await recordsById(tx, orgId, targets.values())).map(record => [record.id, record]));
  const now = new Date().toISOString();
  const result = { written: 0, unchanged: 0, restored: 0, refused: [] as { id: string; message: string }[] };
  const seen: string[] = [];
  for (const item of page) {
    const id = targets.get(item.id) ?? externalRecordId(external.key, object.id, item.id);
    const before = existing.get(id), sourceId = externalSource(external.key, item.id), index = externalIndexValues(model, object, item, idOf);
    try {
      if (before && before.objectId !== object.id) throw new IntakeError(409, "conflict", "Another record has this record's id.");
      if (await erasedRecord(tx, orgId, before)) throw new IntakeError(409, "conflict", BACK_OFFICE_ERASED);
      if (!before) {
        const values = { ...defaultBackOfficeValues(object), ...index };
        valid(object, values);
        const record = withBackOfficeSharing(BackOfficeRecordSchema.parse({ id, objectId: object.id, values, sourceId, ownerId: EXTERNAL_OWNER, access: "members", members: [],
          revision: 1, schemaRevision: model.revision, createdAt: now, updatedAt: now, archivedAt: null }), backOfficeNewSharing(object));
        await tx.insert(backOfficeRecords).values({ orgId, id, objectId: object.id, data: record, revision: record.revision, seq });
        await matterProject(tx, orgId, model, record, seq, now);
        result.written++;
      } else {
        const values = { ...before.values, ...index };
        if (!before.archivedAt && before.sourceId === sourceId && canonicalBackOfficeAudit(values) === canonicalBackOfficeAudit(before.values)) result.unchanged++;
        else {
          valid(object, values);
          const record = BackOfficeRecordSchema.parse({ ...before, values, sourceId, archivedAt: null, revision: before.revision + 1, schemaRevision: model.revision, updatedAt: now });
          await tx.update(backOfficeRecords).set({ data: record, revision: record.revision, seq }).where(and(eq(backOfficeRecords.orgId, orgId), eq(backOfficeRecords.id, id)));
          await followingProject(tx, orgId, model, before, record, seq, now);
          if (before.archivedAt) result.restored++;
          else result.written++;
        }
      }
      seen.push(item.id);
    } catch (error) {
      if (!(error instanceof IntakeError || error instanceof z.ZodError)) throw error;
      result.refused.push({ id: item.id, message: error.message });
      // A record that is here is still theirs, also when this write of it was refused.
      if (before && before.objectId === object.id) seen.push(item.id);
    }
  }
  if (seen.length)
    await tx.insert(backOfficeExternalRecords).values(seen.map(externalId => ({ orgId, sourceKey: external.key, objectId: object.id, externalId,
      recordId: targets.get(externalId) ?? externalRecordId(external.key, object.id, externalId), seenPass: pass })))
      .onConflictDoUpdate({ target: [backOfficeExternalRecords.orgId, backOfficeExternalRecords.sourceKey, backOfficeExternalRecords.objectId, backOfficeExternalRecords.externalId],
        set: { recordId: sql`excluded.record_id`, seenPass: pass } });
  return { ...result, changed: result.written + result.restored > 0 };
}

/** Values a record of `object` may have, else the conflict why not. */
function valid(object: BackOfficeObject, values: BackOfficeRecord["values"]) {
  try {
    validateBackOfficeValues(object, values);
  } catch (error) {
    throw new IntakeError(409, "conflict", error instanceof Error ? error.message : "Check the record values.");
  }
}

/** A new matter's automatic project (backOfficeMatterProject), as a matter a member makes gets it. */
async function matterProject(tx: Tx, orgId: string, model: BackOfficeModel, record: BackOfficeRecord, seq: number, now: string) {
  const project = backOfficeMatterProject(model, record, matterProjectId(record.id));
  if (!project || (await recordsById(tx, orgId, [project.id])).length) return;
  const automatic = withBackOfficeSharing(BackOfficeRecordSchema.parse({ ...project, revision: 1, schemaRevision: model.revision,
    access: "members", members: [], ownerId: record.ownerId, createdAt: now, updatedAt: now, archivedAt: null }), project.sharing);
  await tx.insert(backOfficeRecords).values({ orgId, id: automatic.id, objectId: automatic.objectId, data: automatic, revision: automatic.revision, seq }).onConflictDoNothing();
}

/** A matter's untouched automatic project follows its name and archive (backOfficeMatterProjectUpdate), until someone opens it. */
async function followingProject(tx: Tx, orgId: string, model: BackOfficeModel, before: BackOfficeRecord, after: BackOfficeRecord, seq: number, now: string) {
  if (after.objectId !== "matters") return;
  const [project] = await recordsById(tx, orgId, [matterProjectId(after.id)]);
  if (!project) return;
  const opened = (await tx.select({ id: projects.id }).from(projects).where(and(eq(projects.orgId, orgId), eq(projects.id, project.id))).limit(1)).length > 0;
  const update = backOfficeMatterProjectUpdate(model, before, after, project, opened);
  if (!update) return;
  const next = BackOfficeRecordSchema.parse({ ...project, values: { ...project.values, ...update.values }, revision: project.revision + 1, schemaRevision: model.revision,
    updatedAt: now, archivedAt: update.archived === undefined ? project.archivedAt : update.archived ? after.archivedAt : null });
  await tx.update(backOfficeRecords).set({ data: next, revision: next.revision, seq }).where(and(eq(backOfficeRecords.orgId, orgId), eq(backOfficeRecords.id, next.id)));
}

const StaleSchema = z.object({ id: z.string() });

/**
 * The end of a pass (`pass`). A full one archives (`external.removed`) the records of the source
 * it did not see (marked by another pass), with their untouched automatic projects; more than
 * max(20, 10 % rounded up) of the type's records from the source, or all of them, are held instead
 * (`removals_held`), unless a firm admin confirms. Held removals stay until a full pass ends with
 * none held; any completed pass reached the source, so it clears another problem.
 */
export async function finishPass(tx: Tx, orgId: string, model: BackOfficeModel, object: BackOfficeObject, external: BackOfficeExternal,
  full: boolean, confirmRemovals: boolean, seq: number, pass: string) {
  const where = and(eq(backOfficeExternalPasses.orgId, orgId), eq(backOfficeExternalPasses.sourceKey, external.key), eq(backOfficeExternalPasses.objectId, object.id));
  let archived = 0, heldRemovals: number | null = null;
  if (full) {
    const stale = await rows(tx, StaleSchema, sql`SELECT e.record_id::text AS id ${current(orgId, external.key, object.id)}
      AND e.seen_pass <> ${pass}::uuid`);
    const [{ count }] = await rows(tx, CountSchema, sql`SELECT count(*)::int AS count ${current(orgId, external.key, object.id)}`);
    if ((stale.length > Math.max(20, Math.ceil(count / 10)) || (stale.length && stale.length === count)) && !confirmRemovals) heldRemovals = stale.length;
    else if (stale.length) await asBackfill(tx, async () => {
      const now = new Date().toISOString();
      for (const before of await recordsById(tx, orgId, stale.map(row => row.id))) {
        const record = BackOfficeRecordSchema.parse({ ...before, archivedAt: now, revision: before.revision + 1, schemaRevision: model.revision, updatedAt: now });
        await tx.update(backOfficeRecords).set({ data: record, revision: record.revision, seq }).where(and(eq(backOfficeRecords.orgId, orgId), eq(backOfficeRecords.id, record.id)));
        await followingProject(tx, orgId, model, before, record, seq, now);
        archived++;
      }
    }, "external.removed");
  }
  await tx.update(backOfficeExternalPasses).set({
    passId: null, leaseUntil: null, lastCompletedStart: sql`started_at`,
    ...(full ? { lastFullAt: sql`started_at`, heldRemovals, problem: heldRemovals === null ? null : "removals_held", problemAt: heldRemovals === null ? null : sql`now()` }
      : { problem: sql`CASE WHEN held_removals IS NOT NULL THEN 'removals_held' END`,
        problemAt: sql`CASE WHEN held_removals IS NOT NULL THEN COALESCE(CASE WHEN problem = 'removals_held' THEN problem_at END, now()) END` }),
  }).where(where);
  return { archived, heldRemovals: full ? heldRemovals : (await sourceState(tx, orgId, object, external)).heldRemovals };
}
