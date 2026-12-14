// Records from another system at the firm (LegalWork docs/back-office.md, "Records from other
// systems"). A firm's matters (and clients) marked `external` are an index of a practice-management
// system's records: name, file number and client, written only here, as signed revisions at the
// model's next cursor, so every computer gets them by protocol 1 and 2 as any record. Who calls the
// source runs passes over it, one at a time per source and type by lease: each connected computer
// (runner "computer") pages it and uploads the pages here, or the firm's server pages it itself in
// slices of a refresh request (runner "firm", external-source.ts). A full pass archives what it no
// longer saw, within the removal guard. A key the firm's server uses is sealed here, for its source
// and address; none of these answers, records, revisions, logs or errors carries one.
import { createHash, randomUUID } from "node:crypto";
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
  externalOf,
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
import { decryptSecret, encryptSecret, type SecretContext } from "../secrets/crypto.ts";
import { externalRecordId } from "./external-ids.ts";
import { EXTERNAL, EXTERNAL_LIMITS, ExternalCallError, externalProblemText, firmConnector } from "./external-source.ts";
import { canReadDirectoryRecord } from "./permissions.ts";
import { matterProjectId } from "./matter-projects.ts";
import { withBackOfficeRevisions } from "./revision-history.ts";
import { directoryActor } from "./service.ts";
import { accessRecords, erasedRecord, recordsById } from "./sync-page.ts";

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
export const ExternalRefreshSchema = z.object({
  key: z.uuid(), objectId: ObjectIdSchema, now: z.boolean().optional(), confirmRemovals: z.literal(true).optional(), ...agent,
});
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
const KEY_NEEDED = "Enter the access key for this system: your firm's server calls it with that key.";
const KEY_ON_COMPUTERS = "The access key of a system your office's computers reach stays on each computer. Send the change without it.";
const STALE_MODEL = "The shared model changed. Refresh and review the change.";
const UNAVAILABLE = "This record type is unavailable. Refresh the data model.";
const NOT_CONNECTED = "This system is not connected to this record type. Refresh the data model.";
const LOST = "Another computer is updating these records.";
const KEY_FOR_ADDRESS = "The access key was saved for the old address. Enter it again for the new address.";
const CONFIRM = "Only firm administrators may remove records the other system no longer has.";
const FIRM_RUNS = "Your firm's server updates these records.";
const COMPUTERS_RUN = "The computers in your office update these records and read their details.";
const NO_RECORD = "The record is unavailable.";
const NOT_EXTERNAL = "This record does not come from another system.";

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
  const saved = await sealedRow(tx, orgId, external.key);
  return {
    key: external.key, objectId, system: external.system, runner: external.runner, keySaved: saved?.address === external.address,
    lastUpdatedAt: pass?.last_completed_start ?? null, lastFullAt: pass?.last_full_at ?? null, count,
    problem: pass?.problem && pass.problem_at ? { reason: pass.problem, at: pass.problem_at } : null,
    heldRemovals: pass?.held_removals ?? null, passActive: pass?.active ?? false,
  };
}

/** A sealed key is bound to its firm, source and address, and to who saved it. */
const sealedFor = (orgId: string, key: string, address: string, by: string): SecretContext => ({ orgId, hubItemId: `external:${key}\n${address}`, createdByUserId: by });
const sealedRow = async (tx: Tx, orgId: string, key: string) => (await tx.select().from(backOfficeExternalSources)
  .where(and(eq(backOfficeExternalSources.orgId, orgId), eq(backOfficeExternalSources.sourceKey, key))))[0];
/** The key the firm's server calls `external` with: only one saved for this source at this address. */
async function sealedKey(tx: Tx, orgId: string, external: BackOfficeExternal) {
  const row = await sealedRow(tx, orgId, external.key);
  if (row?.address !== external.address) throw new IntakeError(409, "conflict", KEY_NEEDED);
  return decryptSecret({ ciphertext: row.ciphertext, iv: row.iv, authTag: row.authTag, keyVersion: row.keyVersion }, sealedFor(orgId, row.sourceKey, row.address, row.updatedBy));
}
/** Who the firm's server's own writes of a source are signed by: the system, never a member. */
const asSource = (tx: Tx, external: BackOfficeExternal) => tx.execute(sql`SELECT set_config('app.back_office_actor', ${JSON.stringify({
  id: EXTERNAL_OWNER, name: external.system, kind: "system", identitySource: "platform", deviceId: null, agentId: null })}, true)`);
