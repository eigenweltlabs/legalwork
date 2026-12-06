import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { z } from "zod";
import type { SqliteHandle } from "../runtime-db.js";
import {
  BACK_OFFICE_AUDIT_GENESIS,
  BACK_OFFICE_AUDIT_VERSION,
  BackOfficeAuditActorSchema,
  BackOfficeAuditProofSchema,
  canonicalBackOfficeAudit,
  type BackOfficeActor,
  type BackOfficeAuditActor,
  type BackOfficeAuditEntry,
  type BackOfficeAuditHead,
  type BackOfficeAuditPayload,
  type BackOfficeAuditProof,
} from "./schema.js";
import {
  backOfficeAuditEntityKey,
  backOfficeAuditDigest,
  backOfficeAuditScopeKey,
  backOfficeAuditStateHash,
  newBackOfficeAuditNonce,
  signBackOfficeAudit,
  verifyBackOfficeAuditEntry,
  verifyBackOfficeAuditProof,
} from "./audit-integrity.js";
import type { BackOfficeAuditStorage } from "./audit-storage.js";

const JsonSchema = z.json();
const PendingSchema = z.object({
  seq: z.number(),
  scope: z.string(),
  kind: z.enum(["record", "model", "view", "proposal", "replica", "file", "timesheet"]),
  target: z.string(),
  before_data: z.string().nullable(),
  after_data: z.string().nullable(),
  actor: z.string(),
  action: z.string(),
  model_revision: z.number(),
});
const StreamSchema = z.object({
  stream_id: z.string().uuid(),
  scope: z.string(),
  public_key: z.string(),
  created_at: z.string(),
});
const RowSchema = z.object({
  stream_id: z.string(),
  sequence: z.number(),
  event_id: z.string(),
  proof: z.string(),
  sealed: z.string(),
});

export const BACK_OFFICE_JOURNAL_TABLES = `
CREATE TABLE IF NOT EXISTS bo_journal_context (id INTEGER PRIMARY KEY CHECK(id=1), actor TEXT NOT NULL, action TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bo_journal_pending (seq INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, before_data TEXT, after_data TEXT, actor TEXT NOT NULL, action TEXT NOT NULL, model_revision INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bo_journal_streams (stream_id TEXT PRIMARY KEY, scope TEXT NOT NULL, public_key TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bo_journal_active (scope TEXT PRIMARY KEY, stream_id TEXT NOT NULL REFERENCES bo_journal_streams(stream_id));
CREATE TABLE IF NOT EXISTS bo_journal_entries (stream_id TEXT NOT NULL REFERENCES bo_journal_streams(stream_id), sequence INTEGER NOT NULL, event_id TEXT NOT NULL UNIQUE, proof TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY(stream_id,sequence));
CREATE TABLE IF NOT EXISTS bo_journal_state_nonces (stream_id TEXT NOT NULL REFERENCES bo_journal_streams(stream_id), entity_key TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY(stream_id,entity_key));
CREATE INDEX IF NOT EXISTS bo_journal_entries_entity ON bo_journal_entries(stream_id,json_extract(proof,'$.entityKey'),sequence);
CREATE TRIGGER IF NOT EXISTS bo_journal_state_nonces_guard_insert BEFORE INSERT ON bo_journal_state_nonces BEGIN SELECT RAISE(ABORT,'Back Office nonce changes require an audited transaction') WHERE NOT EXISTS(SELECT 1 FROM bo_journal_context WHERE id=1); END;
CREATE TRIGGER IF NOT EXISTS bo_journal_state_nonces_guard_update BEFORE UPDATE ON bo_journal_state_nonces BEGIN SELECT RAISE(ABORT,'Back Office nonce changes require an audited transaction') WHERE NOT EXISTS(SELECT 1 FROM bo_journal_context WHERE id=1); END;
CREATE TRIGGER IF NOT EXISTS bo_journal_state_nonces_guard_delete BEFORE DELETE ON bo_journal_state_nonces BEGIN SELECT RAISE(ABORT,'Back Office nonce changes require an audited transaction') WHERE NOT EXISTS(SELECT 1 FROM bo_journal_context WHERE id=1); END;
CREATE TRIGGER IF NOT EXISTS bo_journal_entries_no_update BEFORE UPDATE ON bo_journal_entries BEGIN SELECT RAISE(ABORT,'Back Office audit history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS bo_journal_entries_no_delete BEFORE DELETE ON bo_journal_entries BEGIN SELECT RAISE(ABORT,'Back Office audit history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS bo_journal_streams_no_update BEFORE UPDATE ON bo_journal_streams BEGIN SELECT RAISE(ABORT,'Back Office audit identity is immutable'); END;
CREATE TRIGGER IF NOT EXISTS bo_journal_streams_no_delete BEFORE DELETE ON bo_journal_streams BEGIN SELECT RAISE(ABORT,'Back Office audit identity is immutable'); END;
CREATE TRIGGER IF NOT EXISTS bo_journal_active_no_update BEFORE UPDATE ON bo_journal_active BEGIN SELECT RAISE(ABORT,'Back Office active-stream identity is immutable'); END;
CREATE TRIGGER IF NOT EXISTS bo_journal_active_guard_insert BEFORE INSERT ON bo_journal_active BEGIN SELECT RAISE(ABORT,'Back Office active streams require an audited transaction') WHERE NOT EXISTS(SELECT 1 FROM bo_journal_context WHERE id=1); END;
CREATE TRIGGER IF NOT EXISTS bo_journal_active_guard_delete BEFORE DELETE ON bo_journal_active BEGIN SELECT RAISE(ABORT,'Back Office active streams require an audited transaction') WHERE NOT EXISTS(SELECT 1 FROM bo_journal_context WHERE id=1); END;
`;
const legacyGuards = `
CREATE TRIGGER IF NOT EXISTS bo_journal_legacy_no_insert BEFORE INSERT ON bo_audit BEGIN SELECT RAISE(ABORT,'Legacy Back Office audit history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS bo_journal_legacy_no_update BEFORE UPDATE ON bo_audit BEGIN SELECT RAISE(ABORT,'Legacy Back Office audit history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS bo_journal_legacy_no_delete BEFORE DELETE ON bo_audit BEGIN SELECT RAISE(ABORT,'Legacy Back Office audit history is immutable'); END;
`;
const auditedTables = [
  { table: "bo_models", kind: "model", target: "'model'" },
  { table: "bo_records", kind: "record", target: "id" },
  { table: "bo_views", kind: "view", target: "id" },
  { table: "bo_outbox", kind: "proposal", target: "id" },
  { table: "bo_replicas", kind: "replica", target: "'replica'" },
  { table: "bo_timesheets", kind: "timesheet", target: "id" },
  { table: "bo_files", kind: "file", target: "id" },
] satisfies { table: string; kind: Pending["kind"]; target: string }[];
type Pending = z.infer<typeof PendingSchema>;
type Json = z.infer<typeof JsonSchema>;
type VerifiedStream = {
  sequence: number;
  hash: string;
  tail: string;
  revoked: boolean;
  states: Map<string, string>;
  expected: Map<string, string>;
};
type Verified = { streams: Map<string, VerifiedStream>; captured: number };
function auditedKind(kind: string) {
  return auditedTables.find((table) => table.kind === kind);
}

