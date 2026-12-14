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
  type BackOfficeActor,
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
import { externalCallsHere } from "../host/index.ts";
import { IntakeError } from "../http/errors.ts";
import { decryptSecret, encryptSecret, type SecretContext } from "../secrets/crypto.ts";
import { mayChangeAccess, trackAccess } from "./access-changes.ts";
import { externalRecordId } from "./external-ids.ts";
import { EXTERNAL, EXTERNAL_LIMITS, ExternalCallError, externalProblemText, firmConnector } from "./external-source.ts";
import { readableIds } from "./record-query.ts";
import { matterProjectId } from "./matter-projects.ts";
import { withBackOfficeRevisions } from "./revision-history.ts";
import { directoryActor } from "./service.ts";
import { erasedRecord, recordsById } from "./sync-page.ts";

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
  key: z.uuid(), objectId: ObjectIdSchema, now: z.boolean().optional(), confirmRemovals: z.never().optional(), ...agent,
});
/** Removals a full pass held, confirmed by a firm admin as the status showed them: that pass and their number. */
export const ExternalRemovalsSchema = z.object({
  key: z.uuid(), objectId: ObjectIdSchema, heldPass: z.number().int().positive(), heldRemovals: z.number().int().positive(), ...agent,
});
export const ExternalPassSchema = z.union([
  z.object({ key: z.uuid(), objectId: ObjectIdSchema, start: z.literal(true), now: z.boolean().optional(), full: z.literal(true).optional(), ...agent }),
  // Removals are confirmed by their own request (ExternalRemovalsSchema), never with a page.
  z.object({ key: z.uuid(), objectId: ObjectIdSchema, pass: z.uuid(), items: z.array(ExternalItemSchema).max(EXTERNAL_PAGE_ITEMS), done: z.boolean(),
    confirmRemovals: z.never().optional(), ...agent }),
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
  heldRemovals: number | null; heldPass: number | null; passActive: boolean;
};
/** Who a pass, a confirmation or an answer is for: what they may read decides what it touches and tells. */
type Reader = { caller: DataCaller; actor: BackOfficeActor; model: BackOfficeModel };
/**
 * The writes of one transaction to a source's index: at `seq`, with who reads what tracked
 * (access-changes.ts). `trusted`: the firm's server read the source itself, so it writes records its
 * caller cannot read too (and tells nothing of them); a computer's pages never touch those.
 */
type IndexWrite = { tx: Tx; reader: Reader; object: BackOfficeObject; external: BackOfficeExternal; seq: number; access: ReturnType<typeof trackAccess>; trusted: boolean };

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
const REMOVALS_CHANGED = "The records to remove changed. Look again.";
const TAKEN = "Another record has this record's id.";
const FIRM_RUNS = "Your firm's server updates these records.";
const COMPUTERS_RUN = "The computers in your office update these records and read their details.";
const RUNNER_OFF = "Your firm's server does not call other systems. Choose the computers in your office.";
const NO_RECORD = "The record is unavailable.";
const NOT_EXTERNAL = "This record does not come from another system.";
const KEY_SHORT = "An access key has at least 8 characters.";

const iso = (column: string) => sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const StateRowSchema = z.object({
  last_completed_start: z.string().nullable(), last_full_at: z.string().nullable(), problem: z.enum(["unreachable", "refused", "invalid_answer", "too_large",
    "address", "timeout", "removals_held"]).nullable(), problem_at: z.string().nullable(), held_pass: z.coerce.number().nullable(),
  active: z.boolean(),
});
const CountSchema = z.object({ count: z.number() });
const StaleSchema = z.object({ id: z.string() });
const rows = async <T>(tx: Tx, schema: z.ZodType<T>, query: ReturnType<typeof sql>) => z.array(schema).parse((await tx.execute(query)).rows);

/** Of a source and type: their records here that still come from it and are not archived. */
const current = (orgId: string, key: string, objectId: string) => sql`FROM back_office_external_records e
  JOIN back_office_records r ON r.org_id = e.org_id AND r.id = e.record_id
  WHERE e.org_id = ${orgId} AND e.source_key = ${key} AND e.object_id = ${objectId}
    AND r.data->>'archivedAt' IS NULL AND r.data->>'sourceId' = 'external:' || e.source_key::text || ':' || e.external_id`;

/** Of these records, those the reader may read (the decision sync and the record query make). */
const shownTo = (tx: Tx, reader: Reader, ids: Iterable<string>) => readableIds(tx, reader.caller, reader.actor, reader.model, ids);

/** A type's source as `reader` sees it: `count` is of its records they may read. */
async function sourceState(tx: Tx, reader: Reader, object: BackOfficeObject, external: BackOfficeExternal): Promise<ExternalSourceState> {
  const objectId = ObjectIdSchema.parse(object.id), orgId = reader.caller.orgId;
  const [pass] = await rows(tx, StateRowSchema, sql`SELECT ${iso("last_completed_start")} AS last_completed_start, ${iso("last_full_at")} AS last_full_at,
    problem, ${iso("problem_at")} AS problem_at, held_pass, COALESCE(pass_id IS NOT NULL AND lease_until > now(), false) AS active
    FROM back_office_external_passes WHERE org_id = ${orgId} AND source_key = ${external.key} AND object_id = ${objectId}`);
  const ids = await rows(tx, StaleSchema, sql`SELECT e.record_id::text AS id ${current(orgId, external.key, objectId)}`);
  const saved = await sealedRow(tx, orgId, external.key);
  const held = await heldFor(tx, reader, external.key, objectId, pass?.held_pass ?? null);
  // Held removals are the reader's: none they may read, no problem of them either.
  const problem = pass?.problem && pass.problem_at && (pass.problem !== "removals_held" || held.heldPass) ? { reason: pass.problem, at: pass.problem_at } : null;
  // Saved for the firm's server where it calls no other system (a firm moved here): it is not called, and says why.
  const off = external.runner === "firm" && !externalCallsHere() ? { reason: "address" as const, at: new Date().toISOString() } : null;
  return {
    key: external.key, objectId, system: external.system, runner: external.runner, keySaved: saved?.address === external.address,
    lastUpdatedAt: pass?.last_completed_start ?? null, lastFullAt: pass?.last_full_at ?? null, count: (await shownTo(tx, reader, ids.map(row => row.id))).size,
    problem: off ?? problem, ...held, passActive: pass?.active ?? false,
  };
}

/** The records of the source and type pass number `heldPass` held from removal (not seen by it, nor since, not archived). */
const heldIds = async (tx: Tx, orgId: string, key: string, objectId: string, heldPass: number) =>
  (await rows(tx, StaleSchema, sql`SELECT e.record_id::text AS id ${current(orgId, key, objectId)} AND e.seen_pass < ${heldPass}`)).map(row => row.id);
/** Held removals as `reader` sees them: how many of them they may read, and the pass, else none. */
async function heldFor(tx: Tx, reader: Reader, key: string, objectId: string, heldPass: number | null) {
  const count = heldPass === null ? 0 : (await shownTo(tx, reader, await heldIds(tx, reader.caller.orgId, key, objectId, heldPass))).size;
  return count ? { heldPass, heldRemovals: count } : { heldPass: null, heldRemovals: null };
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
  const actor = await directoryActor(caller);
  return db.transaction(async tx => {
    const stored = await storedModel(tx, caller.orgId, false);
    const sources: ExternalSourceState[] = [];
    for (const object of stored?.model.objects ?? [])
      if (object.external) sources.push(await sourceState(tx, { caller, actor, model: stored.model }, object, object.external));
    return { sources, runners: externalCallsHere() ? ["computer", "firm"] : ["computer"] };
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
  const actor = await directoryActor(caller);
  const input = ExternalSourceChangeSchema.parse(raw);
  if (input.agentId) throw new IntakeError(403, "forbidden", AGENT);
  if (caller.orgRole !== "org:admin") throw new IntakeError(403, "forbidden", ADMINS);
  const firm = input.external?.runner === "firm" ? input.external : null;
  if (firm && !externalCallsHere()) throw new IntakeError(409, "firm_runner_off", RUNNER_OFF);
  if (input.accessKey !== undefined && !firm) throw new IntakeError(400, "invalid_request", KEY_ON_COMPUTERS);
  if (firm && input.accessKey !== undefined && input.accessKey.length < 8) throw new IntakeError(400, "invalid_request", KEY_SHORT);
  /** The change against the stored model: refused as it would be when written. */
  const checked = async (tx: Tx, lock: boolean) => {
    const stored = await storedModel(tx, caller.orgId, lock);
    const model = stored?.model ?? defaultBackOfficeModel();
    if (model.revision !== input.revision) throw new IntakeError(409, "conflict", STALE_MODEL);
    const object = model.objects.find(item => item.id === input.objectId && !item.archived);
    if (!object) throw new IntakeError(409, "conflict", UNAVAILABLE);
    const { external: before, ...rest } = object;
    // A sealed key belongs to its source and address: never sent on to another one (handed to the computers, it goes).
    const sealed = input.external && await sealedRow(tx, caller.orgId, input.external.key);
    if (firm && sealed && sealed.address !== firm.address && input.accessKey === undefined)
      throw new IntakeError(409, "conflict", KEY_FOR_ADDRESS);
    if (firm && input.accessKey === undefined && !sealed) throw new IntakeError(400, "invalid_request", KEY_NEEDED);
    const changed: BackOfficeObject = input.external ? { ...rest, external: input.external } : rest;
    const candidate: BackOfficeModel = { ...model, revision: model.revision + 1, objects: model.objects.map(item => item.id === object.id ? changed : item) };
    try {
      assertModelChange(model, candidate);
    } catch (error) {
      throw new IntakeError(409, "conflict", error instanceof Error ? error.message : STALE_MODEL);
    }
    return { stored, model, object, before, sealed, changed, candidate };
  };
  // Everything that can be refused here is, before the firm calls out with a new key; called last.
  await db.transaction(tx => checked(tx, false));
  if (firm && input.accessKey !== undefined)
    await firmConnector(firm, input.accessKey).search({ type: input.objectId, limit: 1 }).catch((error: unknown) => {
      throw error instanceof ExternalCallError ? unreachable(422, firm, error) : error;
    });
  return withBackOfficeRevisions(caller, input.external ? "external.connect" : "external.disconnect", async tx => {
    await tx.insert(backOfficeModels).values({ orgId: caller.orgId, model: defaultBackOfficeModel() }).onConflictDoNothing();
    const { stored, model, object, before, sealed, changed, candidate } = await checked(tx, true);
    if (!stored) throw new IntakeError(409, "conflict", STALE_MODEL);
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
      await tx.update(backOfficeModels).set({ model: candidate, revision: candidate.revision, cursor: stored.root.cursor + 1 }).where(eq(backOfficeModels.orgId, caller.orgId));
      // A source this type no longer has: its passes and its key go; its records' rows stay, to find them again on reconnecting.
      if (before && before.key !== input.external?.key) {
        await tx.delete(backOfficeExternalPasses).where(and(eq(backOfficeExternalPasses.orgId, caller.orgId),
          eq(backOfficeExternalPasses.sourceKey, before.key), eq(backOfficeExternalPasses.objectId, object.id)));
        if (!model.objects.some(item => item.id !== object.id && item.external?.key === before.key))
          await tx.delete(backOfficeExternalSources).where(and(eq(backOfficeExternalSources.orgId, caller.orgId), eq(backOfficeExternalSources.sourceKey, before.key)));
      }
    }
    const now = changes ? candidate : model;
    return { model: now, source: input.external ? await sourceState(tx, { caller, actor, model: now }, changed, input.external) : null };
  });
}

/** The type `objectId` from the source `key`, which `runner` calls. */
function sourceOf(model: BackOfficeModel, key: string, objectId: string, runner?: BackOfficeExternal["runner"]) {
  const object = model.objects.find(item => item.id === objectId && !item.archived);
  const external = object?.external;
  if (!object || !external || external.key !== key) throw new IntakeError(409, "conflict", NOT_CONNECTED);
  if (runner && external.runner !== runner) throw new IntakeError(409, "conflict", runner === "computer" ? FIRM_RUNS : COMPUTERS_RUN);
  return { object, external };
}
const computerSource = (model: BackOfficeModel, key: string, objectId: string) => sourceOf(model, key, objectId, "computer");

/**
 * POST /api/back-office/external/pass: a computer starts a pass (`start`) when one is due (startable)
 * and no other computer holds the lease (5 minutes, renewed by each page), uploads a page of it (the
 * last with `done`), or ends it with the source's `problem`.
 * A page never touches a record its caller cannot read, nor tells anything of one.
 */
export async function externalPass(caller: DataCaller, raw: unknown) {
  const actor = await directoryActor(caller);
  const input = ExternalPassSchema.parse(raw);
  if (input.agentId) throw new IntakeError(403, "forbidden", AGENT);
  if ("start" in input) return startPass(caller, actor, input);
  if ("problem" in input) return failedPass(caller, actor, input);
  return withBackOfficeRevisions(caller, "external.index", async tx => {
    const stored = await storedModel(tx, caller.orgId, true);
    if (!stored) throw new IntakeError(409, "conflict", NOT_CONNECTED);
    const { object, external } = computerSource(stored.model, input.key, input.objectId);
    const where = passWhere(caller.orgId, external.key, object.id);
    const [held] = await tx.update(backOfficeExternalPasses).set({ leaseUntil: sql`now() + interval '5 minutes'` }).where(and(where,
      eq(backOfficeExternalPasses.passId, input.pass), sql`${backOfficeExternalPasses.leaseUntil} > now()`))
      .returning({ full: backOfficeExternalPasses.full, number: backOfficeExternalPasses.number, heldPass: backOfficeExternalPasses.heldPass });
    if (!held) throw new IntakeError(409, "conflict", LOST);
    const write: IndexWrite = { tx, reader: { caller, actor, model: stored.model }, object, external, seq: stored.root.cursor + 1, access: trackAccess(tx, caller.orgId), trusted: false };
    const written = await writeExternalItems(write, input.items, held.number);
    const finished = input.done ? await finishPass(write, held.full, held.number) : null;
    if (written.changed || finished?.changed) await tx.update(backOfficeModels).set({ cursor: write.seq }).where(eq(backOfficeModels.orgId, caller.orgId));
    await write.access.finish(stored.model, write.seq);
    const answer: ExternalPageAnswer = { written: written.written, unchanged: written.unchanged, archived: finished?.archived ?? 0, restored: written.restored,
      refused: written.refused, heldRemovals: (await heldFor(tx, write.reader, external.key, object.id, finished ? finished.heldPass : held.heldPass)).heldRemovals };
    return answer;
  });
}

const DueSchema = z.object({ leased: z.boolean(), full: z.boolean(), due: z.boolean(), soon: z.boolean(), changed_since: z.string().nullable(), busy: z.boolean(),
  pass_id: z.string().nullable(), started_full: z.boolean(), cursor: z.string().nullable(), number: z.coerce.number() });

/**
 * The pass row of a source and type, locked: whether a lease holds, a full pass is due (a day after the
 * last one, or never completed), any pass is due (15 minutes after the last start), whether the last
 * pass ended (or, never ended, started) less than 60 seconds ago (`soon`), and where an incremental
 * one starts (5 minutes for clock skew).
 */
async function passRow(tx: Tx, orgId: string, key: string, objectId: string) {
  await tx.insert(backOfficeExternalPasses).values({ orgId, sourceKey: key, objectId }).onConflictDoNothing();
  const [state] = await rows(tx, DueSchema, sql`SELECT COALESCE(pass_id IS NOT NULL AND lease_until > now(), false) AS leased,
    (last_full_at IS NULL OR last_completed_start IS NULL OR last_full_at < now() - interval '24 hours') AS full,
    (started_at IS NULL OR started_at < now() - interval '15 minutes') AS due,
    COALESCE(COALESCE(ended_at, started_at) > now() - interval '60 seconds', false) AS soon,
    to_char((last_completed_start - interval '5 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS changed_since,
    COALESCE(slice_until > now(), false) AS busy, pass_id::text AS pass_id, "full" AS started_full, cursor, number
    FROM back_office_external_passes WHERE org_id = ${orgId} AND source_key = ${key} AND object_id = ${objectId} FOR UPDATE`);
  return state;
}
const passWhere = (orgId: string, key: string, objectId: string) =>
  and(eq(backOfficeExternalPasses.orgId, orgId), eq(backOfficeExternalPasses.sourceKey, key), eq(backOfficeExternalPasses.objectId, objectId));
/** A new pass of a source and type: the next number. */
const passStart = (pass: string, full: boolean) => ({ passId: pass, number: sql`${backOfficeExternalPasses.number} + 1`, full,
  startedAt: sql`now()`, leaseUntil: sql`now() + interval '5 minutes'` });
/**
 * Whether a pass starts (null: not now) and whether it is full. Due ones start; `now`, and a firm
 * admin's `full`, ahead of time only once 60 seconds passed since the last pass ended (for everyone).
 * Full when due, asked for, or when its caller may read a record whose change waits for such a reader.
 */
async function startable(tx: Tx, reader: Reader, key: string, objectId: string, state: z.infer<typeof DueSchema>, ask: { now?: boolean; full?: boolean }) {
  const early = !state.soon && Boolean(ask.now || ask.full);
  if (state.leased || !(state.full || state.due || early)) return null;
  if (state.full || (early && ask.full)) return { full: true };
  const waiting = await tx.select({ id: backOfficeExternalRecords.recordId }).from(backOfficeExternalRecords).where(and(eq(backOfficeExternalRecords.orgId, reader.caller.orgId),
    eq(backOfficeExternalRecords.sourceKey, key), eq(backOfficeExternalRecords.objectId, objectId), eq(backOfficeExternalRecords.waiting, true)));
  return { full: waiting.length > 0 && (await shownTo(tx, reader, waiting.map(row => row.id))).size > 0 };
}

/** A pass the source failed: its lease released, the problem kept for the type's Settings; nothing archived. */
async function failedPass(caller: DataCaller, actor: BackOfficeActor, input: { key: string; objectId: string; pass: string; problem: z.infer<typeof SOURCE_PROBLEMS> }) {
  return db.transaction(async tx => {
    const stored = await storedModel(tx, caller.orgId, false);
    if (!stored) throw new IntakeError(409, "conflict", NOT_CONNECTED);
    const { object, external } = computerSource(stored.model, input.key, input.objectId);
    const ended = await tx.update(backOfficeExternalPasses).set({ passId: null, leaseUntil: null, endedAt: sql`now()`, problem: input.problem, problemAt: sql`now()` }).where(and(
      passWhere(caller.orgId, external.key, object.id), eq(backOfficeExternalPasses.passId, input.pass), sql`${backOfficeExternalPasses.leaseUntil} > now()`))
      .returning({ key: backOfficeExternalPasses.sourceKey });
    if (!ended.length) throw new IntakeError(409, "conflict", LOST);
    return { source: await sourceState(tx, { caller, actor, model: stored.model }, object, external) };
  });
}

async function startPass(caller: DataCaller, actor: BackOfficeActor, input: { key: string; objectId: string; now?: boolean; full?: true }) {
  return db.transaction(async tx => {
    const stored = await storedModel(tx, caller.orgId, false);
    if (!stored) throw new IntakeError(409, "conflict", NOT_CONNECTED);
    const { object, external } = computerSource(stored.model, input.key, input.objectId);
    const state = await passRow(tx, caller.orgId, external.key, object.id);
    // A full pass ahead of its time is a firm admin's; for anyone else, only when one is due.
    const start = await startable(tx, { caller, actor, model: stored.model }, external.key, object.id, state,
      { now: input.now, full: Boolean(input.full) && caller.orgRole === "org:admin" });
    if (!start) return { pass: null };
    const pass = randomUUID();
    await tx.update(backOfficeExternalPasses).set(passStart(pass, start.full)).where(passWhere(caller.orgId, external.key, object.id));
    return { pass, full: start.full, changedSince: start.full ? null : state.changed_since };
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
 * Writes a page of their records (`items`) as the index of `object`, in a signed transaction. Each
 * item's record: the one its row names; else the one record of the type the firm had with their id
 * as its source ID and no source of its own yet (an import), adopted under its id; else a new one
 * under externalRecordId, owned by no member, shared by the type's rule, with its automatic project
 * (a record already there that this source did not index is never taken over: refused). Written
 * only when its index values, marker or archive differ (an archived one is restored); each one here
 * is seen by pass number `pass`, also when refused (none: a record's details, read outside a pass,
 * leave what the passes saw). A record the caller cannot read is, unless `trusted`, neither written
 * nor restored, but seen, and answered as unchanged whatever came; when it differed it is marked
 * `waiting` (a pass by a reader is then full, startable), and the mark goes when a pass that may
 * touch it writes it or sees it equal. Counted as written or restored only what the caller may read
 * once written. A record with an `external:` marker is its source's: never adopted, whatever their id is.
 */
export async function writeExternalItems(write: IndexWrite, items: ExternalItem[], pass: number | null) {
  const { tx, reader: { caller: { orgId }, model }, object, external, seq, access } = write;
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
  const shown = await shownTo(tx, write.reader, existing.keys());
  const now = new Date().toISOString();
  const result = { written: 0, unchanged: 0, restored: 0, refused: [] as { id: string; message: string }[], changed: false };
  // Each item seen, with whether its change now waits for a pass by a reader (null: as it was).
  const seen = new Map<string, boolean | null>();
  const writes: { id: string; restored: boolean }[] = [];
  for (const item of page) {
    const id = targets.get(item.id) ?? externalRecordId(external.key, object.id, item.id);
    const before = existing.get(id), sourceId = externalSource(external.key, item.id), index = externalIndexValues(model, object, item, idOf);
    const hidden = Boolean(before && !shown.has(id));
    // Not this source's: no write, no row, and of a record the caller cannot read not even that it is there.
    if (before && (before.objectId !== object.id || !mapped.has(item.id) && !adopted.has(item.id))) {
      if (hidden) result.unchanged++;
      else result.refused.push({ id: item.id, message: TAKEN });
      continue;
    }
    const values = before && { ...before.values, ...index };
    const same = Boolean(before && values && !before.archivedAt && before.sourceId === sourceId && canonicalBackOfficeAudit(values) === canonicalBackOfficeAudit(before.values));
    if (hidden && !write.trusted) {
      seen.set(item.id, same ? null : true);
      result.unchanged++;
      continue;
    }
    try {
      if (await erasedRecord(tx, orgId, before)) throw new IntakeError(409, "conflict", BACK_OFFICE_ERASED);
      if (!before) {
        const values = { ...defaultBackOfficeValues(object), ...index };
        valid(object, values);
        const record = withBackOfficeSharing(BackOfficeRecordSchema.parse({ id, objectId: object.id, values, sourceId, ownerId: EXTERNAL_OWNER, access: "members", members: [],
          revision: 1, schemaRevision: model.revision, createdAt: now, updatedAt: now, archivedAt: null }), backOfficeNewSharing(object));
        if (mayChangeAccess(model, undefined, record)) await access.note(model, [record]);
        await tx.insert(backOfficeRecords).values({ orgId, id, objectId: object.id, data: record, revision: record.revision, seq });
        await matterProject(write, record, now);
        writes.push({ id, restored: false });
      } else if (same || !values) result.unchanged++;
      else {
        valid(object, values);
        const record = BackOfficeRecordSchema.parse({ ...before, values, sourceId, archivedAt: null, revision: before.revision + 1, schemaRevision: model.revision, updatedAt: now });
        if (mayChangeAccess(model, before, record)) await access.note(model, [record]);
        await tx.update(backOfficeRecords).set({ data: record, revision: record.revision, seq }).where(and(eq(backOfficeRecords.orgId, orgId), eq(backOfficeRecords.id, id)));
        await followingProject(write, before, record, now);
        writes.push({ id, restored: Boolean(before.archivedAt) });
      }
      seen.set(item.id, false);
    } catch (error) {
      if (!(error instanceof IntakeError || error instanceof z.ZodError)) throw error;
      if (hidden) result.unchanged++;
      else result.refused.push({ id: item.id, message: error.message });
      // A record that is here is still theirs, also when this write of it was refused.
      if (before) seen.set(item.id, null);
    }
  }
  // Counted as the caller may read them once written: of the others, nothing is told.
  const readable = await shownTo(tx, write.reader, writes.map(row => row.id));
  for (const row of writes)
    if (!readable.has(row.id)) result.unchanged++;
    else if (row.restored) result.restored++;
    else result.written++;
  result.changed = writes.length > 0;
  for (const waiting of [true, false, null]) {
    const part = [...seen].filter(([, flag]) => flag === waiting).map(([externalId]) => externalId);
    if (part.length)
      await tx.insert(backOfficeExternalRecords).values(part.map(externalId => ({ orgId, sourceKey: external.key, objectId: object.id, externalId,
        recordId: targets.get(externalId) ?? externalRecordId(external.key, object.id, externalId), seenPass: pass ?? 0, waiting: waiting ?? false })))
        .onConflictDoUpdate({ target: [backOfficeExternalRecords.orgId, backOfficeExternalRecords.sourceKey, backOfficeExternalRecords.objectId, backOfficeExternalRecords.externalId],
          set: { recordId: sql`excluded.record_id`, ...pass === null ? {} : { seenPass: pass }, ...waiting === null ? {} : { waiting } } });
  }
  return result;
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
async function matterProject({ tx, reader: { caller: { orgId }, model }, seq, access }: IndexWrite, record: BackOfficeRecord, now: string) {
  const project = backOfficeMatterProject(model, record, matterProjectId(record.id));
  if (!project || (await recordsById(tx, orgId, [project.id])).length) return;
  const automatic = withBackOfficeSharing(BackOfficeRecordSchema.parse({ ...project, revision: 1, schemaRevision: model.revision,
    access: "members", members: [], ownerId: record.ownerId, createdAt: now, updatedAt: now, archivedAt: null }), project.sharing);
  if (mayChangeAccess(model, undefined, automatic)) await access.note(model, [automatic]);
  await tx.insert(backOfficeRecords).values({ orgId, id: automatic.id, objectId: automatic.objectId, data: automatic, revision: automatic.revision, seq }).onConflictDoNothing();
}

/** A matter's untouched automatic project follows its name and archive (backOfficeMatterProjectUpdate), until someone opens it. */
async function followingProject({ tx, reader: { caller: { orgId }, model }, seq, access }: IndexWrite, before: BackOfficeRecord, after: BackOfficeRecord, now: string) {
  if (after.objectId !== "matters") return;
  const [project] = await recordsById(tx, orgId, [matterProjectId(after.id)]);
  if (!project) return;
  const opened = (await tx.select({ id: projects.id }).from(projects).where(and(eq(projects.orgId, orgId), eq(projects.id, project.id))).limit(1)).length > 0;
  const update = backOfficeMatterProjectUpdate(model, before, after, project, opened);
  if (!update) return;
  const next = BackOfficeRecordSchema.parse({ ...project, values: { ...project.values, ...update.values }, revision: project.revision + 1, schemaRevision: model.revision,
    updatedAt: now, archivedAt: update.archived === undefined ? project.archivedAt : update.archived ? after.archivedAt : null });
  if (mayChangeAccess(model, project, next)) await access.note(model, [next]);
  await tx.update(backOfficeRecords).set({ data: next, revision: next.revision, seq }).where(and(eq(backOfficeRecords.orgId, orgId), eq(backOfficeRecords.id, next.id)));
}

/** `run` signed as `action`, by whoever signs the transaction. */
async function asAction<T>(tx: Tx, action: string, run: () => Promise<T>) {
  const [{ saved }] = await rows(tx, z.object({ saved: z.string() }), sql`SELECT current_setting('app.back_office_action') AS saved`);
  await tx.execute(sql`SELECT set_config('app.back_office_action', ${action}, true)`);
  const result = await run();
  await tx.execute(sql`SELECT set_config('app.back_office_action', ${saved}, true)`);
  return result;
}

/** Archives these records of the source (`external.removed`), with their untouched automatic projects, none waiting any more; how many of them the reader may read. */
async function archiveRecords(write: IndexWrite, ids: string[], shown: ReadonlySet<string>) {
  const { tx, reader: { caller: { orgId }, model }, seq, access } = write;
  if (ids.length) await tx.update(backOfficeExternalRecords).set({ waiting: false }).where(and(eq(backOfficeExternalRecords.orgId, orgId), inArray(backOfficeExternalRecords.recordId, ids)));
  return asAction(tx, "external.removed", async () => {
    const now = new Date().toISOString();
    let archived = 0;
    for (const before of await recordsById(tx, orgId, ids)) {
      const record = BackOfficeRecordSchema.parse({ ...before, archivedAt: now, revision: before.revision + 1, schemaRevision: model.revision, updatedAt: now });
      if (mayChangeAccess(model, before, record)) await access.note(model, [record]);
      await tx.update(backOfficeRecords).set({ data: record, revision: record.revision, seq }).where(and(eq(backOfficeRecords.orgId, orgId), eq(backOfficeRecords.id, record.id)));
      await followingProject(write, before, record, now);
      if (shown.has(record.id)) archived++;
    }
    return archived;
  });
}

/**
 * The end of pass number `pass`. A full one archives the records of the source it did not see
 * (seen last by an earlier pass), with their untouched automatic projects; more than max(20, 10 %
 * rounded up) of the type's records from the source, or all of them, are held instead
 * (`removals_held`, `held_pass`) until a firm admin confirms them (confirmExternalRemovals). Held
 * removals stay until a full pass ends with none held; any completed pass reached the source, so it
 * clears another problem. Unless trusted, a record its caller cannot read is not archived but marked
 * `waiting`, for the next pass by someone who may read it.
 */
export async function finishPass(write: IndexWrite, full: boolean, pass: number) {
  const { tx, reader: { caller: { orgId } }, object, external } = write;
  let archived = 0, heldRemovals: number | null = null, changed = false;
  if (full) {
    const stale = await heldIds(tx, orgId, external.key, object.id, pass);
    const shown = await shownTo(tx, write.reader, stale);
    const removable = write.trusted ? stale : stale.filter(id => shown.has(id));
    const unread = stale.filter(id => !removable.includes(id));
    if (unread.length) await tx.update(backOfficeExternalRecords).set({ waiting: true }).where(and(eq(backOfficeExternalRecords.orgId, orgId), inArray(backOfficeExternalRecords.recordId, unread)));
    const [{ count }] = await rows(tx, CountSchema, sql`SELECT count(*)::int AS count ${current(orgId, external.key, object.id)}`);
    if (removable.length > Math.max(20, Math.ceil(count / 10)) || (removable.length && removable.length === count)) heldRemovals = removable.length;
    else if (removable.length) {
      archived = await archiveRecords(write, removable, shown);
      changed = true;
    }
  }
  const [row] = await tx.update(backOfficeExternalPasses).set({
    passId: null, leaseUntil: null, endedAt: sql`now()`, lastCompletedStart: sql`started_at`,
    ...(full ? { lastFullAt: sql`started_at`, heldRemovals, heldPass: heldRemovals === null ? null : pass,
      problem: heldRemovals === null ? null : "removals_held", problemAt: heldRemovals === null ? null : sql`now()` }
      : { problem: sql`CASE WHEN held_removals IS NOT NULL THEN 'removals_held' END`,
        problemAt: sql`CASE WHEN held_removals IS NOT NULL THEN COALESCE(CASE WHEN problem = 'removals_held' THEN problem_at END, now()) END` }),
  }).where(passWhere(orgId, external.key, object.id)).returning({ heldPass: backOfficeExternalPasses.heldPass });
  return { archived, changed, heldPass: row?.heldPass ?? null };
}

/**
 * POST /api/back-office/external/removals: a firm admin confirms the removals the status shows them
 * (`heldPass`, `heldRemovals`): exactly the records of the source and type that pass did not see, no
 * pass has seen since, and this admin may read, archived only while they are as many as sent; else
 * 409, nothing done. Held records the admin cannot read stay held.
 */
export async function confirmExternalRemovals(caller: DataCaller, raw: unknown) {
  const actor = await directoryActor(caller);
  const input = ExternalRemovalsSchema.parse(raw);
  if (input.agentId) throw new IntakeError(403, "forbidden", AGENT);
  if (caller.orgRole !== "org:admin") throw new IntakeError(403, "forbidden", CONFIRM);
  return withBackOfficeRevisions(caller, "external.removed", async tx => {
    const stored = await storedModel(tx, caller.orgId, true);
    if (!stored) throw new IntakeError(409, "conflict", NOT_CONNECTED);
    const { object, external } = sourceOf(stored.model, input.key, input.objectId);
    const where = passWhere(caller.orgId, external.key, object.id);
    const [row] = await tx.select({ heldPass: backOfficeExternalPasses.heldPass }).from(backOfficeExternalPasses).where(where).for("update");
    const stale = await heldIds(tx, caller.orgId, external.key, object.id, input.heldPass);
    const write: IndexWrite = { tx, reader: { caller, actor, model: stored.model }, object, external, seq: stored.root.cursor + 1, access: trackAccess(tx, caller.orgId), trusted: false };
    const shown = await shownTo(tx, write.reader, stale);
    if (row?.heldPass !== input.heldPass || shown.size !== input.heldRemovals) throw new IntakeError(409, "conflict", REMOVALS_CHANGED);
    const archived = await archiveRecords(write, [...shown], shown);
    const left = stale.length - shown.size;
    await tx.update(backOfficeExternalPasses).set(left ? { heldRemovals: left } : { heldRemovals: null, heldPass: null,
      problem: sql`CASE WHEN problem = 'removals_held' THEN NULL ELSE problem END`, problemAt: sql`CASE WHEN problem = 'removals_held' THEN NULL ELSE problem_at END` }).where(where);
    await tx.update(backOfficeModels).set({ cursor: write.seq }).where(eq(backOfficeModels.orgId, caller.orgId));
    await write.access.finish(stored.model, write.seq);
    return { archived, source: await sourceState(tx, write.reader, object, external) };
  });
}

/** Where a firm-run pass is at the source, between its slices: the next cursor, pages so far, and the cursors it had (hashed). */
const SliceSchema = z.object({ next: z.string().nullable(), pages: z.number().int(), seen: z.array(z.string()) });
const sliceOf = (text: string | null) => text ? SliceSchema.parse(JSON.parse(text)) : { next: null, pages: 0, seen: [] };
const cursorDigest = (cursor: string) => createHash("sha256").update(cursor).digest("hex").slice(0, 16);

/**
 * POST /api/back-office/external/refresh: the firm's server runs the pass of a source it calls, for at
 * most EXTERNAL.ms a request (`more`: call again), under the same lease, due rules, removal by pass id
 * and guard as the computers' passes (held removals: confirmExternalRemovals). One request at a time
 * runs it (`slice_until`): another gets `more: false` and nothing done. A failed call ends the pass
 * with its problem, the index as it is. The counts are of records the caller may read.
 */
export async function refreshExternal(caller: DataCaller, raw: unknown) {
  const actor = await directoryActor(caller);
  const input = ExternalRefreshSchema.parse(raw);
  if (input.agentId) throw new IntakeError(403, "forbidden", AGENT);
  const until = Date.now() + EXTERNAL.ms;
  const counts = { written: 0, archived: 0, restored: 0 };
  const claimed = await db.transaction(async tx => {
    const stored = await storedModel(tx, caller.orgId, false);
    if (!stored) throw new IntakeError(409, "conflict", NOT_CONNECTED);
    const { object, external } = sourceOf(stored.model, input.key, input.objectId, "firm");
    // Where the firm's server calls no other system, its refresh answers as for the computers' source.
    if (!externalCallsHere()) throw new IntakeError(409, "conflict", COMPUTERS_RUN);
    const accessKey = await sealedKey(tx, caller.orgId, external);
    const state = await passRow(tx, caller.orgId, external.key, object.id);
    const where = passWhere(caller.orgId, external.key, object.id);
    const found = { object, external, accessKey, changedSince: state.changed_since };
    if (state.busy) return { ...found, pass: null, busy: true };
    if (state.leased && state.pass_id) {
      await tx.update(backOfficeExternalPasses).set({ sliceUntil: sql`now() + interval '1 minute'` }).where(where);
      return { ...found, pass: state.pass_id, number: state.number, full: state.started_full, slice: sliceOf(state.cursor) };
    }
    const start = await startable(tx, { caller, actor, model: stored.model }, external.key, object.id, state, { now: input.now });
    if (!start) return { ...found, pass: null };
    const pass = randomUUID();
    await tx.update(backOfficeExternalPasses).set({ ...passStart(pass, start.full), sliceUntil: sql`now() + interval '1 minute'`, cursor: null }).where(where);
    return { ...found, pass, number: state.number + 1, full: start.full, slice: sliceOf(null) };
  });
  const { object, external, pass } = claimed;
  const where = passWhere(caller.orgId, external.key, object.id);
  // Another request's slice of the pass runs: this one waits for it and answers whether the pass goes on, so no
  // computer stops asking while the pass runs (its "Update now" would end early, and the pass go on after it).
  let more = "busy" in claimed && await afterSlice(where);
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
          const stored = await storedModel(tx, caller.orgId, true);
          if (!stored) throw new IntakeError(409, "conflict", NOT_CONNECTED);
          const current = sourceOf(stored.model, external.key, object.id, "firm");
          const held = await tx.update(backOfficeExternalPasses).set({ leaseUntil: sql`now() + interval '5 minutes'`, cursor: JSON.stringify(slice) })
            .where(and(where, eq(backOfficeExternalPasses.passId, pass), sql`${backOfficeExternalPasses.leaseUntil} > now()`)).returning({ full: backOfficeExternalPasses.full });
          if (!held.length) throw new IntakeError(409, "conflict", LOST);
          const write: IndexWrite = { tx, reader: { caller, actor, model: stored.model }, ...current, seq: stored.root.cursor + 1, access: trackAccess(tx, caller.orgId), trusted: true };
          const written = await writeExternalItems(write, page.items, claimed.number);
          const finished = next ? null : await finishPass(write, held[0].full, claimed.number);
          if (written.changed || finished?.changed) await tx.update(backOfficeModels).set({ cursor: write.seq }).where(eq(backOfficeModels.orgId, caller.orgId));
          await write.access.finish(stored.model, write.seq);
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
      await db.update(backOfficeExternalPasses).set({ passId: null, leaseUntil: null, endedAt: sql`now()`, cursor: null, problem: error.reason, problemAt: sql`now()` })
        .where(and(where, eq(backOfficeExternalPasses.passId, pass)));
    }
    await db.update(backOfficeExternalPasses).set({ sliceUntil: null }).where(where);
  }
  const source = await db.transaction(async tx => {
    const stored = await storedModel(tx, caller.orgId, false);
    return stored ? sourceState(tx, { caller, actor, model: stored.model }, object, external) : null;
  });
  return { more, source, ...counts };
}

/** fetchPublicJson's limit of one call. */
const EXTERNAL_CALL_MS = 10_000;
/** Waits while a slice of the pass runs in another request (its time and one call at most); then whether the pass goes on. */
async function afterSlice(where: ReturnType<typeof passWhere>) {
  for (const until = Date.now() + EXTERNAL.ms + EXTERNAL_CALL_MS; ;) {
    const [state] = await db.select({ busy: sql<boolean>`COALESCE(${backOfficeExternalPasses.sliceUntil} > now(), false)`,
      leased: sql<boolean>`COALESCE(${backOfficeExternalPasses.passId} IS NOT NULL AND ${backOfficeExternalPasses.leaseUntil} > now(), false)` })
      .from(backOfficeExternalPasses).where(where);
    if (!state?.busy || Date.now() >= until) return Boolean(state?.leased);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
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
    if (!stored || !record || !(await shownTo(tx, { caller, actor, model: stored.model }, [id])).has(id))
      throw new IntakeError(404, "not_found", NO_RECORD);
    const object = stored.model.objects.find(item => item.id === record.objectId && !item.archived);
    const theirs = object && externalOf(object, record);
    if (!object?.external || !theirs) throw new IntakeError(404, "not_found", NOT_EXTERNAL);
    if (object.external.runner !== "firm" || !externalCallsHere()) throw new IntakeError(409, "conflict", COMPUTERS_RUN);
    return { object, external: object.external, externalId: theirs.externalId, accessKey: await sealedKey(tx, caller.orgId, object.external) };
  });
  const { object, external } = found;
  const details = await firmConnector(external, found.accessKey).get({ type: ObjectIdSchema.parse(object.id), id: found.externalId }).catch((error: unknown) => {
    throw error instanceof ExternalCallError ? unreachable(502, external, error) : error;
  });
  if (!details) throw new IntakeError(410, "gone", `${external.system} no longer has this record, or it is not shown there.`);
  const fetchedAt = new Date().toISOString();
  // The index as the source has it now, and seen by the current pass number under the row lock removals
  // are confirmed under: a confirmation after this read no longer counts the record as held.
  await withBackOfficeRevisions(caller, "external.index", async tx => {
    const stored = await storedModel(tx, caller.orgId, true);
    const current = stored && stored.model.objects.find(item => item.id === object.id && !item.archived);
    if (!stored || !current?.external || current.external.key !== external.key) return;
    const [pass] = await tx.select({ number: backOfficeExternalPasses.number }).from(backOfficeExternalPasses)
      .where(passWhere(caller.orgId, external.key, object.id)).for("update");
    const write: IndexWrite = { tx, reader: { caller, actor, model: stored.model }, object: current, external: current.external, seq: stored.root.cursor + 1,
      access: trackAccess(tx, caller.orgId), trusted: true };
    if ((await writeExternalItems(write, [details.item], pass?.number ?? null)).changed)
      await tx.update(backOfficeModels).set({ cursor: write.seq }).where(eq(backOfficeModels.orgId, caller.orgId));
    await write.access.finish(stored.model, write.seq);
  });
  return { fetchedAt, details: details.details, url: details.url ?? null };
}