/** The source's answer to a failed call: 422 when connecting, 502 later; the reason, never its text. */
const unreachable = (status: 422 | 502, external: BackOfficeExternal, error: ExternalCallError) =>
  new IntakeError(status, "external_unreachable", externalProblemText(external.system, error.reason), { reason: error.reason });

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
    return { sources, runners: ["computer", "firm"] };
  });
}

/**
 * PUT /api/back-office/external: connects, changes or disconnects a type's other system (firm
 * admins, never the agent), as a model change at the next revision and cursor. Its records keep
 * their markers on a disconnect: ordinary records, no longer updated. For the firm's server as the
 * runner, a new access key is tried first (one search of a record, 422 with the reason when it fails,
 * nothing saved), then sealed for this source and address; a key omitted keeps the saved one only at
 * the same address.
 */
export async function changeExternalSource(caller: DataCaller, raw: unknown) {
  await directoryActor(caller);
  const input = ExternalSourceChangeSchema.parse(raw);
  if (input.agentId) throw new IntakeError(403, "forbidden", AGENT);
  if (caller.orgRole !== "org:admin") throw new IntakeError(403, "forbidden", ADMINS);
  const firm = input.external?.runner === "firm" ? input.external : null;
  if (input.accessKey !== undefined && !firm) throw new IntakeError(400, "invalid_request", KEY_ON_COMPUTERS);
  if (firm && input.accessKey !== undefined)
    await firmConnector(firm, input.accessKey).search({ type: input.objectId, limit: 1 }).catch((error: unknown) => {
      throw error instanceof ExternalCallError ? unreachable(422, firm, error) : error;
    });
  return withBackOfficeRevisions(caller, input.external ? "external.connect" : "external.disconnect", async tx => {
    await tx.insert(backOfficeModels).values({ orgId: caller.orgId, model: defaultBackOfficeModel() }).onConflictDoNothing();
    const stored = await storedModel(tx, caller.orgId, true);
    if (!stored || stored.model.revision !== input.revision) throw new IntakeError(409, "conflict", STALE_MODEL);
    const { root, model } = stored;
    const object = model.objects.find(item => item.id === input.objectId && !item.archived);
    if (!object) throw new IntakeError(409, "conflict", UNAVAILABLE);
    const { external: before, ...rest } = object;
    // A sealed key belongs to its source and address: never sent on to another one.
    const sealed = input.external && await sealedRow(tx, caller.orgId, input.external.key);
    if (sealed && input.external && sealed.address !== input.external.address && input.accessKey === undefined)
      throw new IntakeError(409, "conflict", KEY_FOR_ADDRESS);
    if (firm && input.accessKey === undefined && !sealed) throw new IntakeError(400, "invalid_request", KEY_NEEDED);
    const changed: BackOfficeObject = input.external ? { ...rest, external: input.external } : rest;
    const candidate: BackOfficeModel = { ...model, revision: model.revision + 1, objects: model.objects.map(item => item.id === object.id ? changed : item) };
    try {
      assertModelChange(model, candidate);
    } catch (error) {
      throw new IntakeError(409, "conflict", error instanceof Error ? error.message : STALE_MODEL);
    }
    const changes = externalChanged(model, candidate);
    if (firm && input.accessKey !== undefined) {
      const enc = encryptSecret(input.accessKey, sealedFor(caller.orgId, firm.key, firm.address, caller.userId));
      const values = { address: firm.address, ciphertext: enc.ciphertext, iv: enc.iv, authTag: enc.authTag, keyVersion: enc.keyVersion, updatedBy: caller.userId, updatedAt: new Date() };
      await tx.insert(backOfficeExternalSources).values({ orgId: caller.orgId, sourceKey: firm.key, ...values })
        .onConflictDoUpdate({ target: [backOfficeExternalSources.orgId, backOfficeExternalSources.sourceKey], set: values });
    }
    // Handed to the computers: the firm keeps no key for them.
    if (sealed && before?.runner === "firm" && input.external?.runner === "computer" && before.key === input.external.key)
      await tx.delete(backOfficeExternalSources).where(and(eq(backOfficeExternalSources.orgId, caller.orgId), eq(backOfficeExternalSources.sourceKey, sealed.sourceKey)));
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

/** The type `objectId` from the source `key`, which `runner` calls. */
function sourceOf(model: BackOfficeModel, key: string, objectId: string, runner: BackOfficeExternal["runner"]) {
  const object = model.objects.find(item => item.id === objectId && !item.archived);
  const external = object?.external;
  if (!object || !external || external.key !== key) throw new IntakeError(409, "conflict", NOT_CONNECTED);
  if (external.runner !== runner) throw new IntakeError(409, "conflict", runner === "computer" ? FIRM_RUNS : COMPUTERS_RUN);
  return { object, external };
}
const computerSource = (model: BackOfficeModel, key: string, objectId: string) => sourceOf(model, key, objectId, "computer");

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

const DueSchema = z.object({ leased: z.boolean(), full: z.boolean(), due: z.boolean(), changed_since: z.string().nullable(), busy: z.boolean(),
  pass_id: z.string().nullable(), started_full: z.boolean(), cursor: z.string().nullable() });

/**
 * The pass row of a source and type, locked: whether a lease holds, a full pass is due (a day after the
 * last one, or never completed; `full`: asked for at once, an admin's "Remove N"), any pass is due
 * (15 minutes after the last start), and where an incremental one starts (5 minutes for clock skew).
 */
async function passRow(tx: Tx, orgId: string, key: string, objectId: string, full: boolean) {
  await tx.insert(backOfficeExternalPasses).values({ orgId, sourceKey: key, objectId }).onConflictDoNothing();
  const [state] = await rows(tx, DueSchema, sql`SELECT COALESCE(pass_id IS NOT NULL AND lease_until > now(), false) AS leased,
    (last_full_at IS NULL OR last_completed_start IS NULL OR last_full_at < now() - interval '24 hours' OR ${full}) AS full,
    (started_at IS NULL OR started_at < now() - interval '15 minutes') AS due,
    to_char((last_completed_start - interval '5 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS changed_since,
    COALESCE(slice_until > now(), false) AS busy, pass_id::text AS pass_id, "full" AS started_full, cursor
    FROM back_office_external_passes WHERE org_id = ${orgId} AND source_key = ${key} AND object_id = ${objectId} FOR UPDATE`);
  return state;
}
const passWhere = (orgId: string, key: string, objectId: string) =>
  and(eq(backOfficeExternalPasses.orgId, orgId), eq(backOfficeExternalPasses.sourceKey, key), eq(backOfficeExternalPasses.objectId, objectId));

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
    const state = await passRow(tx, caller.orgId, external.key, object.id, Boolean(input.full));
    if (state.leased || !(state.full || state.due || input.now || input.full)) return { pass: null };
    const pass = randomUUID();
    await tx.update(backOfficeExternalPasses).set({ passId: pass, full: state.full, startedAt: sql`now()`, leaseUntil: sql`now() + interval '5 minutes'` })
      .where(passWhere(caller.orgId, external.key, object.id));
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
 * archive differ (an archived one is restored); each one here is seen by `pass`, also when refused
 * (none: a record's details, read outside a pass, leave what the passes saw).
 * A record with an `external:` marker is its source's: never adopted, whatever their id is.
 */
export async function writeExternalItems(tx: Tx, orgId: string, model: BackOfficeModel, object: BackOfficeObject, external: BackOfficeExternal,
  items: ExternalItem[], seq: number, pass: string | null) {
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
      recordId: targets.get(externalId) ?? externalRecordId(external.key, object.id, externalId), seenPass: pass ?? randomUUID() })))
      .onConflictDoUpdate({ target: [backOfficeExternalRecords.orgId, backOfficeExternalRecords.sourceKey, backOfficeExternalRecords.objectId, backOfficeExternalRecords.externalId],
        set: { recordId: sql`excluded.record_id`, ...pass ? { seenPass: pass } : {} } });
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
/** `run` signed as `action`, by whoever signs the transaction. */
async function asAction<T>(tx: Tx, action: string, run: () => Promise<T>) {
  const [{ saved }] = await rows(tx, z.object({ saved: z.string() }), sql`SELECT current_setting('app.back_office_action') AS saved`);
  await tx.execute(sql`SELECT set_config('app.back_office_action', ${action}, true)`);
  const result = await run();
  await tx.execute(sql`SELECT set_config('app.back_office_action', ${saved}, true)`);
  return result;
}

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
    else if (stale.length) await asAction(tx, "external.removed", async () => {
      const now = new Date().toISOString();
      for (const before of await recordsById(tx, orgId, stale.map(row => row.id))) {
        const record = BackOfficeRecordSchema.parse({ ...before, archivedAt: now, revision: before.revision + 1, schemaRevision: model.revision, updatedAt: now });
        await tx.update(backOfficeRecords).set({ data: record, revision: record.revision, seq }).where(and(eq(backOfficeRecords.orgId, orgId), eq(backOfficeRecords.id, record.id)));
        await followingProject(tx, orgId, model, before, record, seq, now);
        archived++;
      }
    });
  }
  await tx.update(backOfficeExternalPasses).set({
    passId: null, leaseUntil: null, lastCompletedStart: sql`started_at`,
    ...(full ? { lastFullAt: sql`started_at`, heldRemovals, problem: heldRemovals === null ? null : "removals_held", problemAt: heldRemovals === null ? null : sql`now()` }
      : { problem: sql`CASE WHEN held_removals IS NOT NULL THEN 'removals_held' END`,
        problemAt: sql`CASE WHEN held_removals IS NOT NULL THEN COALESCE(CASE WHEN problem = 'removals_held' THEN problem_at END, now()) END` }),
  }).where(where);
  return { archived, heldRemovals: full ? heldRemovals : (await sourceState(tx, orgId, object, external)).heldRemovals };
}

