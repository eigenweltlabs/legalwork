import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  BACK_OFFICE_AUDIT_GENESIS,
  BACK_OFFICE_AUDIT_VERSION,
  BackOfficeAuditActorSchema,
  BackOfficeAuditProofSchema,
  canonicalBackOfficeAudit,
  type BackOfficeAuditActor,
  type BackOfficeAuditEntry,
  type BackOfficeAuditHead,
  type BackOfficeAuditPayload,
  type BackOfficeHistoryExportBody,
} from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import { dataDirUsers } from "../db/schema.ts";
import {
  backOfficeAuditEntityKey,
  backOfficeAuditStateHash,
  newBackOfficeAuditNonce,
  signBackOfficeAudit,
  verifyBackOfficeAuditEntry,
  verifyBackOfficeAuditProofChain,
} from "./audit-integrity.ts";
import { signBackOfficeHistoryExport } from "./history-export.ts";
import { type DataCaller } from "../host/contract.ts";

// PostgreSQL tuple identities are meaningful only on this database instance
// and within one transaction-ID epoch.
const instance = sql`current_database()||':'||pg_postmaster_start_time()::text||':'||floor(pg_snapshot_xmax(pg_current_snapshot())::text::numeric / 4294967296)::text`;
const StreamSchema = z.object({
  database_instance: z.string(),
  org_id: z.string(),
  stream_id: z.string().uuid(),
  public_key: z.string(),
  created_at: z.coerce.date(),
});
const PendingSchema = z.object({
  id: z.coerce.number().int().positive().safe(),
  org_id: z.string(),
  entity_type: z.enum(["record", "model", "file", "proposal", "policy", "timesheet", "directory"]),
  entity_id: z.string(),
  previous_data: z.json().nullable(),
  next_data: z.json().nullable(),
  actor: BackOfficeAuditActorSchema,
  action: z.string(),
  model_revision: z.number(),
  recorded_at: z.coerce.date(),
});
const EnvelopeSchema = z
  .object({
    version: z.literal(1),
    nonce: z.string().regex(/^[a-f0-9]{24}$/),
    tag: z.string().regex(/^[a-f0-9]{32}$/),
    data: z.string(),
  })
  .strict();
type Stream = z.infer<typeof StreamSchema>;
type Principal = Pick<DataCaller, "orgId" | "userId">;