function parseJson(value: string | null): Json {
  return value === null ? null : JsonSchema.parse(JSON.parse(value));
}
function seal(payload: Json, key: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const bytes = Buffer.concat([
    cipher.update(canonicalBackOfficeAudit(payload), "utf8"),
    cipher.final(),
  ]);
  return JSON.stringify({
    nonce: nonce.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: bytes.toString("base64"),
  });
}
function unseal(value: string, key: Buffer) {
  const envelope = z
    .object({ nonce: z.string(), tag: z.string(), data: z.string() })
    .strict()
    .parse(JSON.parse(value));
  const cipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.nonce, "base64"),
  );
  cipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  return JsonSchema.parse(
    JSON.parse(
      Buffer.concat([
        cipher.update(Buffer.from(envelope.data, "base64")),
        cipher.final(),
      ]).toString("utf8"),
    ),
  );
}

// `entityId` and `captured` (the entry was appended from a captured row
// change, not a baseline or revocation) are known only with the content key.
type AuthenticatedEntry = { digest: string; proof: BackOfficeAuditProof; revoked: boolean; entityId: string | null; captured: boolean | null };
// Cache only public commitments. A changed proof, ciphertext, scope, row
// identity or encryption key must pass full authentication again.
const authenticatedEntries = new WeakMap<SqliteHandle, Map<string, AuthenticatedEntry>>();
function authenticatedEntriesOf(db: SqliteHandle) {
  let entries = authenticatedEntries.get(db);
  if (!entries) authenticatedEntries.set(db, entries = new Map());
  return entries;
}
function entryDigest(scope: string, keyHash: string | null, row: z.infer<typeof RowSchema>) {
  return backOfficeAuditDigest(JSON.stringify([scope, keyHash, row.stream_id, row.sequence, row.event_id, row.proof, row.sealed]));
}
/** Signature, decryption and identity of one journal entry. */
function authenticateEntry(scope: string, keyHash: string | null, key: Buffer | null, row: z.infer<typeof RowSchema>): AuthenticatedEntry {
  const rawProof = JSON.parse(row.proof);
  const entry = key ? verifyBackOfficeAuditEntry({ proof: rawProof, payload: unseal(row.sealed, key) }) : null;
  const proof = entry?.proof ?? verifyBackOfficeAuditProof(rawProof);
  if (proof.streamId !== row.stream_id || proof.sequence !== row.sequence || proof.eventId !== row.event_id ||
      proof.scopeKey !== backOfficeAuditScopeKey(scope) || (entry && entry.payload.scope !== scope))
    throw new Error("Back Office journal row identity differs from its signed proof.");
  return {
    digest: entryDigest(scope, keyHash, row), proof, revoked: entry?.payload.action === "cache.revoke",
    entityId: entry?.payload.entityId ?? null,
    captured: entry ? Boolean(auditedKind(entry.payload.entityType)) && !entry.payload.action.startsWith("baseline.") : null,
  };
}

export type AuthenticatedJournalEntry = AuthenticatedEntry & { slot: string };