/** Where a firm-run pass is at the source, between its slices: the next cursor, pages so far, and the cursors it had (hashed). */
const SliceSchema = z.object({ next: z.string().nullable(), pages: z.number().int(), seen: z.array(z.string()) });
const sliceOf = (text: string | null) => text ? SliceSchema.parse(JSON.parse(text)) : { next: null, pages: 0, seen: [] };
const cursorDigest = (cursor: string) => createHash("sha256").update(cursor).digest("hex").slice(0, 16);

/**
 * POST /api/back-office/external/refresh: the firm's server runs the pass of a source it calls, for at
 * most EXTERNAL.ms a request (`more`: call again), under the same lease, due rules, removal by pass id
 * and guard as the computers' passes. One request at a time runs it (`slice_until`): another gets
 * `more: false` and nothing done. A failed call ends the pass with its problem, the index as it is.
 */
export async function refreshExternal(caller: DataCaller, raw: unknown) {
  await directoryActor(caller);
  const input = ExternalRefreshSchema.parse(raw);
  if (input.agentId) throw new IntakeError(403, "forbidden", AGENT);
  if (input.confirmRemovals && caller.orgRole !== "org:admin") throw new IntakeError(403, "forbidden", CONFIRM);
  const until = Date.now() + EXTERNAL.ms, confirm = Boolean(input.confirmRemovals);
  const counts = { written: 0, archived: 0, restored: 0 };
  const claimed = await db.transaction(async tx => {
    const stored = await storedModel(tx, caller.orgId, false);
    if (!stored) throw new IntakeError(409, "conflict", NOT_CONNECTED);
    const { object, external } = sourceOf(stored.model, input.key, input.objectId, "firm");
    const accessKey = await sealedKey(tx, caller.orgId, external);
    const state = await passRow(tx, caller.orgId, external.key, object.id, confirm);
    const where = passWhere(caller.orgId, external.key, object.id);
    const found = { object, external, accessKey, changedSince: state.changed_since };
    if (state.busy) return { ...found, pass: null };
    if (state.leased && state.pass_id) {
      await tx.update(backOfficeExternalPasses).set({ sliceUntil: sql`now() + interval '1 minute'` }).where(where);
      return { ...found, pass: state.pass_id, full: state.started_full, slice: sliceOf(state.cursor) };
    }
    if (!(state.full || state.due || input.now || confirm)) return { ...found, pass: null };
    const pass = randomUUID();
    await tx.update(backOfficeExternalPasses).set({ passId: pass, full: state.full, startedAt: sql`now()`, leaseUntil: sql`now() + interval '5 minutes'`,
      sliceUntil: sql`now() + interval '1 minute'`, cursor: null }).where(where);
    return { ...found, pass, full: state.full, slice: sliceOf(null) };
  });
  const { object, external, pass } = claimed;
  const where = passWhere(caller.orgId, external.key, object.id);
  let more = false;
  if (pass && "slice" in claimed) {
    const connector = firmConnector(external, claimed.accessKey), changedSince = claimed.full ? undefined : claimed.changedSince ?? undefined;
    let slice = claimed.slice;
    try {
      // At least one page a request, then while time is left.
      do {
        if (slice.pages >= EXTERNAL_LIMITS.pages) throw new ExternalCallError("invalid_answer");
        const page = await connector.search({ type: ObjectIdSchema.parse(object.id), changedSince, cursor: slice.next ?? undefined, limit: EXTERNAL_LIMITS.pageSize });
        // A cursor that comes round again would never end.
        const next = page.nextCursor, digest = next && cursorDigest(next);
        if (digest && slice.seen.includes(digest)) throw new ExternalCallError("invalid_answer");
        slice = { next, pages: slice.pages + 1, seen: digest ? [...slice.seen, digest] : slice.seen };
        more = Boolean(next);
        const step = await withBackOfficeRevisions(caller, "external.index", async tx => {
          await asSource(tx, external);
          const stored = await storedModel(tx, caller.orgId, true);
          if (!stored) throw new IntakeError(409, "conflict", NOT_CONNECTED);
          const current = sourceOf(stored.model, external.key, object.id, "firm");
          const held = await tx.update(backOfficeExternalPasses).set({ leaseUntil: sql`now() + interval '5 minutes'`, cursor: JSON.stringify(slice) })
            .where(and(where, eq(backOfficeExternalPasses.passId, pass), sql`${backOfficeExternalPasses.leaseUntil} > now()`)).returning({ full: backOfficeExternalPasses.full });
          if (!held.length) throw new IntakeError(409, "conflict", LOST);
          const seq = stored.root.cursor + 1;
          const written = await writeExternalItems(tx, caller.orgId, stored.model, current.object, current.external, page.items, seq, pass);
          const finished = next ? null : await finishPass(tx, caller.orgId, stored.model, current.object, current.external, held[0].full, confirm, seq, pass);
          if (written.changed || finished?.archived) await tx.update(backOfficeModels).set({ cursor: seq }).where(eq(backOfficeModels.orgId, caller.orgId));
          return { written: written.written, restored: written.restored, archived: finished?.archived ?? 0 };
        });
        counts.written += step.written;
        counts.restored += step.restored;
        counts.archived += step.archived;
      } while (more && Date.now() < until);
    } catch (error) {
      if (!(error instanceof ExternalCallError)) {
        await db.update(backOfficeExternalPasses).set({ sliceUntil: null }).where(where);
        throw error;
      }
      more = false;
      await db.update(backOfficeExternalPasses).set({ passId: null, leaseUntil: null, cursor: null, problem: error.reason, problemAt: sql`now()` })
        .where(and(where, eq(backOfficeExternalPasses.passId, pass)));
    }
    await db.update(backOfficeExternalPasses).set({ sliceUntil: null }).where(where);
  }
  const source = await db.transaction(tx => sourceState(tx, caller.orgId, object, external));
  return { more, source, ...counts };
}