export async function lockBackOfficeRevisions(tx: Tx, orgId: string) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${"LegalWork.BackOffice.Revision.v1:" + orgId},0))`,
  );
}

function configuration() {
  const privateKey = process.env.BACK_OFFICE_AUDIT_PRIVATE_KEY?.trim();
  const encryptionKey = process.env.BACK_OFFICE_AUDIT_ENCRYPTION_KEY?.trim();
  if (!privateKey || !encryptionKey || !/^[a-f0-9]{64}$/.test(encryptionKey))
    throw new Error(
      "Back Office sharing requires a persistent audit signing key and a separate 32-byte encryption key.",
    );
  const key = createPrivateKey({
    key: Buffer.from(privateKey, "base64"),
    type: "pkcs8",
    format: "der",
  });
  if (key.asymmetricKeyType !== "ed25519")
    throw new Error("Back Office audit signing requires an Ed25519 key.");
  return {
    privateKey,
    publicKey: createPublicKey(key)
      .export({ type: "spki", format: "der" })
      .toString("base64"),
    encryptionKey: Buffer.from(encryptionKey, "hex"),
  };
}

/** Why the Back Office audit keys cannot be used, or null when they can. */
export function backOfficeAuditKeysProblem(): string | null {
  try {
    configuration();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function signPlatformHistoryExport(body: BackOfficeHistoryExportBody) {
  return signBackOfficeHistoryExport(body, configuration());
}
function encrypt(value: string, key: Buffer, context: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return {
    version: 1,
    nonce: nonce.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
    data: data.toString("base64"),
  };
}
function decrypt(raw: unknown, key: Buffer, context: string) {
  const envelope = EnvelopeSchema.parse(raw);
  const cipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.nonce, "hex"),
  );
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(Buffer.from(envelope.tag, "hex"));
  return Buffer.concat([
    cipher.update(Buffer.from(envelope.data, "base64")),
    cipher.final(),
  ]).toString("utf8");
}
const keyContext = (orgId: string) =>
  `LegalWork.BackOffice.ServerContentKey.v1:${orgId}`;
const payloadContext = (stream: Stream) =>
  `LegalWork.BackOffice.ServerHistory.v1:${stream.org_id}:${stream.stream_id}`;
const nonceContext = (stream: Stream, entityKey: string) =>
  `LegalWork.BackOffice.StateNonce.v2:${stream.org_id}:${stream.stream_id}:${entityKey}`;
const root = (stream: Stream): BackOfficeAuditHead => ({
  streamId: stream.stream_id,
  publicKey: stream.public_key,
  sequence: 0,
  hash: BACK_OFFICE_AUDIT_GENESIS,
});

/**
 * Rows still in the signed history: a record (or a record's file) without a release row (migrations/0014).
 * A release row exists only beside the signed release entry that ended the record's signed states, or for
 * a record never signed; so a release row forged for a record still signed leaves its signed state without
 * a row, and the projection fails.
 */
const signed = (row: "r" | "f", recordId: "id" | "record_id") =>
  sql.raw(`NOT EXISTS (SELECT 1 FROM back_office_history_releases h WHERE h.org_id = ${row}.org_id AND h.record_id = ${row}.${recordId})`);
async function current(tx: Tx, orgId: string, only?: Map<string, string[]>) {
  const ids = (kind: string) =>
    only
      ? sql`AND id = ANY(${sql.param(only.get(kind) ?? [])}::uuid[])`
      : sql``;
  const include = (kind: string) => !only || only.has(kind);
  const result = await tx.execute(sql`
    SELECT 'model' AS kind,'model' AS target,to_jsonb(m)-'org_id' AS data FROM back_office_models m WHERE org_id=${orgId} AND ${include("model")}
    UNION ALL SELECT 'record',id::text,to_jsonb(r)-'org_id' FROM back_office_records r WHERE org_id=${orgId} AND ${signed("r", "id")} ${ids("record")}
    UNION ALL SELECT 'file',id::text,to_jsonb(f)-'org_id' FROM back_office_files f WHERE org_id=${orgId} AND ${signed("f", "record_id")} ${ids("file")}
    UNION ALL SELECT 'proposal',id::text,to_jsonb(o)-'org_id' FROM back_office_operations o WHERE org_id=${orgId} ${ids("proposal")}
    UNION ALL SELECT 'timesheet',id::text,to_jsonb(s)-'org_id' FROM back_office_time_states s WHERE org_id=${orgId} ${ids("timesheet")}
    UNION ALL SELECT 'policy','permissions',COALESCE((SELECT jsonb_object_agg(entry.key,entry.value) FROM org_policies p CROSS JOIN LATERAL jsonb_each(p.entries) entry WHERE p.org_id=${orgId} AND (entry.key LIKE 'backOffice.%' OR entry.key = 'records.sync')),'{}'::jsonb) WHERE ${include("policy")}`);
  return result.rows.map((row) =>
    z
      .object({
        kind: PendingSchema.shape.entity_type,
        target: z.string(),
        data: z.json(),
      })
      .parse(row),
  );
}
function apply(expected: Map<string, string>, entry: BackOfficeAuditEntry) {
  const proof = entry.proof;
  if (proof.entityType === "directory") return;
  const empty = backOfficeAuditStateHash(null, null);
  if (proof.beforeHash !== (expected.get(proof.entityKey) ?? empty))
    throw new Error(
      "Back Office revision history contains an inconsistent state transition.",
    );
  if (proof.afterHash === empty) expected.delete(proof.entityKey);
  else expected.set(proof.entityKey, proof.afterHash);
}
// Tuple versions are cache invalidators, never evidence. Every new or replaced
// tuple is checked against its signed commitment. A cold worker verifies all.
type ProofPrefix = {
  stamp: string;
  head: BackOfficeAuditHead;
  expected: Map<string, string>;
  // Matter record id -> sequences of verified entries whose record names that
  // matter before or after (projectLinks, shown in the matter's history). The
  // matter is inside the sealed payload, so no database index can find them;
  // this map is derived from the same verified entries as `expected`.
  links: Map<string, number[]>;
};
type Verified = {
  proof?: ProofPrefix;
  readSnapshot?: string;
  rows: Map<
    string,
    { version: string; nonce: string; entityKey: string; hash: string }
  >;
  nonces: Map<string, { version: string; value: string }>;
};
const verified = new Map<string, Verified>();
function cacheFor(stream: Stream, key: Buffer): Verified {
  const id = createHmac("sha256", key)
    .update(JSON.stringify([stream.database_instance, stream.org_id, stream.stream_id, stream.public_key]))
    .digest("hex");
  const cache = verified.get(id) ?? { rows: new Map(), nonces: new Map() };
  verified.delete(id);
  verified.set(id, cache);
  if (verified.size > 8) verified.delete(verified.keys().next().value!);
  return cache;
}
async function assertProjection(
  tx: Tx,
  stream: Stream,
  expected: Map<string, string>,
  key: Buffer,
) {
  const nonces = await stateNonces(tx, stream, key),
    cache = cacheFor(stream, key);
  const org = stream.org_id;
  const versions = (
    await tx.execute(sql`
    SELECT 'model' AS kind,'model' AS target,xmin::text||':'||ctid::text AS version FROM back_office_models WHERE org_id=${org}
    UNION ALL SELECT 'record',id::text,xmin::text||':'||ctid::text FROM back_office_records r WHERE org_id=${org} AND ${signed("r", "id")}
    UNION ALL SELECT 'file',id::text,xmin::text||':'||ctid::text FROM back_office_files f WHERE org_id=${org} AND ${signed("f", "record_id")}
    UNION ALL SELECT 'proposal',id::text,xmin::text||':'||ctid::text FROM back_office_operations WHERE org_id=${org}
    UNION ALL SELECT 'timesheet',id::text,xmin::text||':'||ctid::text FROM back_office_time_states WHERE org_id=${org}
    UNION ALL SELECT 'policy','permissions',COALESCE((SELECT xmin::text||':'||ctid::text FROM org_policies WHERE org_id=${org}),'absent')`)
  ).rows;
  const mismatch = () =>
    new Error(
      "Back Office database contents differ from their signed revision history.",
    );
  if (nonces.size < expected.size) throw new Error("Back Office commitment nonce is missing.");
  if (versions.length !== expected.size || versions.length !== nonces.size) throw mismatch();
  const next: Verified["rows"] = new Map(),
    changed = new Map<string, string[]>();
  for (const tuple of versions) {
    const kind = String(tuple.kind),
      target = String(tuple.target),
      version = String(tuple.version),
      id = kind + ":" + target;
    const previous = cache.rows.get(id),
      entityKey =
        previous?.entityKey ??
        backOfficeAuditEntityKey(
          org,
          PendingSchema.shape.entity_type.parse(kind),
          target,
        );
    const nonce = nonces.get(entityKey);
    if (!nonce) throw new Error("Back Office commitment nonce is missing.");
    if (
      previous &&
      previous.version === version &&
      previous.nonce === nonce &&
      previous.hash === expected.get(entityKey)
    )
      next.set(id, previous);
    else {
      const ids = changed.get(kind) ?? [];
      ids.push(target);
      changed.set(kind, ids);
      next.set(id, { version, nonce, entityKey, hash: "" });
    }
  }
  if (changed.size) {
    for (const row of await current(tx, org, changed)) {
      const state = next.get(row.kind + ":" + row.target);
      if (!state) throw mismatch();
      state.hash = backOfficeAuditStateHash(row.data, state.nonce);
      if (state.hash !== expected.get(state.entityKey)) throw mismatch();
    }
    if ([...next.values()].some((row) => !row.hash)) throw mismatch();
  }
  cache.rows = next;
}
async function stateNonces(tx: Tx, stream: Stream, key: Buffer) {
  const cache = cacheFor(stream, key),
    next: Verified["nonces"] = new Map();
  const versions = await tx.execute(
    sql`SELECT entity_key,xmin::text||':'||ctid::text AS version FROM back_office_revision_state_nonces WHERE org_id=${stream.org_id}`,
  );
  const needed: string[] = [];
  for (const tuple of versions.rows) {
    const id = String(tuple.entity_key),
      version = String(tuple.version),
      previous = cache.nonces.get(id);
    if (previous?.version === version) next.set(id, previous);
    else {
      next.set(id, { version, value: "" });
      needed.push(id);
    }
  }
  if (needed.length) {
    const rows = await tx.execute(
      sql`SELECT entity_key,sealed_nonce FROM back_office_revision_state_nonces WHERE org_id=${stream.org_id} AND entity_key=ANY(${sql.param(needed)}::text[])`,
    );
    for (const row of rows.rows) {
      const id = String(row.entity_key);
      next.get(id)!.value = z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .parse(decrypt(row.sealed_nonce, key, nonceContext(stream, id)));
    }
  }
  cache.nonces = next;
  return new Map([...next].map(([id, row]) => [id, row.value]));
}
async function prefixStamp(tx: Tx, org: string, through: number) {
  // Bound each SQL aggregate even for very long histories.
  const result =
    await tx.execute(sql`SELECT block,encode(sha256(convert_to(string_agg(sequence::text||':'||version,',' ORDER BY sequence),'UTF8')),'hex') AS stamp
    FROM (SELECT sequence,sequence/1024 AS block,xmin::text||':'||ctid::text AS version FROM back_office_revision_entries WHERE org_id=${org} AND sequence<=${through}) entries
    GROUP BY block ORDER BY block`);
  return result.rows.map((row) => String(row.stamp)).join(".");
}
async function verifiedHistory(tx: Tx, stream: Stream, key: Buffer) {
  const cache = cacheFor(stream, key);
  const last = await tx.execute(
    sql`SELECT coalesce(max(sequence),0) AS sequence FROM back_office_revision_entries WHERE org_id=${stream.org_id}`,
  );
  const end = Number(last.rows[0].sequence);
  const old = cache.proof;
  const prior =
    old &&
    old.head.sequence <= end &&
    (await prefixStamp(tx, stream.org_id, old.head.sequence)) === old.stamp
      ? old
      : undefined;
  if (prior?.head.sequence === end)
    return { head: prior.head, expected: new Map(prior.expected), links: prior.links, stamp: prior.stamp };

  const stamp = await prefixStamp(tx, stream.org_id, end);
  let head = prior?.head ?? root(stream);
  const expected = new Map(prior?.expected);
  const links = new Map(prior?.links);
  // Catch up a cold worker in pages. Only verified commitments are retained.
  while (head.sequence < end) {
    const rows =
      await tx.execute(sql`SELECT sequence,event_id,proof,sealed FROM back_office_revision_entries
      WHERE org_id=${stream.org_id} AND sequence>${head.sequence} AND sequence<=${end} ORDER BY sequence LIMIT 512`);
    if (!rows.rows.length)
      throw new Error("Back Office history is incomplete.");
    for (const row of rows.rows) {
      const entry = decodeEntry(stream, key, row);
      const proof = entry.proof;
      if (
        proof.sequence !== head.sequence + 1 ||
        proof.previousHash !== head.hash ||
        proof.publicKey !== head.publicKey ||
        proof.streamId !== head.streamId
      )
        throw new Error(
          "Back Office history does not extend its verified checkpoint.",
        );
      apply(expected, entry);
      link(links, entry);
      head = { ...head, sequence: proof.sequence, hash: proof.hash };
    }
  }
  if ((await prefixStamp(tx, stream.org_id, end)) !== stamp)
    throw new Error("Back Office history changed during verification.");
  cache.proof = { head, expected: new Map(expected), stamp, links };
  return { head, expected, links, stamp };
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A record state as history shows it: the record itself or a row envelope's `data`. */
function recordStates(entry: BackOfficeAuditEntry) {
  if (entry.payload.entityType !== "record") return [];
  return [entry.payload.before, entry.payload.after].flatMap((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const inner = value.data;
    return [value, ...(inner && typeof inner === "object" && !Array.isArray(inner) ? [inner] : [])].flatMap((state) => {
      const values = state.values;
      return values && typeof values === "object" && !Array.isArray(values) ? [{ objectId: state.objectId, values }] : [];
    });
  });
}
/** Adds an entry to the matter -> sequences map when one of its record states is a projectLink naming a matter. */
function link(links: Map<string, number[]>, entry: BackOfficeAuditEntry) {
  const matters = new Set(
    recordStates(entry).flatMap((state) =>
      state.objectId === "projectLinks" && typeof state.values.matter === "string" ? [state.values.matter] : [],
    ),
  );
  // Copy on write: an earlier checkpoint may share the array.
  for (const matter of matters) links.set(matter, [...(links.get(matter) ?? []), entry.proof.sequence]);
}
function decodeEntry(
  stream: Stream,
  key: Buffer,
  row: Record<string, unknown>,
) {
  const entry = verifyBackOfficeAuditEntry({
    proof: row.proof,
    payload: JSON.parse(decrypt(row.sealed, key, payloadContext(stream))),
  });
  if (
    entry.payload.scope !== stream.org_id ||
    entry.payload.eventId !== row.event_id ||
    entry.proof.sequence !== Number(row.sequence)
  )
    throw new Error(
      "Back Office revision attribution differs from its stored identity.",
    );
  return entry;
}
async function read(tx: Tx, stream: Stream, key: Buffer) {
  const rows = await tx.execute(
    sql`SELECT sequence,event_id,proof,sealed FROM back_office_revision_entries WHERE org_id=${stream.org_id} ORDER BY sequence`,
  );
  const proofs = rows.rows.map((row) =>
    BackOfficeAuditProofSchema.parse(row.proof),
  );
  const head = verifyBackOfficeAuditProofChain(proofs, root(stream));
  const entries = rows.rows.map((row) => decodeEntry(stream, key, row));
  const expected = new Map<string, string>();
  for (const entry of entries) apply(expected, entry);
  return { entries, head, expected };
}

/** Authenticated caller attribution is supplied by the server, never by a record patch. */
export async function platformAuditActor(
  caller: Principal,
): Promise<BackOfficeAuditActor> {
  const [user] = await db
    .select({ name: dataDirUsers.name })
    .from(dataDirUsers)
    .where(eq(dataDirUsers.userId, caller.userId))
    .limit(1);
  const name = user?.name?.trim().slice(0, 200);
  return {
    id: caller.userId,
    name: name ? name : null,
    kind: "user",
    identitySource: "platform",
    deviceId: null,
    agentId: null,
  };
}

/**
 * Attributes the writes that follow in this audited transaction to the agent of
 * LegalWork the member used (BackOfficeAgentIdSchema), or to the member alone
 * (null). The author stays the authenticated caller, which the capture trigger
 * checks; LegalWork only names the tool it acted through, as its own signed
 * history on the member's computer does.
 */
export async function attributeToAgent(tx: Tx, agentId: string | null): Promise<void> {
  await tx.execute(
    sql`SELECT set_config('app.back_office_actor',(current_setting('app.back_office_actor')::jsonb || jsonb_build_object('kind',${agentId ? "agent" : "user"}::text,'agentId',${agentId}::text))::text,true)`,
  );
}

/** One org lock covers baseline, business changes, capture and signed evidence. */
export async function withBackOfficeRevisions<T>(
  caller: Principal,
  action: string,
  run: (tx: Tx) => Promise<T>,
  existingTransaction?: Tx,
): Promise<T> {
  const identity = configuration();
  const transaction = async (tx: Tx) => {
    await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
    await lockBackOfficeRevisions(tx, caller.orgId);
    const actor = await platformAuditActor(caller);
    await tx.execute(
      sql`SELECT set_config('app.back_office_org',${caller.orgId},true), set_config('app.back_office_actor',${JSON.stringify(actor)},true), set_config('app.back_office_action',${action},true), set_config('app.back_office_finalize','1',true)`,
    );
    // The firm's record index from before its version (migrations/0006) is rebuilt under this lock.
    await tx.execute(sql`SELECT back_office_index_ensure(${caller.orgId})`);
    const result = await tx.execute(
      sql`SELECT *,${instance} AS database_instance FROM back_office_revision_streams WHERE org_id=${caller.orgId}`,
    );
    let stream: Stream;
    let key: Buffer;
    let first = false;
    if (result.rows.length) {
      stream = StreamSchema.parse(result.rows[0]);
      if (stream.public_key !== identity.publicKey)
        throw new Error(
          "Back Office audit signing identity differs from the pinned server key.",
        );
      const keys = await tx.execute(
        sql`SELECT wrapped_key FROM back_office_revision_keys WHERE org_id=${caller.orgId}`,
      );
      if (!keys.rows.length)
        throw new Error(
          "Back Office history content key is unavailable. History cannot be reset automatically.",
        );
      key = Buffer.from(
        decrypt(
          keys.rows[0].wrapped_key,
          identity.encryptionKey,
          keyContext(caller.orgId),
        ),
        "hex",
      );
      if (key.byteLength !== 32)
        throw new Error("Back Office history content key is invalid.");
    } else {
      first = true;
      const streamId = randomUUID();
      const inserted = await tx.execute(
        sql`INSERT INTO back_office_revision_streams(org_id,stream_id,public_key) VALUES(${caller.orgId},${streamId},${identity.publicKey}) RETURNING *,${instance} AS database_instance`,
      );
      stream = StreamSchema.parse(inserted.rows[0]);
      key = randomBytes(32);
      await tx.execute(
        sql`INSERT INTO back_office_revision_keys(org_id,wrapped_key) VALUES(${caller.orgId},${JSON.stringify(encrypt(key.toString("hex"), identity.encryptionKey, keyContext(caller.orgId)))}::jsonb)`,
      );
    }
    const history = await verifiedHistory(tx, stream, key);
    const nonces = await stateNonces(tx, stream, key);
    const links = new Map(history.links);
    let head = history.head;
    const signedRows: SQL[] = [];
    const flushSigned = async () => {
      if (!signedRows.length) return;
      await tx.execute(sql`INSERT INTO back_office_revision_entries(org_id,sequence,event_id,pending_id,proof,sealed,authorization_body,authorization_tag)
        VALUES ${sql.join(signedRows, sql`,`)}`);
      signedRows.length = 0;
    };
    const append = async (
      payload: Omit<
        BackOfficeAuditPayload,
        | "version"
        | "streamId"
        | "sequence"
        | "eventId"
        | "payloadNonce"
        | "beforeNonce"
        | "afterNonce"
      >,
      pendingId: number | null,
    ) => {
      const entityKey = backOfficeAuditEntityKey(
        payload.scope,
        payload.entityType,
        payload.entityId,
      );
      const beforeNonce =
        payload.before === null ? null : nonces.get(entityKey);
      if (beforeNonce === undefined)
        throw new Error("Back Office prior state commitment nonce is missing.");
      const afterNonce =
        payload.after === null ? null : newBackOfficeAuditNonce();
      const entry = signBackOfficeAudit(
        {
          ...payload,
          version: BACK_OFFICE_AUDIT_VERSION,
          payloadNonce: newBackOfficeAuditNonce(),
          beforeNonce,
          afterNonce,
          streamId: stream.stream_id,
          sequence: head.sequence + 1,
          eventId: randomUUID(),
        },
        head.hash,
        identity,
      );
      apply(history.expected, entry);
      link(links, entry);
      if (payload.entityType !== "directory") {
        if (afterNonce === null) nonces.delete(entityKey);
        else nonces.set(entityKey, afterNonce);
      }
      const sealed = encrypt(
        canonicalBackOfficeAudit(entry.payload),
        key,
        payloadContext(stream),
      );
      const authorizationBody = canonicalBackOfficeAudit({
        orgId: caller.orgId,
        sequence: entry.proof.sequence,
        eventId: entry.payload.eventId,
        pendingId,
        proof: entry.proof,
        sealed,
        stateNonce:
          payload.entityType === "directory" || afterNonce === null
            ? null
            : encrypt(afterNonce, key, nonceContext(stream, entityKey)),
      });
      const authorityKey = createHmac("sha256", identity.encryptionKey)
        .update("LegalWork.BackOffice.DatabaseAuthority.v1")
        .digest();
      const authorizationTag = createHmac("sha256", authorityKey)
        .update(authorizationBody)
        .digest("hex");
      signedRows.push(sql`(${caller.orgId},${entry.proof.sequence},${entry.payload.eventId},${pendingId},${JSON.stringify(entry.proof)}::jsonb,${JSON.stringify(sealed)}::jsonb,${authorizationBody},${authorizationTag})`);
      if (signedRows.length >= 64) await flushSigned();
      head = {
        streamId: stream.stream_id,
        sequence: entry.proof.sequence,
        hash: entry.proof.hash,
        publicKey: stream.public_key,
      };
    };
    if (first) {
      const legacy = await tx.execute(
        sql`SELECT to_jsonb(a) AS data FROM back_office_audit a WHERE org_id=${caller.orgId} ORDER BY id`,
      );
      const baselineActor: BackOfficeAuditActor = {
        id: "migration",
        name: "Existing data baseline",
        kind: "system",
        identitySource: "migration",
        deviceId: null,
        agentId: null,
      };
      await append(
        {
          scope: caller.orgId,
          recordedAt: stream.created_at.toISOString(),
          actor: baselineActor,
          action: "directory.baseline",
          entityType: "directory",
          entityId: "baseline",
          modelRevision: 0,
          before: null,
          after: {
            guaranteeStartsAt: stream.created_at.toISOString(),
            legacy: legacy.rows.map((row) => z.json().parse(row.data)),
          },
        },
        null,
      );
      for (const row of await current(tx, caller.orgId))
        await append(
          {
            scope: caller.orgId,
            recordedAt: stream.created_at.toISOString(),
            actor: baselineActor,
            action: `baseline.${row.kind}`,
            entityType: row.kind,
            entityId: row.target,
            modelRevision: 0,
            before: null,
            after: row.data,
          },
          null,
        );
      await flushSigned();
    }
    await assertProjection(tx, stream, history.expected, key);
    const value = await run(tx);
    // The model's revisions first: a request that changes the model and writes records stamped with its new
    // revision (a sync with a model change, a backfill) saves the model last, but every record entry names a
    // model revision that is signed before it. Otherwise in the order written.
    const pending = await tx.execute(
      sql`SELECT * FROM back_office_revision_pending WHERE org_id=${caller.orgId} AND transaction_id=txid_current() ORDER BY entity_type <> 'model', id`,
    );
    for (const raw of pending.rows) {
      const row = PendingSchema.parse(raw);
      await append(
        {
          scope: caller.orgId,
          recordedAt: row.recorded_at.toISOString(),
          actor: row.actor,
          action: row.action,
          entityType: row.entity_type,
          entityId: row.entity_id,
          modelRevision: row.model_revision,
          before: row.previous_data,
          after: row.next_data,
        },
        row.id,
      );
    }
    await flushSigned();
    if (pending.rows.length)
      await tx.execute(sql`DELETE FROM back_office_revision_pending WHERE org_id=${caller.orgId} AND transaction_id=txid_current()`);
    await assertProjection(tx, stream, history.expected, key);
    if (first || pending.rows.length) {
      const cache = cacheFor(stream, key),
        start = cache.proof;
      if (
        !start ||
        (await prefixStamp(tx, stream.org_id, start.head.sequence)) ===
          start.stamp
      )
        cache.proof = {
          head,
          expected: new Map(history.expected),
          stamp: await prefixStamp(tx, stream.org_id, head.sequence),
          links,
        };
    }
    return value;
  };
  return existingTransaction
    ? transaction(existingTransaction)
    : db.transaction(transaction);
}

/** Called only inside one PostgreSQL REPEATABLE READ, READ ONLY snapshot. */
export async function verifyDirectoryRead(tx: Tx, orgId: string) {
  await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
  const identity = configuration();
  const rows =
    await tx.execute(sql`SELECT s.*,${instance} AS database_instance,k.wrapped_key,pg_current_snapshot()::text AS snapshot
    FROM back_office_revision_streams s LEFT JOIN back_office_revision_keys k USING(org_id)
    WHERE s.org_id=${orgId}`);
  if (!rows.rows.length) return false;
  const raw = rows.rows[0],
    stream = StreamSchema.parse(raw);
  if (stream.public_key !== identity.publicKey || !raw.wrapped_key)
    throw new Error("Back Office signing or content key is unavailable.");
  const key = Buffer.from(
    decrypt(raw.wrapped_key, identity.encryptionKey, keyContext(orgId)),
    "hex",
  );
  const cache = cacheFor(stream, key),
    snapshot = String(raw.snapshot);
  if (cache.readSnapshot !== snapshot) {
    const history = await verifiedHistory(tx, stream, key);
    await assertProjection(tx, stream, history.expected, key);
    cache.readSnapshot = snapshot;
  }
  return true;
}

async function openRevisions(tx: Tx, orgId: string) {
  await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
  await lockBackOfficeRevisions(tx, orgId);
  const identity = configuration();
  const rows = await tx.execute(
    sql`SELECT *,${instance} AS database_instance FROM back_office_revision_streams WHERE org_id=${orgId}`,
  );
  if (!rows.rows.length) return null;
  const stream = StreamSchema.parse(rows.rows[0]);
  if (stream.public_key !== identity.publicKey)
    throw new Error("Back Office audit identity changed.");
  const keys = await tx.execute(
    sql`SELECT wrapped_key FROM back_office_revision_keys WHERE org_id=${orgId}`,
  );
  if (!keys.rows.length)
    throw new Error("Back Office history content access has been removed.");
  const key = Buffer.from(
    decrypt(
      keys.rows[0].wrapped_key,
      identity.encryptionKey,
      keyContext(orgId),
    ),
    "hex",
  );
  return { stream, key };
}

/** Internal full evidence reader. Public history/export must apply record/field ACLs.
 * Verifies the whole chain from its root on every call (both signatures of
 * every entry, every payload, every state transition) and the projection of
 * every Back Office row. Exports and view histories use it. */
export async function readBackOfficeRevisions(tx: Tx, orgId: string) {
  const opened = await openRevisions(tx, orgId);
  if (!opened) return null;
  const { stream, key } = opened;
  const result = await read(tx, stream, key);
  await assertProjection(tx, stream, result.expected, key);
  return { entries: result.entries, head: result.head };
}

/**
 * The entries one record's (or the model's) history is built from, instead of
 * the firm's whole chain: the model's entries, the record's own, those of
 * project links that name it as their matter, and the own entries of every
 * record its displayed states reach through `matter` or a relation value (with
 * their matter chains). `readableBackOfficeHistory` reads nothing else for a
 * record or model target, so its result over these entries and these records'
 * current rows equals its result over the whole chain and all records.
 *
 * Integrity (docs/back-office-revisions.md, "What a history read verifies"):
 * - The chain is the one `verifiedHistory` verified: from its root on this
 *   worker's first use of the stream, afterwards every new entry, with the
 *   SQL stamp of every older entry's tuple version unchanged. Every Back Office
 *   write relies on the same checkpoint. The caller runs inside
 *   `withBackOfficeRevisions`, which also checked every row's projection.
 * - Each entry read here is decrypted and its payload checked against its
 *   signed proof again; the stamp is re-checked after reading, so the rows read
 *   are the tuple versions that were verified.
 * - Per entity, the entries read must replay from empty to the verified state
 *   commitment of that entity: an entity's entry missing from the index query
 *   fails the read.
 * Not re-done per request (it was before): the Ed25519 signature check of
 * every entry of the firm, from the root, by this request.
 */
export async function readBackOfficeEntityRevisions(
  tx: Tx,
  orgId: string,
  target: { type: "record" | "model"; id: string },
) {
  const opened = await openRevisions(tx, orgId);
  if (!opened) return null;
  const { stream, key } = opened;
  const history = await verifiedHistory(tx, stream, key);
  const entries = new Map<number, BackOfficeAuditEntry>();
  // A record's entries with its time state's (migrations/0015): a time entry's project at each version.
  const recordKeys = (id: string) => [backOfficeAuditEntityKey(orgId, "record", id), backOfficeAuditEntityKey(orgId, "timesheet", id)];
  const complete = new Set([backOfficeAuditEntityKey(orgId, "model", "model")]);
  const ids = new Set<string>(), shown = new Set<string>();
  const linked = new Set(target.type === "record" ? history.links.get(target.id) : []);
  if (target.type === "record") {
    ids.add(target.id);
    shown.add(target.id);
    for (const key of recordKeys(target.id)) complete.add(key);
  }
  let keys = [...complete], sequences = [...linked];
  while (keys.length || sequences.length) {
    // Two index lookups: back_office_revision_entries_entity (org_id, proof->>'entityKey', sequence) and the primary key.
    const rows = await tx.execute(sql`SELECT sequence,event_id,proof,sealed FROM back_office_revision_entries
      WHERE org_id=${orgId} AND (proof->>'entityKey')=ANY(${sql.param(keys)}::text[]) AND sequence<=${history.head.sequence}
      UNION ALL SELECT sequence,event_id,proof,sealed FROM back_office_revision_entries
      WHERE org_id=${orgId} AND sequence=ANY(${sql.param(sequences)}::bigint[]) AND sequence<=${history.head.sequence}
      ORDER BY sequence`);
    const next = new Set<string>();
    for (const row of rows.rows) {
      if (entries.has(Number(row.sequence))) continue;
      const entry = decodeEntry(stream, key, row);
      if (entry.proof.streamId !== stream.stream_id || entry.proof.publicKey !== stream.public_key)
        throw new Error("Back Office history does not extend its verified checkpoint.");
      entries.set(entry.proof.sequence, entry);
      if (entry.payload.entityType !== "record") continue;
      const own = entry.payload.entityId;
      if (linked.has(entry.proof.sequence)) shown.add(own);
      next.add(own);
      for (const state of recordStates(entry)) {
        next.add(String(state.values.matter));
        if (shown.has(own))
          for (const value of Object.values(state.values))
            for (const id of Array.isArray(value) ? value : [value]) next.add(String(id));
      }
    }
    keys = [];
    sequences = [];
    for (const id of next)
      if (uuid.test(id) && !ids.has(id)) {
        ids.add(id);
        for (const key of recordKeys(id)) {
          complete.add(key);
          keys.push(key);
        }
      }
  }
  if ((await prefixStamp(tx, orgId, history.head.sequence)) !== history.stamp)
    throw new Error("Back Office history changed during verification.");
  const ordered = [...entries.values()].sort((a, b) => a.proof.sequence - b.proof.sequence);
  const states = new Map<string, string>();
  for (const entry of ordered) {
    if (!complete.has(entry.proof.entityKey))
      throw new Error("Back Office history contains an entry of an unexpected entity.");
    apply(states, entry);
  }
  for (const entity of complete)
    if (states.get(entity) !== history.expected.get(entity))
      throw new Error("Back Office history of this entry is incomplete.");
  return { entries: ordered, head: history.head, recordIds: [...ids] };
}