/** Signature, decryption and identity of every journal entry. Throws on the first entry that fails. */
export function authenticateJournalEntries(db: SqliteHandle, keyOf: (streamId: string) => Buffer | null): AuthenticatedJournalEntry[] {
  if (!db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='bo_journal_entries'")) return [];
  const entries: AuthenticatedJournalEntry[] = [];
  for (const stream of db.all("SELECT * FROM bo_journal_streams ORDER BY rowid").map(row => StreamSchema.parse(row))) {
    const key = keyOf(stream.stream_id);
    const keyHash = key ? backOfficeAuditDigest(key.toString("hex")) : null;
    for (const row of db.all("SELECT * FROM bo_journal_entries WHERE stream_id=? ORDER BY sequence", [stream.stream_id]).map(row => RowSchema.parse(row)))
      entries.push({ slot: row.stream_id + ":" + row.sequence, ...authenticateEntry(stream.scope, keyHash, key, row) });
  }
  return entries;
}

const WorkerResultSchema = z.object({ entries: z.array(z.object({
  slot: z.string(), digest: z.string(), proof: BackOfficeAuditProofSchema, revoked: z.boolean(),
  entityId: z.string().nullable(), captured: z.boolean().nullable(),
}).strict()) }).strict();

/**
 * Authenticates the journal's entries (signatures and decryption, most of a
 * full verification's time) in a worker thread, so the server keeps answering.
 * The worker opens the database read-only and reads the stream keys from the
 * audit directory itself; keys and decrypted payloads stay in its memory, and
 * only the result per entry comes back: its digest, signed proof, whether it
 * revokes access, and the entity id and captured flag that the incremental
 * verification needs (the same fields the main thread caches). Nothing is accepted from it on its own: the store
 * still runs the full verification before it can be used, and takes an entry
 * checked here only while its row, scope and key are byte-for-byte unchanged
 * (the same rule as for entries verified earlier in this process). A failed,
 * crashed or late worker adds nothing; the full verification then checks every
 * entry itself, as before.
 */
export async function authenticateBackOfficeJournalInWorker(db: SqliteHandle, database: string, auditDirectory: string, timeoutMs = 60_000) {
  if (!db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='bo_journal_entries'")) return;
  const { Worker } = await import("node:worker_threads");
  const script = new URL(import.meta.url.endsWith(".ts") ? "./journal-worker.ts" : "./journal-worker.js", import.meta.url);
  const result = await new Promise<unknown>(resolve => {
    let worker: InstanceType<typeof Worker>;
    try {
      worker = new Worker(script, { workerData: { database, auditDirectory } });
    } catch (error) {
      console.warn("[back-office] history check worker unavailable; checking on the main thread.", error);
      return resolve(null);
    }
    const timer = setTimeout(() => { void worker.terminate(); resolve(null); }, timeoutMs);
    worker.once("message", message => { clearTimeout(timer); resolve(message); void worker.terminate(); });
    worker.once("error", error => {
      clearTimeout(timer);
      console.warn("[back-office] history check worker failed; checking on the main thread.", error);
      resolve(null);
    });
    worker.once("exit", () => { clearTimeout(timer); resolve(null); });
  });
  const parsed = WorkerResultSchema.safeParse(result);
  if (!parsed.success) return;
  const authenticated = authenticatedEntriesOf(db);
  for (const { slot, ...entry } of parsed.data.entries) authenticated.set(slot, entry);
}

export class BackOfficeJournal {
  private changed = new Set<string>();
  private eraseAfterCommit = new Set<string>();
  private retireAfterFlush = new Set<string>();
  private createdStreams = new Set<string>();
  private failure: Error | null = null;
  private readonly expectedTriggers = new Map<string, string>();
  private prospectiveHeads = new Map<string, BackOfficeAuditHead>();
  private admittedKeys = new Map<string, string | null>();
  private admittedHeads = new Map<string, BackOfficeAuditHead>();
  private readonly authenticated: Map<string, AuthenticatedEntry>;
  private readonly batchKeys = new Map<string, Buffer>();
  private preparedStamp: string | null = null;
  // The last verified point: per stream its head, tail row and expected
  // business state; plus the capture counter. Later checks extend it.
  private verifiedCache: {
    stamp: string;
    structure: string;
    heads: string;
    keys: string;
    verified: Verified;
  } | null = null;
  private established = false;
  private filesEstablished = false;
  private timesheetsEstablished = false;
  constructor(
    private readonly db: SqliteHandle,
    readonly storage: BackOfficeAuditStorage,
  ) {
    this.authenticated = authenticatedEntriesOf(db);
    const statements = [BACK_OFFICE_JOURNAL_TABLES, legacyGuards];
    for (const { table, kind, target } of auditedTables) {
      for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
        const old = operation === "INSERT" ? "NULL" : "OLD.data";
        const next = operation === "DELETE" ? "NULL" : "NEW.data";
        const side = operation === "DELETE" ? "OLD" : "NEW";
        const id = target === "id" ? `${side}.id` : target;
        const when =
          operation === "UPDATE" ? "WHEN OLD.data IS NOT NEW.data" : "";
        const identity = ["scope", ...(target === "id" ? ["id"] : []), ...(table === "bo_records" ? ["object_id"] : [])];
        const guard = operation === "UPDATE"
          ? `SELECT RAISE(ABORT,'Back Office row identity is immutable') WHERE ${identity.map(column => `OLD.${column} IS NOT NEW.${column}`).join(" OR ")}; SELECT RAISE(ABORT,'Back Office changes require an audited transaction') WHERE OLD.data IS NOT NEW.data AND NOT EXISTS(SELECT 1 FROM bo_journal_context WHERE id=1);`
          : "SELECT RAISE(ABORT,'Back Office changes require an audited transaction') WHERE NOT EXISTS(SELECT 1 FROM bo_journal_context WHERE id=1);";
        statements.push(`CREATE TRIGGER IF NOT EXISTS ${table}_journal_guard_${operation} BEFORE ${operation} ON ${table}
          BEGIN ${guard} END;
          CREATE TRIGGER IF NOT EXISTS ${table}_journal_capture_${operation} AFTER ${operation} ON ${table} ${when}
          BEGIN INSERT INTO bo_journal_pending(scope,kind,target,before_data,after_data,actor,action,model_revision)
            SELECT ${side}.scope,'${kind}',${id},${old},${next},actor,action,COALESCE((SELECT json_extract(data,'$.revision') FROM bo_models WHERE scope=${side}.scope),0) FROM bo_journal_context WHERE id=1; END;`);
      }
    }
    for (const statement of statements) {
      for (const match of statement.matchAll(
        /CREATE TRIGGER IF NOT EXISTS (\w+)[\s\S]*?END;/g,
      ))
        this.expectedTriggers.set(match[1], this.normalizeTrigger(match[0]));
    }
    const initialized = Boolean(
      db.get(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='bo_journal_entries'",
      ),
    );
    this.established = initialized;
    this.timesheetsEstablished = Boolean(db.get("SELECT version FROM bo_migrations WHERE version=5"));
    if (initialized && !this.timesheetsEstablished && db.get("SELECT 1 FROM bo_journal_entries WHERE json_extract(proof,'$.entityType')='timesheet' LIMIT 1"))
      throw new Error("Back Office timesheet migration evidence is missing.");
    this.filesEstablished = Boolean(db.get("SELECT version FROM bo_migrations WHERE version=4"));
    if (initialized && !this.filesEstablished && db.get("SELECT sequence FROM bo_journal_entries WHERE json_extract(proof,'$.entityType')='file' LIMIT 1"))
      throw new Error("Back Office attachment migration evidence is missing. Preserve this database before recovery.");
    if (
      initialized &&
      !db.get("SELECT version FROM bo_migrations WHERE version=3")
    )
      throw new Error(
        "Back Office audit migration evidence is missing. Preserve this database before recovery.",
      );
    if (initialized) this.validateGuards();
    db.exec(BACK_OFFICE_JOURNAL_TABLES);
    for (const statement of statements.slice(2)) db.exec(statement);
    if (initialized) db.exec(legacyGuards);
  }
  private normalizeTrigger(sql: string) {
    return sql
      .replace(/IF NOT EXISTS /gi, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/;$/, "");
  }
  private validateGuards() {
    const initialized = this.established;
    if (
      initialized &&
      !this.db.get("SELECT version FROM bo_migrations WHERE version=3")
    )
      throw new Error(
        "Back Office audit migration evidence is missing. Preserve this database before recovery.",
      );
    const rows = this.db.all(
      "SELECT name,sql,tbl_name FROM sqlite_master WHERE type='trigger' AND tbl_name LIKE 'bo_%'",
    );
    const found = new Map(
      rows.map((row) => [
        String(row.name),
        this.normalizeTrigger(String(row.sql)),
      ]),
    );
    const nonceTable = this.db.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='bo_journal_state_nonces'");
    if (initialized && this.normalizeTrigger(String(nonceTable?.sql)) !==
      this.normalizeTrigger("CREATE TABLE bo_journal_state_nonces (stream_id TEXT NOT NULL REFERENCES bo_journal_streams(stream_id), entity_key TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY(stream_id,entity_key))"))
      throw new Error("Back Office audit nonce storage was changed or removed. Preserve this database before recovery.");
    for (const [name, sql] of this.expectedTriggers) {
      if (!initialized && name.startsWith("bo_journal_legacy_")) continue;
      if (!this.timesheetsEstablished && name.startsWith("bo_timesheets_journal_")) continue;
      if (!this.filesEstablished && name.startsWith("bo_files_journal_")) continue;
      if (found.get(name) !== sql)
        throw new Error(
          "Back Office audit security triggers were changed or removed. Further changes are blocked.",
        );
    }
    for (const name of found.keys())
      if (!this.expectedTriggers.has(name))
        throw new Error(
          "Unexpected Back Office audit security trigger. Further changes are blocked.",
        );
  }
  /** Every captured Back Office row change, committed by any connection, advances this counter. */
  private capturedChanges() {
    return Number(this.db.get("SELECT seq FROM sqlite_sequence WHERE name='bo_journal_pending'")?.seq ?? 0);
  }
  /**
   * The journal's own state, not the shared database file's: writes of other
   * stores (tasks, calendar, time capture) leave it unchanged. Guard or table
   * changes advance schema_version; business row changes advance the capture
   * counter; history changes move a stream's tail.
   */
  private structure() {
    return canonicalBackOfficeAudit({
      schema: Number(this.db.get("PRAGMA schema_version")?.schema_version),
      migrations: String(this.db.get("SELECT group_concat(version) AS value FROM (SELECT version FROM bo_migrations ORDER BY version)")?.value ?? ""),
    });
  }
  private stamp() {
    return canonicalBackOfficeAudit({
      structure: this.structure(),
      captured: this.capturedChanges(),
      streams: this.db
        .all("SELECT s.stream_id,s.scope,s.public_key,a.scope AS active,(SELECT max(sequence) FROM bo_journal_entries e WHERE e.stream_id=s.stream_id) AS tail FROM bo_journal_streams s LEFT JOIN bo_journal_active a ON a.stream_id=s.stream_id ORDER BY s.rowid")
        .map((row) => [String(row.stream_id), String(row.scope), String(row.public_key), typeof row.active === "string" ? row.active : null, Number(row.tail ?? 0)]),
    });
  }
  private keyHashes() {
    return new Map(
      this.streams().map((stream) => {
        const key = this.storage.key(stream.stream_id);
        return [
          stream.stream_id,
          key ? backOfficeAuditDigest(key.toString("hex")) : null,
        ];
      }),
    );
  }
  /**
   * Unchanged journal state: nothing to do. New entries since the last
   * verified point: verify only those and the rows they changed. Anything
   * else (guards or tables changed, a row change without its entry, a
   * rewritten tail, `force`): verify the whole history and current state.
   */
  verify(force = false) {
    const stamp = this.stamp();
    const heads = canonicalBackOfficeAudit(
      this.storage.heads().sort((a, b) => a.streamId.localeCompare(b.streamId)),
    );
    const keyHashes = this.keyHashes();
    const keys = canonicalBackOfficeAudit(Object.fromEntries(keyHashes));
    const cached = this.verifiedCache;
    if (
      !force &&
      cached?.stamp === stamp &&
      cached.heads === heads &&
      cached.keys === keys
    )
      return { streams: cached.verified.streams.size, locallyVerified: true };
    this.validateGuards();
    // Changed guards, tables, migrations or content keys: authenticate everything again.
    const structure = this.structure();
    const extendable = !force && cached?.structure === structure && cached.keys === keys;
    const verified = (extendable ? this.verifyStreams(cached.verified) : null) ?? this.verifyStreams(null);
    if (!verified) throw new Error("Back Office history could not be verified.");
    this.admittedKeys = keyHashes;
    this.admittedHeads = new Map(
      this.storage.heads().map((head) => [head.streamId, head]),
    );
    this.verifiedCache = { stamp, structure, heads, keys, verified };
    return { streams: verified.streams.size, locallyVerified: true };
  }

  systemActor(migration = false): BackOfficeAuditActor {
    return {
      id: migration ? "migration" : "legalwork",
      name: migration ? "Existing data baseline" : "LegalWork",
      kind: "system",
      identitySource: migration ? "migration" : "operating-system",
      deviceId: this.storage.identity.deviceId,
      agentId: null,
    };
  }
  actor(actor: BackOfficeActor): BackOfficeAuditActor {
    const identity = this.storage.identity;
    return {
      id: actor.userId === "local" ? identity.userId : actor.userId,
      name: actor.userId === "local" ? identity.userName : null,
      kind: actor.agentId ? "agent" : "user",
      identitySource:
        actor.userId === "local" ? "operating-system" : "account-cache",
      deviceId: identity.deviceId,
      agentId: actor.agentId ?? null,
    };
  }
  begin(action = "system.transaction") {
    if (this.failure) throw this.failure;
    this.verify();
    if (this.db.get("SELECT seq FROM bo_journal_pending LIMIT 1"))
      throw new Error(
        "Back Office has unaudited database changes. Preserve this database and recover its verified history.",
      );
    this.db.run("INSERT INTO bo_journal_context VALUES(1,?,?)", [
      JSON.stringify(this.systemActor()),
      action,
    ]);
  }
  attribute(scope: string, actor: BackOfficeActor, action: string, id: string) {
    this.db.run(
      `UPDATE bo_journal_pending SET actor=?,action=? WHERE scope=?${id === "directory" ? "" : " AND target=?"}`,
      id === "directory"
        ? [JSON.stringify(this.actor(actor)), action, scope]
        : [JSON.stringify(this.actor(actor)), action, scope, id],
    );
  }

  context(actor: BackOfficeActor | undefined, action: string) {
    this.db.run("UPDATE bo_journal_context SET actor=?,action=? WHERE id=1", [
      JSON.stringify(actor ? this.actor(actor) : this.systemActor()),
      action,
    ]);
  }
  currentContext() {
    return z
      .object({ actor: z.string(), action: z.string() })
      .parse(
        this.db.get("SELECT actor,action FROM bo_journal_context WHERE id=1"),
      );
  }
  restoreContext(context: { actor: string; action: string }) {
    this.db.run("UPDATE bo_journal_context SET actor=?,action=? WHERE id=1", [
      context.actor,
      context.action,
    ]);
  }
  private streams() {
    return this.db
      .all("SELECT * FROM bo_journal_streams ORDER BY rowid")
      .map((row) => StreamSchema.parse(row));
  }
  private rowsAfter(id: string, sequence: number) {
    return this.db
      .all(
        "SELECT * FROM bo_journal_entries WHERE stream_id=? AND sequence>? ORDER BY sequence",
        [id, sequence],
      )
      .map((row) => RowSchema.parse(row));
  }
  private rows(id: string) {
    return this.db
      .all(
        "SELECT * FROM bo_journal_entries WHERE stream_id=? ORDER BY sequence",
        [id],
      )
      .map((row) => RowSchema.parse(row));
  }
  private root(
    stream: ReturnType<BackOfficeJournal["streams"]>[number],
  ): BackOfficeAuditHead {
    return {
      streamId: stream.stream_id,
      publicKey: stream.public_key,
      sequence: 0,
      hash: BACK_OFFICE_AUDIT_GENESIS,
    };
  }
  private rowValue(kind: Pending["kind"], row: Record<string, unknown>) {
    const value = parseJson(String(row.data));
    if (kind !== "model" && (!value || typeof value !== "object" || Array.isArray(value) || value.id !== String(row.target) || (kind === "record" && value.objectId !== row.object_id)))
      throw new Error("Back Office indexed row identity differs from its recorded data.");
    return value;
  }
  private current(scope: string): Record<string, Json> {
    const result: Record<string, Json> = {};
    for (const { table, kind, target } of auditedTables) {
      for (const row of this.db.all(
        `SELECT ${target} AS target,data${kind === "record" ? ",object_id" : ""} FROM ${table} WHERE scope=?`,
        [scope],
      ))
        result[`${kind}:${String(row.target)}`] = this.rowValue(kind, row);
    }
    return result;
  }
  /** Compare one entity's current row and state nonce with its signed state. */
  private checkCurrent(stream: z.infer<typeof StreamSchema>, entityKey: string, kind: Pending["kind"], id: string, expected: string | undefined, key: Buffer | null) {
    const audited = auditedKind(kind);
    if (!audited || backOfficeAuditEntityKey(stream.scope, kind, id) !== entityKey)
      throw new Error("Back Office journal row identity differs from its signed proof.");
    const row = this.db.get(
      `SELECT ${audited.target} AS target,data${kind === "record" ? ",object_id" : ""} FROM ${audited.table} WHERE scope=? AND ${audited.target}=?`,
      [stream.scope, id],
    );
    if (!row) {
      if (expected !== undefined || this.db.get("SELECT entity_key FROM bo_journal_state_nonces WHERE stream_id=? AND entity_key=?", [stream.stream_id, entityKey]))
        throw new Error("Back Office database contents differ from their recorded history. Further changes are blocked.");
      return;
    }
    if (expected !== backOfficeAuditStateHash(this.rowValue(kind, row), this.stateNonce(stream.stream_id, entityKey, key)))
      throw new Error("Back Office database contents differ from their recorded history. Further changes are blocked.");
  }
  private stateNonce(streamId: string, entityKey: string, key: Buffer | null) {
    const row = this.db.get("SELECT sealed FROM bo_journal_state_nonces WHERE stream_id=? AND entity_key=?", [streamId, entityKey]);
    if (!row) throw new Error("Back Office database contents differ from their recorded history: state nonce is missing.");
    if (!key) throw new Error("Back Office current state has no readable audit encryption key.");
    return z.string().regex(/^[a-f0-9]{64}$/).parse(unseal(String(row.sealed), key));
  }
  private currentHashes(stream: ReturnType<BackOfficeJournal["streams"]>[number]) {
    const result: Record<string, string> = {};
    const contentKey = this.storage.key(stream.stream_id);
    for (const [key, value] of Object.entries(this.current(stream.scope))) {
      const colon = key.indexOf(":");
      const kind = PendingSchema.shape.kind.parse(key.slice(0, colon));
      const entityKey = backOfficeAuditEntityKey(stream.scope, kind, key.slice(colon + 1));
      result[entityKey] = backOfficeAuditStateHash(value, this.stateNonce(stream.stream_id, entityKey, contentKey));
    }
    const cached = this.db.all("SELECT entity_key FROM bo_journal_state_nonces WHERE stream_id=?", [stream.stream_id]);
    if (cached.length !== Object.keys(result).length || cached.some(row => !(String(row.entity_key) in result)))
      throw new Error("Back Office state nonce storage differs from its current projection.");
    return result;
  }

  private tailDigest(row: z.infer<typeof RowSchema>) {
    return backOfficeAuditDigest(JSON.stringify([row.stream_id, row.sequence, row.event_id, row.proof, row.sealed]));
  }
  private row(streamId: string, sequence: number) {
    const row = this.db.get("SELECT * FROM bo_journal_entries WHERE stream_id=? AND sequence=?", [streamId, sequence]);
    return row ? RowSchema.parse(row) : null;
  }

  /**
   * `from` null: verify every stream from its genesis and compare the whole
   * current state. Otherwise extend each stream from its last verified head
   * and compare only the entities its new entries changed. Returns null when
   * the history cannot be extended that way (the caller then verifies fully).
   */
  private verifyStreams(from: Verified | null): Verified | null {
    const captured = this.capturedChanges();
    let capturedEntries = 0;
    const streams = this.streams();
    for (const head of this.storage.heads()) {
      if (!streams.some((stream) => stream.stream_id === head.streamId))
        throw new Error(
          "Back Office history is missing a previously checkpointed stream.",
        );
    }
    const latest = new Map(
      streams.map((stream) => [stream.scope, stream.stream_id]),
    );
    const result = new Map<string, VerifiedStream>();
    for (const stream of streams) {
      if (stream.public_key !== this.storage.identity.publicKey)
        throw new Error(
          "Back Office audit identity differs from its retained signing key.",
        );
      // A stream unknown to `from` was created since; all its rows are new.
      const prior = from?.streams.get(stream.stream_id) ?? null;
      if (prior) {
        const tail = this.row(stream.stream_id, prior.sequence);
        if (!tail || this.tailDigest(tail) !== prior.tail) return null;
      }
      const rows = prior ? this.rowsAfter(stream.stream_id, prior.sequence) : this.rows(stream.stream_id);
      if (!prior && !rows.length)
        throw new Error("Back Office journal stream has no signed baseline. Preserve this database before recovery.");
      const checkpoint = this.storage.head(stream.stream_id);
      if (
        !checkpoint &&
        this.storage.persistent &&
        !this.changed.has(stream.stream_id)
      )
        throw new Error(
          "Back Office audit checkpoint is missing. History cannot be reset automatically.",
        );
      const key = this.storage.key(stream.stream_id);
      const keyHash = key ? backOfficeAuditDigest(key.toString("hex")) : null;
      let revoked = prior?.revoked ?? false;
      const touched = new Map<string, { kind: Pending["kind"]; id: string | null }>();
      const proofs: BackOfficeAuditProof[] = [];
      for (const row of rows) {
        const slot = row.stream_id + ":" + row.sequence;
        const digest = entryDigest(stream.scope, keyHash, row);
        let memo = this.authenticated.get(slot);
        if (memo?.digest !== digest) {
          memo = authenticateEntry(stream.scope, keyHash, key, row);
          this.authenticated.set(slot, memo);
        }
        revoked = memo.revoked;
        const kind = auditedKind(memo.proof.entityType)?.kind;
        if (kind) touched.set(memo.proof.entityKey, { kind, id: memo.entityId });
        // Without the content key an entry's origin is unknown: verify fully.
        if (from && memo.captured === null) return null;
        if (memo.captured) capturedEntries++;
        proofs.push(memo.proof);
      }
      const head = this.extend(stream, prior, proofs, checkpoint);
      const active = this.db.get("SELECT scope FROM bo_journal_active WHERE stream_id=?", [stream.stream_id]);
      if (active && (active.scope !== stream.scope || latest.get(stream.scope) !== stream.stream_id))
        throw new Error("Back Office active-stream identity differs from its recorded scope.");
      if (latest.get(stream.scope) !== stream.stream_id && this.db.get("SELECT entity_key FROM bo_journal_state_nonces WHERE stream_id=? LIMIT 1", [stream.stream_id]))
        throw new Error("Back Office retains nonce state for a superseded stream.");
      if (active && !key)
        throw new Error(
          "Back Office history encryption key is missing. Further changes are blocked.",
        );
      if (key) {
        if (!active) {
          if (!revoked)
            throw new Error(
              "Back Office history was disconnected without a recorded access revocation.",
            );
          this.eraseAfterCommit.add(stream.stream_id);
        }
      }
      if (latest.get(stream.scope) === stream.stream_id) {
        if (!prior) {
          if (canonicalBackOfficeAudit(Object.fromEntries(head.expected)) !== canonicalBackOfficeAudit(this.currentHashes(stream)))
            throw new Error(
              "Back Office database contents differ from their recorded history. Further changes are blocked.",
            );
        } else
          for (const [entityKey, { kind, id }] of touched) {
            if (id === null) return null;
            this.checkCurrent(stream, entityKey, kind, id, head.expected.get(entityKey), key);
          }
      }
      if (checkpoint && head.sequence > checkpoint.sequence) {
        this.changed.add(stream.stream_id);
        this.prospectiveHeads.set(stream.stream_id, {
          streamId: stream.stream_id,
          publicKey: checkpoint.publicKey,
          sequence: head.sequence,
          hash: head.hash,
        });
      }
      const last = rows.at(-1);
      result.set(stream.stream_id, { ...head, revoked, tail: last ? this.tailDigest(last) : prior?.tail ?? "" });
    }
    // Each captured row change becomes exactly one entry. A change without
    // its entry (a bypassed guard) cannot be located incrementally.
    if (from && captured - from.captured !== capturedEntries) return null;
    return { streams: result, captured };
  }

  /**
   * Extend a verified chain head with the following proofs: consecutive
   * sequence, same stream and key, linked hashes, consistent state
   * transitions, and the retained checkpoint lies on the chain.
   */
  private extend(
    stream: z.infer<typeof StreamSchema>,
    prior: VerifiedStream | null,
    proofs: BackOfficeAuditProof[],
    checkpoint: BackOfficeAuditHead | null,
  ) {
    const trusted = checkpoint ?? this.root(stream);
    let sequence = prior?.sequence ?? 0, previousHash = prior?.hash ?? BACK_OFFICE_AUDIT_GENESIS;
    const states = new Map(prior?.states);
    const expected = new Map(prior?.expected);
    const empty = backOfficeAuditStateHash(null, null);
    let anchored: boolean;
    if (trusted.sequence > sequence) anchored = false;
    else if (trusted.sequence === sequence) anchored = trusted.hash === previousHash;
    else if (trusted.sequence === 0) anchored = trusted.hash === BACK_OFFICE_AUDIT_GENESIS;
    else {
      const row = this.row(stream.stream_id, trusted.sequence);
      anchored = Boolean(row) && BackOfficeAuditProofSchema.parse(JSON.parse(String(row?.proof))).hash === trusted.hash;
    }
    for (const proof of proofs) {
      if (
        proof.sequence !== ++sequence ||
        proof.streamId !== trusted.streamId ||
        proof.publicKey !== trusted.publicKey ||
        proof.previousHash !== previousHash
      )
        throw new Error(
          "Back Office audit history has a missing, reordered or foreign entry.",
        );
      if (proof.sequence === trusted.sequence)
        anchored = proof.hash === trusted.hash;
      if (proof.beforeHash !== (states.get(proof.entityKey) ?? empty))
        throw new Error("Back Office history contains an inconsistent state transition.");
      if (proof.afterHash === empty) states.delete(proof.entityKey);
      else states.set(proof.entityKey, proof.afterHash);
      if (auditedKind(proof.entityType)) {
        if (proof.afterHash === empty) expected.delete(proof.entityKey);
        else expected.set(proof.entityKey, proof.afterHash);
      }
      previousHash = proof.hash;
    }
    if (!anchored)
      throw new Error(
        "Back Office audit history was truncated or replaced after its checkpoint.",
      );
    return { sequence, hash: previousHash, states, expected };
  }

  entries(streamId: string): BackOfficeAuditEntry[] {
    const key = this.storage.key(streamId);
    if (!key) return [];
    const stream = StreamSchema.parse(this.db.get("SELECT * FROM bo_journal_streams WHERE stream_id=?", [streamId]));
    return this.rows(streamId).map((row) => {
      const entry = verifyBackOfficeAuditEntry({
        payload: unseal(row.sealed, key),
        proof: JSON.parse(row.proof),
      });
      if (entry.payload.scope !== stream.scope || entry.proof.sequence !== row.sequence || entry.proof.eventId !== row.event_id || entry.proof.streamId !== row.stream_id)
        throw new Error("Back Office journal row identity differs from its signed proof.");
      return entry;
    });
  }

  /** Call inside the store's coordinated read transaction after verification. */
  evidence(scope: string) {
    const streams = this.streams().filter((stream) => stream.scope === scope);
    const entries = streams.flatMap((stream) => this.entries(stream.stream_id));
    const proofs = streams.flatMap((stream) =>
      this.rows(stream.stream_id).map((row) =>
        BackOfficeAuditProofSchema.parse(JSON.parse(row.proof)),
      ),
    );
    const heads = streams.map((stream) => {
      const last = proofs
        .filter((proof) => proof.streamId === stream.stream_id)
        .at(-1);
      return last
        ? {
            streamId: stream.stream_id,
            sequence: last.sequence,
            hash: last.hash,
            publicKey: stream.public_key,
          }
        : this.root(stream);
    });
    return { entries, proofs, heads };
  }
  history(scope: string, id: string) {
    const entries = this.streams()
      .filter((stream) => stream.scope === scope)
      .flatMap((stream) => this.entries(stream.stream_id));
    const current = entries
      .filter((entry) => entry.payload.entityId === id)
      .reverse()
      .map(({ payload, proof }) => ({
        actor: payload.actor.id,
        actorDetails: payload.actor,
        action: payload.action,
        created_at: payload.recordedAt,
        sequence: proof.sequence,
        streamId: proof.streamId,
        hash: proof.hash,
        modelRevision: payload.modelRevision,
      }));
    const legacy = entries
      .filter((entry) => entry.payload.action === "directory.baseline")
      .flatMap((entry) => {
        const baseline = z
          .object({
            legacy: z.array(
              z
                .object({
                  record_id: z.string(),
                  actor: z.string(),
                  action: z.string(),
                  created_at: z.string(),
                })
                .passthrough(),
            ),
          })
          .passthrough()
          .parse(entry.payload.after);
        return baseline.legacy
          .filter((row) => row.record_id === id)
          .map((row) => ({
            actor: row.actor,
            action: row.action,
            created_at: row.created_at,
            legacy: true,
            capturedAt: entry.payload.recordedAt,
          }));
      });
    return [...current, ...legacy];
  }

  private append(
    stream: ReturnType<BackOfficeJournal["streams"]>[number],
    input: Omit<
      BackOfficeAuditPayload,
      "version" | "streamId" | "sequence" | "eventId" | "recordedAt" | "payloadNonce" | "beforeNonce" | "afterNonce"
    >,
  ) {
    const last = this.db.get(
      "SELECT sequence,proof FROM bo_journal_entries WHERE stream_id=? ORDER BY sequence DESC LIMIT 1",
      [stream.stream_id],
    );
    const previous = last
      ? BackOfficeAuditProofSchema.parse(JSON.parse(String(last.proof)))
      : null;
    const key = this.batchKeys.get(stream.stream_id) ?? this.storage.key(stream.stream_id);
    if (
      !key ||
      this.admittedKeys.get(stream.stream_id) !==
        backOfficeAuditDigest(key.toString("hex"))
    )
      throw new Error(
        "Back Office history encryption key changed outside its audited lifecycle.",
      );
    this.batchKeys.set(stream.stream_id, key);
    const entityKey = backOfficeAuditEntityKey(input.scope, input.entityType, input.entityId);
    const projected = auditedTables.some(table => table.kind === input.entityType);
    const beforeNonce = input.before === null ? null : this.stateNonce(stream.stream_id, entityKey, key);
    const afterNonce = input.after === null ? null : newBackOfficeAuditNonce();
    const priorState = this.db.get("SELECT proof FROM bo_journal_entries WHERE stream_id=? AND json_extract(proof,'$.entityKey')=? ORDER BY sequence DESC LIMIT 1", [stream.stream_id, entityKey]);
    const beforeHash = backOfficeAuditStateHash(input.before, beforeNonce);
    if (beforeHash !== (priorState ? BackOfficeAuditProofSchema.parse(JSON.parse(String(priorState.proof))).afterHash : backOfficeAuditStateHash(null, null)))
      throw new Error("Back Office history contains an inconsistent state transition.");
    const entry = signBackOfficeAudit(
      {
        ...input,
        version: BACK_OFFICE_AUDIT_VERSION,
        payloadNonce: newBackOfficeAuditNonce(),
        beforeNonce,
        afterNonce,
        streamId: stream.stream_id,
        sequence: (previous?.sequence ?? 0) + 1,
        eventId: randomUUID(),
        recordedAt: new Date().toISOString(),
      },
      previous?.hash ?? BACK_OFFICE_AUDIT_GENESIS,
      this.storage.identity,
    );
    const row = { stream_id: stream.stream_id, sequence: entry.proof.sequence, event_id: entry.payload.eventId,
      proof: JSON.stringify(entry.proof), sealed: seal(entry.payload, key) };
    this.db.run("INSERT INTO bo_journal_entries VALUES(?,?,?,?,?)", [row.stream_id, row.sequence, row.event_id, row.proof, row.sealed]);
    this.authenticated.set(row.stream_id + ":" + row.sequence, {
      digest: entryDigest(stream.scope, this.admittedKeys.get(stream.stream_id)!, row),
      proof: entry.proof, revoked: entry.payload.action === "cache.revoke",
      entityId: entry.payload.entityId, captured: projected && !entry.payload.action.startsWith("baseline."),
    });
    if (projected) {
      if (afterNonce === null) this.db.run("DELETE FROM bo_journal_state_nonces WHERE stream_id=? AND entity_key=?", [stream.stream_id, entityKey]);
      else this.db.run("INSERT INTO bo_journal_state_nonces VALUES(?,?,?) ON CONFLICT(stream_id,entity_key) DO UPDATE SET sealed=excluded.sealed", [stream.stream_id, entityKey, seal(afterNonce, key)]);
    }
    this.changed.add(stream.stream_id);
    this.prospectiveHeads.set(stream.stream_id, {
      streamId: stream.stream_id,
      publicKey: entry.proof.publicKey,
      sequence: entry.proof.sequence,
      hash: entry.proof.hash,
    });
    return entry;
  }

  private *pendingRows(scope?: string): Generator<Pending> {
    let cursor: number | undefined;
    for (;;) {
      const rows = scope
        ? this.db.all("SELECT * FROM bo_journal_pending WHERE scope=? AND (? IS NULL OR seq<?) ORDER BY seq DESC LIMIT 256", [scope,cursor ?? null,cursor ?? null])
        : this.db.all("SELECT * FROM bo_journal_pending WHERE seq>? ORDER BY seq LIMIT 256", [cursor ?? 0]);
      for (const row of rows) yield PendingSchema.parse(row);
      if (rows.length < 256) return;
      cursor = Number(rows[rows.length - 1].seq);
    }
  }
  private stream(scope: string, newestFirst: Iterable<Pending>) {
    const active = this.db.get(
      "SELECT s.* FROM bo_journal_streams s JOIN bo_journal_active a ON a.stream_id=s.stream_id WHERE a.scope=?",
      [scope],
    );
    if (active) return StreamSchema.parse(active);
    const stream = {
      stream_id: randomUUID(),
      scope,
      public_key: this.storage.identity.publicKey,
      created_at: new Date().toISOString(),
    };
    this.createdStreams.add(stream.stream_id);
    const key = this.storage.createKey(stream.stream_id);
    // A durable genesis checkpoint makes a committed first batch recoverable
    // if the process dies before persisting its first nonempty checkpoint.
    const genesis = this.root(stream);
    this.storage.checkpoint(genesis);
    this.admittedHeads.set(stream.stream_id, genesis);
    this.admittedKeys.set(
      stream.stream_id,
      backOfficeAuditDigest(key.toString("hex")),
    );
    this.db.run("INSERT INTO bo_journal_streams VALUES(?,?,?,?)", [
      stream.stream_id,
      scope,
      stream.public_key,
      stream.created_at,
    ]);
    this.db.run("INSERT INTO bo_journal_active VALUES(?,?)", [
      scope,
      stream.stream_id,
    ]);
    this.db.run("DELETE FROM bo_journal_state_nonces WHERE stream_id IN (SELECT stream_id FROM bo_journal_streams WHERE scope=? AND stream_id<>?)", [scope, stream.stream_id]);
    const state = this.current(scope);
    for (const change of newestFirst) {
      if (change.scope !== scope) continue;
      const id = `${change.kind}:${change.target}`;
      if (change.before_data === null) delete state[id];
      else state[id] = parseJson(change.before_data);
    }
    const legacy = this.db
      .all("SELECT * FROM bo_audit WHERE scope=? ORDER BY seq", [scope])
      .map((row) => JsonSchema.parse(JSON.parse(JSON.stringify(row))));
    this.append(stream, {
      scope,
      actor: this.systemActor(true),
      action: "directory.baseline",
      entityType: "directory",
      entityId: "baseline",
      modelRevision: 0,
      before: null,
      after: { legacy, guaranteeStartsAt: stream.created_at },
    });
    for (const [id, value] of Object.entries(state)) {
      const colon = id.indexOf(":");
      const kind = PendingSchema.shape.kind.parse(id.slice(0, colon));
      this.append(stream, {
        scope,
        actor: this.systemActor(true),
        action: `baseline.${kind}`,
        entityType: kind,
        entityId: id.slice(colon + 1),
        modelRevision: 0,
        before: null,
        after: value,
      });
    }
    return stream;
  }

  initialize() {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.begin("audit.initialize");
      for (const row of this.db.all(
        "SELECT scope FROM bo_models UNION SELECT scope FROM bo_records UNION SELECT scope FROM bo_views UNION SELECT scope FROM bo_outbox UNION SELECT scope FROM bo_audit UNION SELECT scope FROM bo_replicas UNION SELECT scope FROM bo_files UNION SELECT scope FROM bo_timesheets",
      )) {
        const scope = String(row.scope);
        if (
          !this.db.get(
            "SELECT stream_id FROM bo_journal_streams WHERE scope=?",
            [scope],
          )
        )
          this.stream(scope, []);
      }
      if (
        !this.db.get(
          "SELECT name FROM sqlite_master WHERE type='trigger' AND name='bo_journal_legacy_no_delete'",
        )
      ) {
        this.db.run("DELETE FROM bo_audit");
        this.db.exec(legacyGuards);
      }
      this.db.run(
        "INSERT OR IGNORE INTO bo_migrations VALUES(3,datetime('now'))",
      );
      this.established = true;
      this.db.run("INSERT OR IGNORE INTO bo_migrations VALUES(4,datetime('now'))");
      this.filesEstablished = true;
      this.db.run("INSERT OR IGNORE INTO bo_migrations VALUES(5,datetime('now'))");
      this.timesheetsEstablished = true;
      this.db.run("DELETE FROM bo_journal_context");
      this.preparedStamp = this.stamp();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      this.rollback();
      throw error;
    }
    this.checkpoint();
  }

  flush() {
    this.validateGuards();
    const streams = new Map<string, z.infer<typeof StreamSchema>>();
    for (const change of this.pendingRows()) {
      let stream = streams.get(change.scope);
      if (!stream) {
        stream = this.stream(change.scope, this.pendingRows(change.scope));
        streams.set(change.scope, stream);
      }
      const revision = change.model_revision;
      this.append(stream, {
        scope: change.scope,
        actor: BackOfficeAuditActorSchema.parse(JSON.parse(change.actor)),
        action:
          change.action === "system.transaction"
            ? `${change.kind}.${change.before_data === null ? "create" : change.after_data === null ? "remove" : "update"}`
            : change.action,
        entityType: change.kind,
        entityId: change.target,
        modelRevision: revision,
        before: parseJson(change.before_data),
        after: parseJson(change.after_data),
      });
    }
    for (const scope of this.retireAfterFlush) this.retireNow(scope);
    this.retireAfterFlush.clear();
    this.db.run("DELETE FROM bo_journal_pending");
    this.db.run("DELETE FROM bo_journal_context");
    if (this.db.get("SELECT seq FROM bo_journal_pending LIMIT 1"))
      throw new Error(
        "Back Office has changes outside its completed audit batch.",
      );
    this.preparedStamp = this.stamp();
  }

  retire(scope: string) {
    this.retireAfterFlush.add(scope);
  }
  private retireNow(scope: string) {
    const active = this.db.get(
      "SELECT s.* FROM bo_journal_streams s JOIN bo_journal_active a ON a.stream_id=s.stream_id WHERE a.scope=?",
      [scope],
    );
    if (!active) return;
    const stream = StreamSchema.parse(active);
    this.append(stream, {
      scope,
      actor: this.systemActor(),
      action: "cache.revoke",
      entityType: "directory",
      entityId: "cache",
      modelRevision: 0,
      before: null,
      after: { contentAccessRemoved: true },
    });
    this.db.run("DELETE FROM bo_journal_active WHERE scope=?", [scope]);
    this.eraseAfterCommit.add(stream.stream_id);
    this.db.run("DELETE FROM bo_journal_state_nonces WHERE stream_id=?", [stream.stream_id]);
    // Re-baseline any retained own drafts under a new key and new nonces. Old
    // cache ciphertext, including freed SQLite pages, becomes unreadable.
    if (Object.keys(this.current(scope)).length) this.stream(scope, []);
  }
  checkpoint() {
    this.batchKeys.clear();
    try {
      const expectedHeads = new Map(this.admittedHeads);
      for (const [id, head] of this.prospectiveHeads)
        expectedHeads.set(id, head);
      for (const head of this.prospectiveHeads.values())
        this.storage.checkpoint(head);
      const heads = this.storage
        .heads()
        .sort((a, b) => a.streamId.localeCompare(b.streamId));
      if (
        canonicalBackOfficeAudit(heads) !==
        canonicalBackOfficeAudit(
          [...expectedHeads.values()].sort((a, b) =>
            a.streamId.localeCompare(b.streamId),
          ),
        )
      )
        throw new Error(
          "Back Office audit checkpoints changed during persistence.",
        );
      for (const id of this.eraseAfterCommit) {
        this.storage.eraseKey(id);
        this.admittedKeys.set(id, null);
      }
      const keys = this.keyHashes();
      if (
        canonicalBackOfficeAudit(Object.fromEntries(keys)) !==
        canonicalBackOfficeAudit(Object.fromEntries(this.admittedKeys))
      )
        throw new Error(
          "Back Office history encryption keys changed during checkpoint persistence.",
        );
      // Admit this batch: its entries extend the verified point (they are
      // memoized, so only the changed rows are read again). A journal changed
      // since the batch was prepared is verified in full.
      this.db.exec("BEGIN");
      try {
        this.verify(this.preparedStamp !== this.stamp());
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      this.admittedHeads = expectedHeads;
      this.changed.clear();
      this.prospectiveHeads.clear();
      this.createdStreams.clear();
      this.eraseAfterCommit.clear();
      this.preparedStamp = null;
      this.failure = null;
    } catch (error) {
      this.verifiedCache = null;
      this.failure =
        error instanceof Error
          ? error
          : new Error("The Back Office audit checkpoint could not be secured.");
      throw this.failure;
    }
  }

  rollback() {
    this.batchKeys.clear();
    for (const id of this.createdStreams) {
      this.storage.discardUncommittedStream(id);
      this.admittedHeads.delete(id);
      this.admittedKeys.delete(id);
    }
    this.createdStreams.clear();
    // The rollback restored the journal state; the cache stays keyed on it.
    this.preparedStamp = null;
    this.prospectiveHeads.clear();
    this.changed.clear();
    this.eraseAfterCommit.clear();
    this.retireAfterFlush.clear();
  }
  savepoint() {
    return new Set(this.retireAfterFlush);
  }
  rollbackTo(retirements: Set<string>) {
    this.retireAfterFlush = retirements;
  }
}