/**
 * GET /api/back-office/external/records/:id: a record's details as the firm's server reads them from
 * its source now, for those who may read the record. When the source's index fields changed, the index
 * follows. Nothing of the details is kept.
 */
export async function externalRecordDetails(caller: DataCaller, id: string) {
  const actor = await directoryActor(caller);
  const found = await db.transaction(async tx => {
    const stored = await storedModel(tx, caller.orgId, false);
    const [record] = await recordsById(tx, caller.orgId, [id]);
    if (!stored || !record || !canReadDirectoryRecord(record, [record, ...await accessRecords(tx, caller.orgId, stored.model, [record])], actor, stored.model))
      throw new IntakeError(404, "not_found", NO_RECORD);
    const object = stored.model.objects.find(item => item.id === record.objectId && !item.archived);
    const theirs = object && externalOf(object, record);
    if (!object?.external || !theirs) throw new IntakeError(404, "not_found", NOT_EXTERNAL);
    if (object.external.runner !== "firm") throw new IntakeError(409, "conflict", COMPUTERS_RUN);
    return { object, external: object.external, externalId: theirs.externalId, accessKey: await sealedKey(tx, caller.orgId, object.external) };
  });
  const { object, external } = found;
  const details = await firmConnector(external, found.accessKey).get({ type: ObjectIdSchema.parse(object.id), id: found.externalId }).catch((error: unknown) => {
    throw error instanceof ExternalCallError ? unreachable(502, external, error) : error;
  });
  if (!details) throw new IntakeError(410, "gone", `${external.system} no longer has this record, or it is not shown there.`);
  const fetchedAt = new Date().toISOString();
  // The index as the source has it now; a pass running sees this one as seen.
  await withBackOfficeRevisions(caller, "external.index", async tx => {
    await asSource(tx, external);
    const stored = await storedModel(tx, caller.orgId, true);
    const current = stored && stored.model.objects.find(item => item.id === object.id && !item.archived);
    if (!stored || !current?.external || current.external.key !== external.key) return;
    const [pass] = await tx.select({ id: backOfficeExternalPasses.passId }).from(backOfficeExternalPasses)
      .where(and(passWhere(caller.orgId, external.key, object.id), sql`${backOfficeExternalPasses.leaseUntil} > now()`));
    const seq = stored.root.cursor + 1;
    if ((await writeExternalItems(tx, caller.orgId, stored.model, current, current.external, [details.item], seq, pass?.id ?? null)).changed)
      await tx.update(backOfficeModels).set({ cursor: seq }).where(eq(backOfficeModels.orgId, caller.orgId));
  });
  return { fetchedAt, details: details.details, url: details.url ?? null };
}
