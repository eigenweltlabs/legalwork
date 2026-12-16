import type { SyncInbox } from "./sync-inbox.js";
import { settleSyncWork } from "../sync-work.js";
import type { DirectoryPosition } from "./paged-sync.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { dirname, join } from "node:path";
import { prepareTimeRecordClient, validateGenericTime } from "./timesheet-data.js";
import { isTimeMemberSource, keptBillingRecord, memberSource, ownTimeEntry, timeMemberContactId, timeMemberUserId } from "./time-member-identity.js";
import { ONLINE_BILLING_OBJECTS } from "./billing-online.js";
import { authenticateBackOfficeJournalInSlices, BackOfficeJournal } from "./journal.js";
import { ensureRecordIndex, RECORD_INDEX_TABLES, refreshRecordIndex } from "./record-index.js";
import { readableRecordsOf } from "./record-query.js";
import { backOfficeAuthorKey, backOfficePrincipalKey } from "./principal.js";
import { matterProjectId } from "./matter-projects.js";
import { externalRecordId } from "./external-ids.js";
import { fieldMergeBase, mergeFieldByField, storedFieldBase, type BackOfficeTextConflict } from "./field-merge.js";
import {
  openBackOfficeAuditStorage,
  memoryBackOfficeAuditStorage,
  type BackOfficeAuditStorage,
} from "./audit-storage.js";
import { z } from "zod";
import { ApiError } from "../errors.js";
import { OrgPolicySnapshotSchema, parseOrgPolicyEntries } from "../org-policy-schema.js";
import { openSqlite, runtimeDbPath, type SqliteHandle } from "../runtime-db.js";
import { ensureDir } from "../utils.js";
import type { ServerConfig } from "../types.js";
import {
  BACK_OFFICE_ERASED,
  BackOfficeChangeSchema,
  BackOfficeContainerPageSchema,
  BackOfficeRecordVersionSchema,
  backOfficeErasedRecord,
  backOfficeHistoryMode,
  backOfficePrivateRecord,
  BackOfficeModelSchema,
  BackOfficeRecordSchema,
  BackOfficeStoredRecordSchema,
  BackOfficeValueSchema,
  BackOfficeFilesSchema,
  isOrderedListField,
  hasOrderedListFields,
  BackOfficeFileSchema,
  BackOfficeViewSchema,
  assertModelChange,
  defaultBackOfficeModel,
  defaultBackOfficeValues,
  isInternalBackOfficeObject,
  readableBackOfficeRecord,
  readableBackOfficeView,
  canonicalBackOfficeAudit,
  folderEntity, folderParentRelation, folderWriteError,
  validateBackOfficeValues,
  validateBackOfficeView,
  visibleBackOfficeRecord,
  accessRulesChanged,
  backOfficeMatterProject,
  backOfficeMatterProjectUpdate,
  createProjectsChanged,
  backOfficeNewSharing,
  backOfficeRecordRole,
  backOfficeMayLink,
  backOfficeRelationIds,
  backOfficeMayShare,
  backOfficeRoleAllows,
  backOfficeSharing,
  BackOfficeSharingSchema,
  sameBackOfficeSharing,
  withBackOfficeSharing,
  withKnownAccessRules,
  backOfficeExternalRefusal,
  externalChanged,
  externalIndexValues,
  externalSource,
  ExternalDetailsSchema,
  type ExternalItem,
  BACK_OFFICE_EXTERNAL_CHANGE,
  upgradeBackOfficeModel,
  ownTypesUnderBuiltInIds,
  renameBackOfficeObjects,
  upgradeBackOfficeRecord,
  upgradeBackOfficeView,
  type BackOfficeAccessLookup,
  type BackOfficeAccessRole,
  type BackOfficeActor,
  type BackOfficeSharing,
  type BackOfficeChange,
  type BackOfficeModel,
  type BackOfficeRecord,
  type BackOfficeSnapshot,
  type BackOfficeValue,
  type BackOfficeView,
  type BackOfficeFile,
} from "./schema.js";

// Expression indexes over the JSON: one row that is not JSON would make them, and every open, fail.
const timesheetIndexes = Object.entries({
  bo_timesheets_kind_date: "(scope,json_extract(data,'$.kind'),json_extract(data,'$.value.date'))",
  bo_timesheets_invoice_number: "(scope,json_extract(data,'$.value.number')) WHERE json_extract(data,'$.kind')='invoice'",
  bo_timesheets_suggestion: "(scope,json_extract(data,'$.value.authorId'),json_extract(data,'$.value.proposalDigest'))",
  bo_timesheets_delegated: "(scope,json_extract(data,'$.value.authorId')) WHERE json_extract(data,'$.kind')='entry' AND json_extract(data,'$.value.authorId')<>json_extract(data,'$.value.workerId')",
  bo_timesheets_group: "(scope,json_extract(data,'$.value.groupId'))",
  bo_timesheets_digest: "(scope,json_extract(data,'$.value.proposalDigest'))",
}).map(([name, columns]) => ({ name, sql: `CREATE INDEX ${name} ON bo_timesheets${columns}` }));
const table = `
CREATE TABLE IF NOT EXISTS bo_first_sync (id TEXT PRIMARY KEY, principal TEXT NOT NULL, staged INTEGER, baseline TEXT, operation TEXT, confirmed INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS bo_first_sync_operation ON bo_first_sync(operation) WHERE operation IS NOT NULL;
CREATE INDEX IF NOT EXISTS bo_first_sync_pending ON bo_first_sync(principal,staged);
CREATE TABLE IF NOT EXISTS bo_first_sync_projects (principal TEXT NOT NULL, workspace TEXT NOT NULL, generation INTEGER NOT NULL, PRIMARY KEY(principal,workspace));
CREATE TABLE IF NOT EXISTS bo_first_sync_project_links (
  principal TEXT NOT NULL, scope TEXT NOT NULL, record_id TEXT NOT NULL, project_id TEXT NOT NULL, field_id TEXT NOT NULL,
  project_created_at TEXT NOT NULL, confirmed_follow INTEGER NOT NULL, PRIMARY KEY(principal,record_id,project_id));
CREATE TABLE IF NOT EXISTS bo_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bo_models (scope TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bo_records (scope TEXT NOT NULL, id TEXT NOT NULL, object_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,id));
CREATE INDEX IF NOT EXISTS bo_records_object ON bo_records(scope,object_id);
CREATE TABLE IF NOT EXISTS native_directory_links (
  account TEXT NOT NULL, kind TEXT NOT NULL, sourceId TEXT NOT NULL, projectKey TEXT NOT NULL, recordId TEXT NOT NULL,
  present INTEGER NOT NULL, stamp TEXT, generation TEXT, PRIMARY KEY(account,kind,sourceId,projectKey,recordId));
CREATE TABLE IF NOT EXISTS bo_invoice_files (scope TEXT NOT NULL, id TEXT NOT NULL, revision TEXT NOT NULL, docx TEXT NOT NULL, pdf TEXT NOT NULL, PRIMARY KEY(scope,id));
CREATE TABLE IF NOT EXISTS bo_timesheets (scope TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,id));
INSERT OR IGNORE INTO bo_migrations VALUES(7,datetime('now'));
CREATE TABLE IF NOT EXISTS bo_external_records (scope TEXT NOT NULL, source_key TEXT NOT NULL, object_id TEXT NOT NULL, external_id TEXT NOT NULL, record_id TEXT NOT NULL, seen_pass INTEGER, PRIMARY KEY(scope,source_key,object_id,external_id));
CREATE TABLE IF NOT EXISTS bo_external_passes (scope TEXT NOT NULL, source_key TEXT NOT NULL, object_id TEXT NOT NULL, pass_id TEXT, full INTEGER NOT NULL DEFAULT 0, started_at TEXT, lease_until TEXT, cursor TEXT,
  last_completed_start TEXT, last_full_at TEXT, problem TEXT, problem_at TEXT, held_removals INTEGER, number INTEGER NOT NULL DEFAULT 0, held_pass INTEGER, ended_at TEXT,
  PRIMARY KEY(scope,source_key,object_id));
CREATE TABLE IF NOT EXISTS bo_external_details (scope TEXT NOT NULL, record_id TEXT NOT NULL, fetched_at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,record_id));
INSERT OR IGNORE INTO bo_migrations VALUES(8,datetime('now'));
CREATE TABLE IF NOT EXISTS bo_views (scope TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,id));
CREATE TABLE IF NOT EXISTS bo_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, id TEXT NOT NULL UNIQUE, data TEXT NOT NULL, error TEXT);
CREATE TABLE IF NOT EXISTS bo_replicas (scope TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bo_files (scope TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,id));
CREATE TABLE IF NOT EXISTS bo_audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, record_id TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bo_sync (scope TEXT PRIMARY KEY, cursor INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 0, last_error TEXT);
CREATE TABLE IF NOT EXISTS bo_rebase (scope TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bo_project_records (scope TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,id));
CREATE TABLE IF NOT EXISTS bo_text_conflicts (scope TEXT NOT NULL, record_id TEXT NOT NULL, field_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,record_id,field_id));
CREATE TABLE IF NOT EXISTS bo_object_moves (scope TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL, moved_at TEXT NOT NULL, plural TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0, followed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope,from_id,moved_at));
INSERT OR IGNORE INTO bo_migrations VALUES(1,datetime('now'));
${RECORD_INDEX_TABLES}`;
/**
 * Another copy of the firm's data answers (a new database, or one restored to before what this
 * computer holds). Until it has it all again, nothing it lacks is deleted here: the firm model
 * goes back first (by a model admin), then the records, each queued once (id → operation).
 */
const RebaseSchema = z.object({
  model: BackOfficeModelSchema.optional(),
  modelOp: z.string().optional(),
  held: z.record(z.string(), z.string().nullable()),
  /** How often a refused put-back went again (once what it links to was there). */
  tries: z.record(z.string(), z.number().int()).default({}),
  /** Links a record went without (records linking to each other): they follow once it is there. */
  links: z.record(z.string(), z.array(z.string())).default({}),
});
const PUT_BACK_TRIES = 3;
type Rebase = z.infer<typeof RebaseSchema>;
const BILLING_OBJECTS = ["feeAgreements", "billingItems", "invoices"];
/** The types an owner erases here. A note's or Tabular Review's file stays on disk until their project sync follows an erase. */
const ERASABLE = ["tasks", "calendarEntries", "notes", "reviews"];
/** Whether a record is a tombstone (backOfficeErasedRecord): archived, with nothing but what its type keeps. */
const erasedRecord = (record: BackOfficeRecord) => Boolean(record.archivedAt && isDeepStrictEqual(backOfficeErasedRecord(record, record.archivedAt).values, record.values));
/** A project's content: their stores move them between directories. */
export const PROJECT_CONTENT_TYPES = ["tasks", "calendarEntries", "notes", "reviews", "reviewRuns", "folderConnections"];
/** Who writes these records is the record's to decide (a project's sharing; a project's content: any member), not the directory edit role. */
const MEMBER_WRITTEN = ["projects", "folders", "folderLinks", ...PROJECT_CONTENT_TYPES];
/**
 * Records from another system: a pass every 15 minutes, a full one daily, "Update now" a minute after the last pass ended,
 * a lease of 5 minutes, 5 minutes for clock skew, removals held above max(20, 10 %).
 */
const EXTERNAL_NOW_MS = 60_000, EXTERNAL_PASS_MS = 15 * 60_000, EXTERNAL_FULL_MS = 24 * 60 * 60_000, EXTERNAL_LEASE_MS = 5 * 60_000, EXTERNAL_SKEW_MS = 5 * 60_000;
const EXTERNAL_REMOVAL_FLOOR = 20, EXTERNAL_REMOVAL_SHARE = 0.1;
const ExternalPassRowSchema = z.object({
  pass_id: z.string().nullable(), full: z.number(), started_at: z.string().nullable(), lease_until: z.string().nullable(), last_completed_start: z.string().nullable(),
  last_full_at: z.string().nullable(), problem: z.string().nullable(), problem_at: z.string().nullable(), held_removals: z.number().nullable(),
  number: z.number(), held_pass: z.number().nullable(), ended_at: z.string().nullable(),
});
const ExternalCacheSchema = ExternalDetailsSchema.pick({ details: true, url: true });
export const BACK_OFFICE_REBASE_NOTICE = "Your firm's server holds another copy of the directory. What it lacks is kept on this computer and put back.";
/** Whether a model has every object and field of another, so its records fit. */
function modelCovers(model: BackOfficeModel, other: BackOfficeModel): boolean {
  return other.objects.every(object => {
    const there = model.objects.find(candidate => candidate.id === object.id);
    return there !== undefined && object.fields.every(field => there.fields.some(candidate => candidate.id === field.id));
  });
}

const inputRecord = z.object({
  id: z.string().uuid().optional(),
  create: z.boolean().optional(),
  expectedValues: z.record(z.string(), BackOfficeValueSchema).optional(),
  objectId: z.string(),
  revision: z.number().int().nonnegative(),
  values: z.record(z.string(), BackOfficeValueSchema),
  sourceId: z.string().max(16000).nullable().optional(),
  archived: z.boolean().optional(),
  access: z.enum(["org", "members"]).optional(),
  members: z.array(z.string()).max(500).optional(),
  /** The record's sharing (docs/back-office.md, "Access"); `access` and `members` say the same the old way. */
  sharing: BackOfficeSharingSchema.optional(),
});
/** Whether two sharings say the same as `access` and `members`. */
function sameLegacySharing(a: BackOfficeSharing, b: BackOfficeSharing) {
  const legacy = (sharing: BackOfficeSharing) => { const { access, members } = withBackOfficeSharing({ access: "org", members: [] }, sharing); return { access, members: [...members].sort() }; };
  return canonicalBackOfficeAudit(legacy(a)) === canonicalBackOfficeAudit(legacy(b));
}
function conflict(
  message = "This edit conflicts with a newer change.",
): never {
  throw new ApiError(409, "back_office_conflict", message);
}
// Keep a fingerprint of only the modified fields on this device. The wire schema strips it.
function editBaseDigest(record: BackOfficeRecord, fields: string[]) {
  return createHash("sha256").update(canonicalBackOfficeAudit({
    archived: Boolean(record.archivedAt),
    values: Object.fromEntries(fields.map(id => [id, record.values[id] ?? null])),
  })).digest("hex");
}
// Selection edits have set semantics. Hash the previous membership so the
// outbox does not keep a second copy of names or IDs the user removed.
function selectionIds(value: unknown): string[] | undefined {
  if (value == null) return [];
  return Array.isArray(value) && value.every(id => typeof id === "string") ? value : undefined;
}
function memberHash(id: string) { return createHash("sha256").update(id).digest("hex"); }
function mergeSelection(before: string[], desired: string[], current: string[]) {
  const original = new Set(before), present = new Set(current);
  return [...new Set([
    ...desired.filter(id => present.has(id) || !original.has(memberHash(id))),
    ...current.filter(id => !original.has(memberHash(id))),
  ])];
}
function selectionField(model: BackOfficeModel, record: BackOfficeRecord, fields?: string[]) {
  if (fields?.length !== 1) return undefined;
  const definition = model.objects.find(object => object.id === record.objectId && !object.archived);
  const field = definition?.fields.find(item => item.id === fields[0]);
  if (field?.type === "multiselect" || (field?.type === "relation" && field.multiple)) return field.id;
}
const ReplicaBindingSchema = z.object({ id: z.literal("replica"), orderedListFields: z.boolean().optional(), billingOnline: z.literal(true).optional(), billingSwitchedAt: z.number().optional(), principalKey: z.string(), replicaId: z.string().uuid().optional(), position: z.object({ access: z.string(), cursor: z.number().int().nonnegative() }).optional(), held: BackOfficeContainerPageSchema.shape.held.optional(), permissions: z.object({ model: z.boolean(), edit: z.boolean(), finance: z.boolean() }).optional() });

/** What a protocol 2 computer holds, by position, exactly as the firm gave it (docs/back-office.md, "Containers and protocol 2"). */
export type BackOfficeHeld = z.infer<typeof BackOfficeContainerPageSchema.shape.held>;
/** A protocol 2 answer, all its pages, to apply: what `held` lists now, the containers read from the start, the ids to remove. */
/** `billingEcho`: whether the read's pages echoed the request's `billingOnline`: all (on), none (off) or some (mixed). */
export type BackOfficeContainerUpdate = { held: BackOfficeHeld; reset: ReadonlySet<string>; removed: ReadonlySet<string>; full: boolean; billingEcho?: BillingEcho };
export type BillingEcho = "on" | "off" | "mixed";
/** Billing read online changes state at most once in this time (docs/back-office.md, "Billing read online"). */
export const BILLING_SWITCH_MS = 10 * 60_000;
function recordObjectOf(data: unknown) {
  const change = BackOfficeChangeSchema.parse(JSON.parse(String(data)));
  return change.kind === "record" ? BackOfficeRecordSchema.parse(change.data).objectId : undefined;
}
function recordOf(data: unknown) {
  const change = BackOfficeChangeSchema.parse(JSON.parse(String(data)));
  return change.kind === "record" ? BackOfficeRecordSchema.parse(change.data) : undefined;
}
/** A queued record change's model revision; none for any other change. */
function recordSchemaRevision(data: unknown) {
  const change = BackOfficeChangeSchema.parse(JSON.parse(String(data)));
  return change.kind === "record" ? change.schemaRevision : 0;
}

/** Who sees a record, and a type's rule, are a person's to change (in the record's Share, the type's Settings), never the agent's or an app's. */
export function refuseAgentAccessChange(actor: BackOfficeActor) {
  if (actor.agentId) throw new ApiError(403, "back_office_access_agent", "Only a person can change who sees a record or a record type: Share in the record's panel, or the type's Settings in Back Office > Data model.");
}

/** A type's `external` is set, changed or removed only in its Settings ("Records from another system"), never with the model. */
export function refuseExternalChange(current: BackOfficeModel, candidate: BackOfficeModel) {
  if (externalChanged(current, candidate)) throw new ApiError(409, "back_office_external", BACK_OFFICE_EXTERNAL_CHANGE);
}

/** How many replica restarts the store remembers (a request behind more is refused). */
const REPLICA_HISTORY = 64;
export class BackOfficeStore {
  private transactionDepth = 0;
  /** Committed changes since the store opened: reads remembered from the firm (billing-reads.ts) are not used across one. */
  writes = 0;
  private lastRestricted: { signature: string; version: number } | null = null;
  private restrictionState(scope: string, actor: BackOfficeActor) {
    const row = this.db.get("SELECT data_version,(SELECT max(rowid) FROM bo_journal_entries) AS head FROM pragma_data_version");
    return { signature: JSON.stringify([scope, actor.userId, actor.principalKey, actor.replicaId ?? this.replicaId(scope), actor.edit, actor.model, actor.finance, row?.head]), version: Number(row?.data_version) };
  }
  readonly journal: BackOfficeJournal;

  private readonly releaseAuditStorage: () => void;
  private closed = false;
  private fileCleanupNeeded = true;
  private fileCleanupVersion: number | null = null;
  private fileFailure: Error | null = null;
  constructor(
    readonly db: SqliteHandle,
    storage: BackOfficeAuditStorage = memoryBackOfficeAuditStorage(),
  ) {
    if (storage.persistent && !storage.serialized)
      throw new Error(
        "Persistent Back Office history requires the audit coordinator.",
      );
    this.releaseAuditStorage = storage.retain();
    try {
      storage.acquire();
      try {
        db.exec("PRAGMA busy_timeout=5000");
        db.exec("PRAGMA secure_delete=ON");
        db.exec(table);
        // Each timesheet index as wanted: a missing or different one is (re)made. A damaged timesheet row keeps the
        // store open without them (reads scan as before them).
        const held = new Map(db.all("SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name='bo_timesheets'").map(row => [row.name, row.sql]));
        const stale = timesheetIndexes.filter(index => held.get(index.name) !== index.sql);
        if (stale.length && !db.get("SELECT 1 FROM bo_timesheets WHERE NOT json_valid(data) LIMIT 1"))
          for (const index of stale) db.exec(`DROP INDEX IF EXISTS ${index.name}; ${index.sql}`);
        if (!db.all("PRAGMA table_info(native_directory_links)").some(column => column.name === "generation"))
          db.exec("ALTER TABLE native_directory_links ADD COLUMN generation TEXT");
        this.journal = new BackOfficeJournal(db, storage);
        this.journal.initialize();
        ensureRecordIndex(db);
        this.applyCachedPolicy();
        this.cleanFileKeys();
      } finally {
        storage.release();
      }
    } catch (error) {
      this.releaseAuditStorage();
      throw error;
    }
  }
  model(scope: string): BackOfficeModel {
    const row = this.db.get("SELECT data FROM bo_models WHERE scope=?", [
      scope,
    ]);
    if (typeof row?.data === "string") {
      const current = BackOfficeModelSchema.parse(JSON.parse(row.data));
      if (scope !== "local" || (upgradeBackOfficeModel(current) === current && (this.moveFailed || !ownTypesUnderBuiltInIds(current).length)))
        return current;
    }
    // Re-read after acquiring the transaction lock. Another process may have
    // created or edited the model since the optimistic read above.
    return this.transaction(
      () => {
        const latest = this.db.get("SELECT data FROM bo_models WHERE scope=?", [
          scope,
        ]);
        if (typeof latest?.data !== "string") {
          const model = defaultBackOfficeModel();
          this.db.run("INSERT INTO bo_models VALUES(?,?)", [
            scope,
            JSON.stringify(model),
          ]);
          return model;
        }
        let current = BackOfficeModelSchema.parse(JSON.parse(latest.data));
        if (scope === "local" && !this.moveFailed && ownTypesUnderBuiltInIds(current).length) current = this.moveOwnTypes(current);
        const upgraded =
          scope === "local" ? upgradeBackOfficeModel(current) : current;
        if (upgraded !== current) {
          // The model first: the records' events carry its revision.
          this.db.run("UPDATE bo_models SET data=? WHERE scope=?", [JSON.stringify(upgraded), scope]);
          for (const row of this.db.all("SELECT data FROM bo_records WHERE scope=?", [scope])) {
            if (typeof row.data !== "string") continue;
            const previous = BackOfficeRecordSchema.parse(JSON.parse(row.data));
            const record = upgradeBackOfficeRecord(current, upgraded, previous);
            if (record !== previous) this.db.run("UPDATE bo_records SET data=? WHERE scope=? AND id=?", [JSON.stringify(record), scope, record.id]);
          }
          for (const row of this.db.all("SELECT data FROM bo_views WHERE scope=?", [scope])) {
            if (typeof row.data !== "string") continue;
            const previous = BackOfficeViewSchema.parse(JSON.parse(row.data));
            const view = upgradeBackOfficeView(current, upgraded, previous);
            if (view !== previous) this.db.run("UPDATE bo_views SET data=? WHERE scope=? AND id=?", [JSON.stringify(view), scope, view.id]);
          }
        }
        return upgraded;
      },
      { action: "model.initialize-or-upgrade" },
    );
  }
  /** Moving the user's own types failed once: this store keeps the model blocked instead of trying on every read. */
  private moveFailed = false;
  /**
   * In `local` only: the user's own types under ids that built-in types of later templates take get
   * new ids, and everything of theirs follows (docs/back-office.md, "A firm's own type under a built-in id").
   * Records are deleted and inserted again (their type is part of a row's identity), each the same but for
   * `objectId`, `revision` and `schemaRevision`. A failure leaves all as it was, and the model blocked.
   */
  private moveOwnTypes(current: BackOfficeModel): BackOfficeModel {
    try {
      return this.transaction(() => {
        const objects = ownTypesUnderBuiltInIds(current), movedAt = new Date().toISOString();
        const renames = Object.fromEntries(objects.map(object => [object.id, "custom_" + randomUUID().replaceAll("-", "")]));
        const moved = renameBackOfficeObjects(current, renames);
        // The model first: the records' events carry its revision.
        this.db.run("UPDATE bo_models SET data=? WHERE scope='local'", [JSON.stringify(moved)]);
        for (const object of objects) {
          const to = renames[object.id];
          for (const row of this.db.all("SELECT id,data FROM bo_records WHERE scope='local' AND object_id=?", [object.id])) {
            // From the stored JSON as it is: the record schema would rewrite values.
            const stored = z.record(z.string(), z.unknown()).parse(JSON.parse(String(row.data)));
            const record = { ...stored, objectId: to, revision: BackOfficeStoredRecordSchema.parse(stored).revision + 1, schemaRevision: moved.revision };
            BackOfficeStoredRecordSchema.parse(record);
            this.db.run("DELETE FROM bo_records WHERE scope='local' AND id=?", [String(row.id)]);
            this.db.run("INSERT INTO bo_records VALUES('local',?,?,?)", [String(row.id), to, JSON.stringify(record)]);
          }
          for (const row of this.db.all("SELECT id,data FROM bo_views WHERE scope='local' AND json_extract(data,'$.objectId')=?", [object.id]))
            this.db.run("UPDATE bo_views SET data=? WHERE scope='local' AND id=?", [JSON.stringify({ ...z.record(z.string(), z.unknown()).parse(JSON.parse(String(row.data))), objectId: to }), String(row.id)]);
          this.db.run("INSERT INTO bo_object_moves(scope,from_id,to_id,moved_at,plural) VALUES('local',?,?,?,?)", [object.id, to, movedAt, object.plural]);
        }
        return moved;
      }, { action: "model.move-own-type" });
    } catch (error) {
      this.moveFailed = true;
      console.warn("[back-office] Your own object could not be given a new ID; Back Office stays as it was.", error instanceof Error ? error.message : error);
      return current;
    }
  }
  /** The types LegalWork gave a new ID in this directory (moveOwnTypes); `unfollowed`: only those project fields do not follow yet. */
  objectMoves(scope: string, unfollowed = false) {
    return this.db.all(`SELECT from_id,to_id,plural,moved_at,seen FROM bo_object_moves WHERE scope=?${unfollowed ? " AND followed=0" : ""} ORDER BY moved_at,from_id`, [scope])
      .map(row => ({ fromId: String(row.from_id), toId: String(row.to_id), plural: String(row.plural), movedAt: String(row.moved_at), seen: Boolean(row.seen) }));
  }
  /** The user saw the notice of these moves; `followed`: the project fields naming the old ids name the new ones. */
  markObjectMoves(scope: string, column: "seen" | "followed") {
    this.db.run(`UPDATE bo_object_moves SET ${column}=1 WHERE scope=?`, [scope]);
  }
  transaction<T>(
    fn: () => T,
    context?: { actor?: BackOfficeActor; action: string },
  ): T {
    const level = this.transactionDepth++;
    const journalSavepoint = this.journal.savepoint();
    const savepoint = `bo_save_${level}`;
    let acquired = false,
      started = false,
      committed = false,
      changesBefore = 0;
    try {
      if (!level) {
        this.journal.storage.acquire();
        acquired = true;
      }
      this.db.exec(level ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
      started = true;
      if (this.fileFailure) throw this.fileFailure;
      if (!level) { this.journal.begin(); this.validateFileKeys(); changesBefore = Number(this.db.get("SELECT total_changes() AS n")?.n); }
      const previousContext = context ? this.journal.currentContext() : null;
      if (context) this.journal.context(context.actor, context.action);
      const value = fn();
      if (value instanceof Promise)
        throw new Error(
          "Back Office database transactions must be synchronous.",
        );
      if (level && previousContext)
        this.journal.restoreContext(previousContext);
      if (!level) { refreshRecordIndex(this.db); this.journal.flush(); }
      this.db.exec(level ? `RELEASE ${savepoint}` : "COMMIT");
      committed = true;
      if (!level) { this.journal.checkpoint(); this.cleanFileKeys(); if (Number(this.db.get("SELECT total_changes() AS n")?.n) !== changesBefore) this.writes++; }
      return value;
    } catch (error) {
      if (started && !committed) {
        this.db.exec(level ? `ROLLBACK TO ${savepoint}` : "ROLLBACK");
        if (!level) this.journal.rollback();
        else this.journal.rollbackTo(journalSavepoint);
      }
      // The database refuses a write to an erased record (bo_records_erased_guard_*).
      if (!(error instanceof ApiError) && error instanceof Error && error.message.includes(BACK_OFFICE_ERASED))
        throw new ApiError(409, "back_office_erased", BACK_OFFICE_ERASED);
      throw error;
    } finally {
      this.transactionDepth--;
      if (acquired) this.journal.storage.release();
    }
  }
  checkIntegrity() {
    this.journal.storage.acquire();
    try {
      this.db.exec("BEGIN");
      try {
        if (this.fileFailure) throw this.fileFailure;
        const result = this.journal.verify();
        this.validateFileKeys();
        this.cleanFileKeys();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      this.journal.storage.release();
    }
  }

  private connectedAccount() {
    const hasConnection = this.db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='eigenwelt_connections'");
    const row = hasConnection ? this.db.get("SELECT account_json,platform_url,platform_token FROM eigenwelt_connections WHERE workspace_id='eigenwelt-account'") : null;
    const account = row?.account_json ? z.object({ orgId: z.string(), userId: z.string(), orgRole: z.string().nullable().optional() }).safeParse(JSON.parse(String(row.account_json))) : null;
    return row?.platform_token && row.platform_url && account?.success ? { ...account.data, principalKey: backOfficePrincipalKey(String(row.platform_url), account.data.orgId, account.data.userId) } : null;
  }
  connectedPrincipalKey() { return this.connectedAccount()?.principalKey ?? null; }
  private requireIdentity(scope: string, actor: BackOfficeActor) {
    if (scope === "local" || !actor.principalKey) return;
    const account = this.connectedAccount();
    if (!account || account.orgId !== scope || account.userId !== actor.userId || account.principalKey !== actor.principalKey)
      throw new ApiError(409, "back_office_account_changed", "The connected account changed.");
    const current = this.replicaId(scope);
    if (actor.replicaId && actor.replicaId !== current) {
      // A copy started anew only to let billing copies go (read online) takes nobody's access away: the request goes on.
      if (current && this.releasedOnlySince(current, actor.replicaId)) actor.replicaId = current;
      else throw new ApiError(409, "back_office_replica_changed", "The directory is updating.");
    }
  }
  requireAccount(scope: string, actor: BackOfficeActor) {
    this.requireIdentity(scope, actor);
    if (scope === "local" || !actor.principalKey) return;
    const current = this.cachedPolicyActor(scope);
    if (!current || (actor.model && !current.model) || (actor.edit && !current.edit) || (actor.finance && !current.finance) || (actor.admin && !current.admin))
      throw new ApiError(403, "back_office_permissions_changed", "Your current permissions do not allow this action.");
  }
  private cachedPolicyActor(scope: string): BackOfficeActor | null {
    const account = this.connectedAccount();
    if (!account || account.orgId !== scope) return null;
    const hasPolicy = this.db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='org_policy'");
    const row = hasPolicy ? this.db.get("SELECT snapshot_json,released_json FROM org_policy WHERE id='current'") : null;
    const snapshot = row ? OrgPolicySnapshotSchema.safeParse(JSON.parse(String(row.snapshot_json))) : null;
    const released = row ? z.array(z.string()).parse(JSON.parse(String(row.released_json))) : [];
    const firm = snapshot?.success && snapshot.data.orgId === scope ? snapshot.data : null;
    const policy = firm ? parseOrgPolicyEntries(firm.entries)["backOffice.sync"] : null;
    const value = policy?.mode === "enforced" && !released.includes("backOffice.sync") ? policy.value : null;
    // As access.ts: the role in the firm's policy answer counts, the sign-in answer's too where it has one.
    const admin = account.orgRole === "org:admin" || firm?.role === "admin";
    return value?.enabled ? { userId: account.userId, principalKey: account.principalKey,
      model: admin || value.modelEditors.includes(account.userId),
      edit: admin || value.directoryEditors.includes(account.userId),
      finance: value.billingMembers.includes(account.userId), admin,
    } : null;
  }
  currentCachedActor(scope: string): BackOfficeActor | null {
    const actor = this.cachedPolicyActor(scope), replicaId = this.replicaId(scope);
    return actor && replicaId ? { ...actor, replicaId } : null;
  }
  /** Apply a persisted policy even without a subsequent UI request or sync. */
  applyCachedPolicy() {
    const expected = this.connectedPrincipalKey();
    for (const row of this.db.all("SELECT scope FROM bo_replicas")) {
      const scope = String(row.scope), actor = this.cachedPolicyActor(scope);
      if (actor) { this.bindAccount(scope, actor); this.restrictTeamAccess(scope, actor); }
      else this.suspendAccount(scope, null, "Team access changed. Reconnect as the author to review remaining drafts.", expected);
    }
  }

  accountPendingCount(scope: string, actor: BackOfficeActor) {
    this.requireIdentity(scope, actor);
    return Number(this.db.get("SELECT count(*) AS count FROM bo_outbox WHERE scope=? AND json_extract(data,'$.authorKey')=?", [scope, backOfficeAuthorKey(actor)])?.count ?? 0);
  }

  teamScopes() {
    return this.db.all("SELECT scope FROM bo_models UNION SELECT scope FROM bo_records UNION SELECT scope FROM bo_views UNION SELECT scope FROM bo_outbox UNION SELECT scope FROM bo_replicas UNION SELECT scope FROM bo_files")
      .map(row => String(row.scope)).filter(scope => scope !== "local");
  }

  replicaId(scope: string): string | null {
    const row = this.db.get("SELECT data FROM bo_replicas WHERE scope=?", [scope]);
    return row ? z.object({ replicaId: z.string().uuid().optional() }).parse(JSON.parse(String(row.data))).replicaId ?? null : null;
  }
  /** `revocation`: access to records was reduced (not only billing copies let go): requests that read meanwhile read again. */
  private retireCache(scope: string, actor?: BackOfficeActor, revocation = true) {
    if (revocation) this.revocationCount.set(scope, this.revocations(scope) + 1);
    // A record's details from another system go with the record.
    this.db.run("DELETE FROM bo_external_details WHERE scope=? AND NOT EXISTS (SELECT 1 FROM bo_records r WHERE r.scope=bo_external_details.scope AND r.id=bo_external_details.record_id)", [scope]);
    for (const row of this.db.all("SELECT id FROM bo_files WHERE scope=?", [scope])) {
      const file = this.fileManifest(scope, String(row.id));
      const record = file ? this.raw(scope, file.recordId) : null;
      const field = file ? this.model(scope).objects.find(object => object.id === record?.objectId)?.fields.find(field => field.id === file.fieldId && field.type === "file") : null;
      if (!actor || !record || !field || !this.canRead(scope, record, actor) || (field.visibility === "finance" && !actor.finance) || (field.visibility === "private" && record.ownerId !== actor.userId))
        this.db.run("DELETE FROM bo_files WHERE scope=? AND id=?", [scope, String(row.id)]);
    }
    this.fileCleanupNeeded = true;
    const binding = this.db.get("SELECT data FROM bo_replicas WHERE scope=?", [scope]);
    if (binding) {
      const previous = ReplicaBindingSchema.parse(JSON.parse(String(binding.data)));
      const replicaId = randomUUID();
      this.db.run("UPDATE bo_replicas SET data=? WHERE scope=?", [JSON.stringify({ ...previous, position: undefined, held: undefined, replicaId }), scope]);
      this.replicaRevocations.set(replicaId, this.revocations(scope));
      if (previous.replicaId) this.replicaParents.set(replicaId, { from: previous.replicaId, revocation });
      // Bounded: the oldest go (a request behind more restarts than are kept is refused, as before).
      for (const map of [this.replicaRevocations, this.replicaParents])
        for (const oldest of map.keys()) { if (map.size <= REPLICA_HISTORY) break; map.delete(oldest); }
    }
    this.journal.retire(scope);
  }

  fileManifest(scope: string, id: string) {
    const row = this.db.get("SELECT data FROM bo_files WHERE scope=? AND id=?", [scope, id]);
    return row ? BackOfficeFileSchema.extend({ keyId: z.string().uuid(), keyHash: z.string(), ready: z.boolean() }).parse(JSON.parse(String(row.data))) : null;
  }
  private cleanFileKeys() {
    const version = Number(this.db.get("PRAGMA data_version")?.data_version);
    if (!this.fileCleanupNeeded && this.fileCleanupVersion === version) return;
    try {
      const retained = new Set(this.db.all("SELECT data FROM bo_files").map(row => z.object({ keyId: z.string().uuid() }).parse(JSON.parse(String(row.data))).keyId));
      for (const id of this.journal.storage.fileKeyIds()) if (!retained.has(id)) this.journal.storage.eraseFileKey(id);
      this.fileCleanupNeeded = false;
      this.fileCleanupVersion = version;
    } catch (error) {
      this.fileFailure = error instanceof Error ? error : new Error("Attachment keys could not be cleaned up.");
      throw this.fileFailure;
    }
  }
  private validateFileKeys() {
    for (const row of this.db.all("SELECT scope,id FROM bo_files")) {
      const manifest = this.fileManifest(String(row.scope), String(row.id));
      const key = manifest ? this.journal.storage.fileKey(manifest.keyId) : null;
      if (!manifest || !key || createHash("sha256").update(key).digest("hex") !== manifest.keyHash)
        throw new Error("The attachment key is missing or changed. Preserve the data before recovery.");
    }
  }
  /** `objectId`: the type of the file's record, for a record not saved yet (its files go first). Of a plain type, the record leaves the signed history ahead of them. */
  prepareFileManifest(scope: string, actor: BackOfficeActor, file: BackOfficeFile, objectId?: string) {
    const model = this.model(scope);
    return this.transaction(() => {
      this.requireAccount(scope, actor);
      if (this.isErased(scope, file.recordId)) throw new ApiError(409, "back_office_erased", BACK_OFFICE_ERASED);
      const previous = this.fileManifest(scope, file.id);
      if (previous) {
        if (canonicalBackOfficeAudit(BackOfficeFileSchema.parse(previous)) !== canonicalBackOfficeAudit(file))
          throw new ApiError(409, "back_office_file", "This attachment identity already belongs to another version.");
        const key = this.journal.storage.fileKey(previous.keyId);
        if (!key || createHash("sha256").update(key).digest("hex") !== previous.keyHash) throw new Error("The attachment key is missing or changed. Preserve the data before recovery.");
        return { ...previous, key };
      }
      const keyId = randomUUID(), key = this.journal.storage.createFileKey(keyId);
      this.fileCleanupNeeded = true;
      const manifest = { ...file, keyId, keyHash: createHash("sha256").update(key).digest("hex"), ready: false };
      if (objectId && backOfficeHistoryMode(model, objectId) !== "signed" && !this.raw(scope, file.recordId))
        // Not when a file of it is signed already: that one would leave without its entry.
        this.db.run(`INSERT INTO bo_history_releases(scope,id,ahead,object_id) SELECT ?1,?2,1,?3 WHERE NOT EXISTS(SELECT 1 FROM bo_history_releases WHERE scope=?1 AND id=?2)
          AND NOT EXISTS(SELECT 1 FROM bo_files WHERE scope=?1 AND json_extract(data,'$.recordId')=?2)`, [scope, file.recordId, objectId]);
      this.db.run("INSERT INTO bo_files VALUES(?,?,?)", [scope, file.id, JSON.stringify(manifest)]);
      return { ...manifest, key };
    }, { actor, action: "file.prepare" });
  }
  commitFileManifest(scope: string, actor: BackOfficeActor, id: string, keyId: string) {
    this.transaction(() => {
      this.requireAccount(scope, actor);
      const current = this.fileManifest(scope, id);
      if (!current || current.keyId !== keyId) throw new ApiError(409, "back_office_replica_changed", "Attachment access changed. Try again.");
      this.db.run("UPDATE bo_files SET data=? WHERE scope=? AND id=?", [JSON.stringify({ ...current, ready: true }), scope, id]);
    }, { actor, action: "file.commit" });
  }

  /** Committed binding already matches the account and permissions: nothing to write. */
  private bound(scope: string, actor: BackOfficeActor) {
    const current = this.db.get("SELECT data FROM bo_replicas WHERE scope=?", [scope]);
    const previous = current ? ReplicaBindingSchema.parse(JSON.parse(String(current.data))) : null;
    return previous?.principalKey === backOfficeAuthorKey(actor) && Boolean(previous.replicaId) &&
      canonicalBackOfficeAudit(previous.permissions ?? null) === canonicalBackOfficeAudit({ model: actor.model, edit: actor.edit, finance: actor.finance });
  }
  bindAccount(scope: string, actor: BackOfficeActor) {
    // Called on every Back Office and timesheet access: read first, write only on a change.
    if (!this.transactionDepth) {
      this.requireAccount(scope, actor);
      if (this.bound(scope, actor)) return;
    }
    this.transaction(() => {
      this.requireAccount(scope, actor);
      const key = backOfficeAuthorKey(actor);
      const current = this.db.get("SELECT data FROM bo_replicas WHERE scope=?", [scope]);
      const previous = current ? ReplicaBindingSchema.parse(JSON.parse(String(current.data))) : null;
      const permissions = { model: actor.model, edit: actor.edit, finance: actor.finance };
      if (previous?.principalKey === key && previous.replicaId) {
        if (canonicalBackOfficeAudit(previous.permissions ?? null) !== canonicalBackOfficeAudit(permissions)) {
          this.db.run("UPDATE bo_replicas SET data=? WHERE scope=?", [JSON.stringify({ ...previous, permissions }), scope]);
          if (!previous.permissions || (previous.permissions.model && !actor.model) || (previous.permissions.edit && !actor.edit) || (previous.permissions.finance && !actor.finance)) {
            this.restrictTeamAccess(scope, actor);
            this.retireCache(scope, actor);
          }
        }
        return;
      }
      this.suspendTeam(scope, "The connected account changed. Reconnect to load authorized team records.", previous?.principalKey === key);
      if (previous?.principalKey !== key)
        this.db.run("UPDATE bo_sync SET cursor=0 WHERE scope=?", [scope]);
      this.db.run("INSERT INTO bo_replicas VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET data=excluded.data", [scope, JSON.stringify({ id: "replica", principalKey: key, replicaId: randomUUID(), permissions })]);
    }, { actor, action: "cache.account" });
  }

  suspendAccount(scope: string, principalKey: string | null, message: string, expectedConnection?: string | null, preservePrincipal?: string | null) {
    const unchanged = () => {
      if (expectedConnection !== undefined && this.connectedPrincipalKey() !== expectedConnection) return true;
      const row = this.db.get("SELECT data FROM bo_replicas WHERE scope=?", [scope]);
      const bound = row ? z.object({ principalKey: z.string() }).parse(JSON.parse(String(row.data))).principalKey : null;
      return Boolean(bound && ((principalKey !== null && bound !== principalKey) || (preservePrincipal && bound === preservePrincipal)));
    };
    // Account reconciliation runs on every access; it writes only when it suspends.
    if (!this.transactionDepth && unchanged()) return;
    this.transaction(() => {
      if (unchanged()) return;
      this.suspendTeam(scope, message);
    }, { action: "cache.account-revoke" });
  }

  audit(
    scope: string,
    actor: BackOfficeActor,
    action: string,
    id: string,
    data: unknown,
  ) {
    this.journal.attribute(scope, actor, action, id);
  }
  enqueue(
    scope: string,
    actor: BackOfficeActor,
    kind: BackOfficeChange["kind"],
    revision: number,
    data: unknown,
    changedFields?: string[],
    changedMetadata: BackOfficeChange["changedMetadata"] = [],
    base?: BackOfficeRecord,
    schemaRevision = this.model(scope).revision,
  ) {
    if (scope === "local") return;
    // Only the firm's server marks a record erased.
    const sent = kind === "record" ? z.record(z.string(), z.unknown()).safeParse(data).data : undefined;
    if (sent && "erased" in sent) data = Object.fromEntries(Object.entries(sent).filter(([key]) => key !== "erased"));
    if (kind === "record" && revision > 0) {
      const { fieldPreviews: _fieldPreviews, ...record } = BackOfficeRecordSchema.parse(data);
      data = {
        ...record,
        values: Object.fromEntries(Object.entries(record.values).filter(([id]) => changedFields?.includes(id))),
        sourceId: changedMetadata.includes("sourceId") ? record.sourceId : undefined,
        access: changedMetadata.includes("sharing") ? record.access : "org",
        members: changedMetadata.includes("sharing") ? record.members : [],
        sharing: changedMetadata.includes("sharing") ? record.sharing : undefined,
      };
    }
    const change: BackOfficeChange = {
      id: randomUUID(),
      kind,
      baseRevision: revision,
      schemaRevision,
      data,
      changedFields,
      changedMetadata,
      authorKey: backOfficeAuthorKey(actor),
      ...(actor.agentId ? { agentId: actor.agentId } : {}),
    };
    const selection = base && !changedMetadata.length && selectionField(this.model(scope), base, changedFields);
    const selectionBase = selection ? selectionIds(base?.values[selection])?.map(memberHash) : undefined;
    this.db.run("INSERT INTO bo_outbox(scope,id,data) VALUES(?,?,?)", [
      scope,
      change.id,
      JSON.stringify(base && changedFields && changedMetadata.every(key => key === "archive")
        ? { ...change, editBase: editBaseDigest(base, changedFields), selectionBase, ...fieldMergeBase(base, changedFields) } : change),
    ]);
    return change.id;
  }
  /** The fields the queued changes of a record change (a new record's: all it has). */
  queuedFields(scope: string, recordId: string): string[] {
    return [...new Set(this.db.all("SELECT data FROM bo_outbox WHERE scope=? AND json_extract(data,'$.kind')='record' AND json_extract(data,'$.data.id')=?",
      [scope, recordId]).flatMap(row => {
      const change = BackOfficeChangeSchema.parse(JSON.parse(String(row.data)));
      return change.changedFields ?? Object.keys(BackOfficeRecordSchema.parse(change.data).values);
    }))];
  }
  raw(scope: string, id: string): BackOfficeRecord | null {
    const row = this.db.get(
      "SELECT data FROM bo_records WHERE scope=? AND id=?",
      [scope, id],
    );
    return typeof row?.data === "string"
      ? BackOfficeRecordSchema.parse(JSON.parse(row.data))
      : null;
  }
  /** The records this computer holds, as access is decided with them (backOfficeRecordRole). */
  accessLookup(scope: string): BackOfficeAccessLookup {
    return {
      record: id => this.raw(scope, id) ?? undefined,
      linking: (objectId, fieldId, id) => (objectId === "folderLinks" || objectId === "folderConnections"
        ? this.db.all(`SELECT r.data FROM bo_record_relations l JOIN bo_records r ON l.scope=r.scope AND l.record_id=r.id
          WHERE l.scope=? AND l.target_id=? AND l.field_id=? AND r.object_id=?`,[scope,id,fieldId,objectId])
        : this.db.all(
          "SELECT data FROM bo_records r WHERE scope=? AND object_id=? AND EXISTS (SELECT 1 FROM json_each(r.data,'$.values.'||?) WHERE value=?)",
          [scope, objectId, fieldId, id])).map(row => BackOfficeRecordSchema.parse(JSON.parse(String(row.data)))),
    };
  }
  /** The actor's role on a record here (null: they cannot read it). */
  role(scope: string, record: BackOfficeRecord, actor: BackOfficeActor, model = this.model(scope)): BackOfficeAccessRole | null {
    return backOfficeRecordRole(record, actor, model, this.accessLookup(scope));
  }
  canRead(scope: string, record: BackOfficeRecord, actor: BackOfficeActor, model?: BackOfficeModel) {
    return this.role(scope, record, actor, model) !== null;
  }
  /** Every readable record of one type: for tests and contained internal reads; screens read pages (record-query.ts). */
  records(
    scope: string,
    actor: BackOfficeActor,
    objectId: string,
    archived = false,
  ): BackOfficeRecord[] {
    this.requireAccount(scope, actor);
    const model = this.model(scope);
    return this.db
      .all("SELECT data FROM bo_records WHERE scope=? AND object_id=?", [scope, objectId])
      .flatMap((row) => {
        if (typeof row.data !== "string") return [];
        const record = BackOfficeRecordSchema.parse(JSON.parse(row.data));
        const object = model.objects.find(
          (object) => object.id === record.objectId,
        );
        return object &&
          !object.archived &&
          Boolean(record.archivedAt) === archived &&
          this.canRead(scope, record, actor, model)
          ? [readableBackOfficeRecord(record, object, actor)]
          : [];
      });
  }
  saveRecord(
    scope: string,
    actor: BackOfficeActor,
    input: unknown,
    verifiedTimeMemberId?: string,
    recordableWorkers?: ReadonlySet<string>,
    /**
     * `now`: the write's time; `createdAt`: a new record's, when it is older (moved in from elsewhere).
     * `sharing`: derived by the caller (a task's), never a sharing change of its own.
     * `external`: the write of a source's own writer, who alone writes what another system fills (backOfficeExternalRefusal).
     */
    options: { now?: string; createdAt?: string; sharing?: BackOfficeSharing; external?: boolean } = {},
  ): BackOfficeRecord {
    const parsed = inputRecord.parse(input);
    // Whoever has a project edits its record: project sharing decides who that is, not directory roles.
    if (!actor.edit && (!MEMBER_WRITTEN.includes(parsed.objectId) || (folderEntity(parsed.objectId) && !options.sharing)))
      throw new ApiError(
        403,
        "back_office_forbidden",
        "You do not have permission to edit these records.",
      );
    return this.transaction(
      () => {
        this.requireAccount(scope, actor);
        const model = this.model(scope),
          object = model.objects.find(
            (object) => object.id === parsed.objectId && !object.archived,
          );
        if (
          ["feeAgreements", "billingItems", "invoices"].includes(
            parsed.objectId,
          ) &&
          !actor.finance
        )
          throw new ApiError(
            403,
            "back_office_finance",
            "Billing access is required for this object.",
          );
        if (!object)
          throw new ApiError(
            404,
            "back_office_object",
            "The object is unavailable.",
          );
        if (scope !== "local" && object.fields.some(field => isOrderedListField(field.type))) this.requireOrderedListFields(scope);
        const existing = parsed.id ? this.raw(scope, parsed.id) : null;
        if (parsed.id && !existing && !parsed.create)
          throw new ApiError(
            404,
            "back_office_record",
            "The record is unavailable.",
          );
        const role = existing ? this.role(scope, existing, actor, model) : null;
        if (
          existing &&
          (!role ||
            existing.objectId !== object.id)
        )
          throw new ApiError(
            404,
            "back_office_record",
            "The record is unavailable.",
          );
        // The sharing asked for: the entries, or `access` and `members` the old way; a new record gets its type's rule.
        // `access` and `members` that differ from the entries sent with them (a whole record sent back changed) win.
        const legacy = parsed.access !== undefined || parsed.members !== undefined;
        const old = legacy ? backOfficeSharing({ access: parsed.access ?? existing?.access ?? "org", members: parsed.members ?? existing?.members ?? [] }) : undefined;
        const asked = parsed.sharing && (!old || sameLegacySharing(parsed.sharing, old)) ? parsed.sharing : old;
        const sharing = options.sharing ?? asked ?? (existing ? undefined : backOfficeNewSharing(object));
        const sharingChanged = !options.sharing && Boolean(existing && sharing && !sameBackOfficeSharing(sharing, backOfficeSharing(existing)));
        const archiving = Boolean(existing && parsed.archived !== undefined && parsed.archived !== Boolean(existing.archivedAt));
        if (sharingChanged) refuseAgentAccessChange(actor);
        if (sharingChanged && !backOfficeMayShare(role, Boolean(actor.admin)))
          throw new ApiError(403, "back_office_access", "Only people who manage this record, or firm administrators, can change its sharing.");
        if (existing && (archiving || Object.keys(parsed.values).length) && !backOfficeRoleAllows(role, "edit"))
          throw new ApiError(403, "back_office_forbidden", "This record is shared with you to view only.");
        // Records from another system: what it fills is its own to write.
        const external = options.external ? null : backOfficeExternalRefusal(model, object, existing, { create: !existing, archive: archiving, sourceId: parsed.sourceId,
          fields: Object.keys(parsed.values).filter(id => !existing || canonicalBackOfficeAudit(existing.values[id] ?? null) !== canonicalBackOfficeAudit(parsed.values[id] ?? null)) });
        if (external) throw new ApiError(400, "back_office_external_record", external);
        if (object.id === "timeEntries" && scope !== "local") {
          const memberFor = (contact: BackOfficeRecord["values"][string] | undefined) =>
            typeof contact === "string" ? timeMemberUserId(scope, this.raw(scope, contact)) : undefined;
          const permitted = (worker: string | undefined) => worker === actor.userId || Boolean(worker && recordableWorkers?.has(worker));
          const owner = existing?.ownerId ?? actor.userId;
          const changingWorker = Object.hasOwn(parsed.values, "timekeeper") && parsed.values.timekeeper !== existing?.values.timekeeper;
          if ((existing && (memberFor(existing.values.timekeeper) ?? owner) !== actor.userId) ||
              (changingWorker && !permitted(parsed.values.timekeeper == null ? owner : memberFor(parsed.values.timekeeper))))
            throw new ApiError(403, "time_member", "Your firm has not delegated time entry for this person.");
        }
        if (object.id === "people" && parsed.sourceId !== undefined && parsed.sourceId !== existing?.sourceId &&
            (isTimeMemberSource(parsed.sourceId) || timeMemberUserId(scope, existing)) &&
            !(verifiedTimeMemberId && parsed.id === timeMemberContactId(scope, verifiedTimeMemberId) &&
              parsed.sourceId === memberSource(verifiedTimeMemberId)))
          throw new ApiError(403, "time_member_source", "Select a firm account in the timekeeper picker to link a member.");
        if (existing && this.db.get("SELECT 1 FROM bo_timesheets WHERE scope=? AND id=?", [scope,existing.id]))
          throw new ApiError(409,"timesheet_managed","Edit this entry in Timesheets to preserve its reviewed revision.");
        if (parsed.create && existing) {
          if (parsed.revision === 0 && existing.revision === 1 && existing.ownerId === actor.userId &&
              parsed.sourceId === undefined && existing.sourceId == null && sameBackOfficeSharing(backOfficeSharing(existing), asked ?? backOfficeNewSharing(object)) &&
              parsed.archived === undefined && !existing.archivedAt &&
              canonicalBackOfficeAudit(existing.values) === canonicalBackOfficeAudit({ ...defaultBackOfficeValues(object), ...parsed.values }))
            return readableBackOfficeRecord(existing, object, actor);
          conflict("This record identity already exists.");
        }
        if (object.id === "invoices" && typeof parsed.values.invoiceNumber === "string") {
          const number = parsed.values.invoiceNumber.trim();
          if (/^\d+$/.test(number) && this.db.get(
            "SELECT 1 FROM bo_timesheets WHERE scope=? AND json_extract(data,'$.kind')='invoice' AND json_extract(data,'$.value.number')=?",
            [scope, Number(number)],
          )) conflict("This invoice number has already been issued.");
        }
        const revision = existing?.revision ?? 0;
        const mergeable = existing && parsed.revision > 0 && parsed.revision <= revision &&
          !parsed.create && parsed.sourceId === undefined && !legacy && parsed.sharing === undefined &&
          (parsed.expectedValues !== undefined || (parsed.archived !== undefined && !Object.keys(parsed.values).length));
        if (revision !== parsed.revision && !mergeable) conflict();
        const recordId = existing?.id ?? parsed.id ?? randomUUID();
        const values = { ...(existing ? existing.values : defaultBackOfficeValues(object)) };
        for (const [id, raw] of Object.entries(parsed.values)) {
          const field = object.fields.find((field) => field.id === id);
          if (!field)
            throw new ApiError(
              400,
              "back_office_field",
              `Unknown field ${id}.`,
            );
          if (
            (field.visibility === "finance" && !actor.finance) ||
            (field.visibility === "private" &&
              existing &&
              existing.ownerId !== actor.userId)
          )
            throw new ApiError(
              403,
              "back_office_field",
              `You cannot edit ${field.label}.`,
            );
          let value = BackOfficeValueSchema.parse(raw);
          if (existing && mergeable && parsed.expectedValues && Object.hasOwn(parsed.expectedValues, id) &&
              (field.type === "multiselect" || field.type === "relation" && field.multiple)) {
            const before = selectionIds(parsed.expectedValues[id]), desired = selectionIds(value), current = selectionIds(existing.values[id]);
            if (before && desired && current) {
              value = mergeSelection(before.map(memberHash), desired, current);
              parsed.expectedValues[id] = existing.values[id] ?? null;
            }
          }
          if (field.type === "file" && value !== null) {
            for (const file of BackOfficeFilesSchema.parse(value)) {
              if (file.recordId !== recordId || file.fieldId !== field.id)
                throw new ApiError(
                  400,
                  "back_office_file",
                  "Attach a copy to this record and field before linking it.",
                );
              const manifest = scope === "local" ? this.fileManifest(scope, file.id) : null;
              if (scope === "local" && (!manifest?.ready || canonicalBackOfficeAudit(BackOfficeFileSchema.parse(manifest)) !== canonicalBackOfficeAudit(file)))
                throw new ApiError(409, "back_office_file", "The attachment has not been saved successfully. Attach its copy before saving.");
            }
          }
          if (field.type === "relation" && value) {
            // A link the record already has is kept as it is, even to a record this user cannot read (or one archived since).
            const kept = new Set(backOfficeRelationIds(existing?.values[id]));
            for (const target of Array.isArray(value) ? value : [value]) {
              if (typeof target === "string" && kept.has(target)) continue;
              const related =
                typeof target === "string" ? this.raw(scope, target) : null;
              if (
                !related ||
                related.archivedAt ||
                (related.objectId !== field.target && !(model.templateVersion >= 14 && folderParentRelation(object.id, field.id))) ||
                !this.canRead(scope, related, actor, model)
              )
                throw new ApiError(
                  400,
                  "back_office_relation",
                  "Choose an accessible record from the target object.",
                );
              if (!backOfficeMayLink(model, object.id, field.id, related, existing?.values[id], () => this.role(scope, related, actor, model)))
                throw new ApiError(403, "back_office_relation_access", "You need edit access to the linked record to link it here.");
            }
          }
          values[id] = value;
        }
        const recipientField = object.id === "timeEntries" && object.fields.find(field => field.id === "client");
        if (recipientField && (recipientField.visibility !== "finance" || actor.finance) &&
            (recipientField.visibility !== "private" || !existing || existing.ownerId === actor.userId))
          prepareTimeRecordClient(this, scope, actor, parsed.values, values, existing);
        if (mergeable) {
          const keys = Object.keys(parsed.values);
          if (recipientField && !keys.includes("client") && (values.client ?? null) !== (existing.values.client ?? null))
            keys.push("client");
          const same = (a: BackOfficeRecord["values"][string] | undefined, b: BackOfficeRecord["values"][string] | undefined) => canonicalBackOfficeAudit(a ?? null) === canonicalBackOfficeAudit(b ?? null);
          if (revision !== parsed.revision) {
            if (existing.archivedAt && parsed.archived === undefined)
              throw new ApiError(409, "back_office_archived", "This record was archived while you were editing.");
            const conflicts = keys.filter(id => !same(existing.values[id], values[id]) &&
              (!Object.hasOwn(parsed.expectedValues ?? {}, id) || !same(existing.values[id], parsed.expectedValues?.[id])));
            if (conflicts.length)
              throw new ApiError(409, "back_office_field_conflict", "Two edits changed the same field.", {
                record: readableBackOfficeRecord(existing, object, actor), fields: conflicts,
              });
          }
          if (keys.every(id => same(existing.values[id], values[id])) &&
              (parsed.archived === undefined || parsed.archived === Boolean(existing.archivedAt)))
            return readableBackOfficeRecord(existing, object, actor);
        }
        try {
          if (model.templateVersion >= 14 && folderEntity(object.id)) {
            const parent = typeof values.record === "string" ? this.raw(scope, values.record) : null;
            const error = folderWriteError(model, object.id, values, existing, actor, parent ?? undefined, parent && this.role(scope, parent, actor, model));
            if (error) throw new Error(error);
            if (!options.sharing) throw new Error("Manage folders on their record.");
          }
          validateBackOfficeValues(object, values);
        } catch (error) {
          throw new ApiError(
            400,
            "back_office_value",
            error instanceof Error ? error.message : "Check the values.",
          );
        }
        if (scope === "local" && object.id === "timeEntries")
          validateGenericTime(this, scope, actor, existing, values);
        if (
          object.id === "projectLinks" &&
          (!values.matter ||
            [...readableRecordsOf(this, scope, actor, "projectLinks", typeof values.projectId === "string" ? { text: { fieldId: "projectId", values: [values.projectId] } } : {})].some(
              (record) =>
                record.id !== existing?.id &&
                record.values.projectId === values.projectId &&
                record.values.matter === values.matter,
            ))
        )
          throw new ApiError(
            409,
            "back_office_project_link",
            "This project and matter are already linked, or the matter is missing.",
          );
        const now = options.now ?? new Date().toISOString();
        const saved = BackOfficeRecordSchema.parse({
          ...existing,
          id: recordId,
          objectId: object.id,
          values,
          sourceId:
            parsed.sourceId === undefined
              ? existing?.sourceId
              : parsed.sourceId,
          revision: revision + 1,
          schemaRevision: model.revision,
          ownerId: existing?.ownerId ?? actor.userId,
          createdAt: existing?.createdAt ?? options.createdAt ?? now,
          updatedAt: now,
          archivedAt:
            parsed.archived === undefined
              ? (existing?.archivedAt ?? null)
              : parsed.archived
                ? now
                : null,
        });
        const record = sharing && (!existing || sharingChanged || options.sharing) ? withBackOfficeSharing(saved, sharing) : saved;
        this.db.run(
          "INSERT INTO bo_records VALUES(?,?,?,?) ON CONFLICT(scope,id) DO UPDATE SET data=excluded.data",
          [scope, record.id, record.objectId, JSON.stringify(record)],
        );
        // Tasks and calendar entries are moved to a firm by their own stores, not by the first sync.
        if (scope === "local" && !existing && !PROJECT_CONTENT_TYPES.includes(object.id)) {
          const principal = this.connectedPrincipalKey();
          if (principal) this.db.run("INSERT INTO bo_first_sync(id,principal) VALUES(?,?)", [record.id, principal]);
        }
        this.audit(
          scope,
          actor,
          existing ? "record.update" : "record.create",
          record.id,
          { before: existing, after: record },
        );
        const changedMetadata: NonNullable<BackOfficeChange["changedMetadata"]> = [];
        if (parsed.sourceId !== undefined && parsed.sourceId !== existing?.sourceId)
          changedMetadata.push("sourceId");
        if (sharingChanged) changedMetadata.push("sharing");
        if (parsed.archived !== undefined && parsed.archived !== Boolean(existing?.archivedAt))
          changedMetadata.push("archive");
        this.enqueue(
          scope,
          actor,
          "record",
          revision,
          record,
          Object.keys(parsed.values).filter(id => !existing || existing.values[id] === undefined || canonicalBackOfficeAudit(existing.values[id]) !== canonicalBackOfficeAudit(record.values[id])),
          changedMetadata,
          existing ?? undefined,
        );
        // A new matter gets its project here only in this computer's own directory; a firm's makes it itself.
        const project = scope === "local" && !existing ? backOfficeMatterProject(model, record, matterProjectId(record.id)) : null;
        if (project && !this.raw(scope, project.id)) this.saveRecord(scope, actor, { ...project, create: true, revision: 0 });
        // Until someone opens it (it is on this computer), it follows its matter's name and archive (backOfficeMatterProjectUpdate).
        const automatic = scope === "local" && existing && object.id === "matters" ? this.raw(scope, matterProjectId(record.id)) : null;
        const update = existing && automatic && backOfficeRoleAllows(this.role(scope, automatic, actor, model), "edit") && backOfficeMatterProjectUpdate(model, existing, record, automatic,
          Boolean(this.db.get("SELECT 1 FROM bo_project_records WHERE scope=? AND id=?", [scope, automatic.id])));
        if (automatic && update) this.saveRecord(scope, actor, { id: automatic.id, objectId: automatic.objectId, revision: automatic.revision, ...update });
        return readableBackOfficeRecord(record, object, actor);
      },
      { actor, action: "record.write" },
    );
  }
  previewModel(
    scope: string,
    actor: BackOfficeActor,
    input: unknown,
    revision: number,
  ) {
    if (!actor.model)
      throw new ApiError(
        403,
        "back_office_model",
        "Model administrator permission is required.",
      );
    // A change keeps the model's template (saveModel): only an upgrade brings a built-in type.
    const current = this.model(scope),
      candidate = { ...BackOfficeModelSchema.parse(input), templateVersion: current.templateVersion };
    if (revision !== current.revision)
      conflict("The data model changed while you were editing.");
    const changes = candidate.objects.flatMap((object) => {
      const before = current.objects.find((item) => item.id === object.id);
      if (JSON.stringify(before) === JSON.stringify(object)) return [];
      const records = Number(
        this.db.get(
          "SELECT count(*) AS count FROM bo_records WHERE scope=? AND object_id=?",
          [scope, object.id],
        )?.count ?? 0,
      );
      return [
        {
          object: object.plural,
          action: !before
            ? "Add object"
            : object.archived !== before.archived
              ? object.archived
                ? "Archive object"
                : "Restore object"
              : "Update fields or labels",
          records,
        },
      ];
    });
    const errors: string[] = [];
    try {
      this.requireModelSupport(scope, candidate);
      assertModelChange(current, candidate);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "Check the model.");
    }
    for (const row of this.db.all("SELECT data FROM bo_records WHERE scope=?", [
      scope,
    ])) {
      const record = BackOfficeRecordSchema.parse(JSON.parse(String(row.data))),
        object = candidate.objects.find(
          (object) => object.id === record.objectId,
        );
      if (!object) {
        errors.push("Archive populated objects instead of deleting them.");
        break;
      }
      try {
        validateBackOfficeValues(object, record.values);
      } catch {
        errors.push(
          "Existing values require a migration. Preserve populated fields and fill required values first.",
        );
        break;
      }
    }
    return { changes, valid: !errors.length, errors };
  }
  saveModel(
    scope: string,
    actor: BackOfficeActor,
    input: unknown,
    baseRevision: number,
    /** The type's Settings, "Records from another system" (external.ts): the one place that changes `external`. */
    externalSettings = false,
  ): BackOfficeModel {
    if (!actor.model)
      throw new ApiError(
        403,
        "back_office_model",
        "Only model administrators can change the data model.",
      );
    const parsed = BackOfficeModelSchema.parse(input);
    return this.transaction(
      () => {
        this.requireAccount(scope, actor);
        const current = this.model(scope);
        if (current.revision !== baseRevision)
          conflict(
            "The data model changed while you were editing.",
          );
        // A type sent without its rule keeps it; changing one is for firm admins (in `local`, the user).
        const kept = withKnownAccessRules(current, { ...parsed, templateVersion: current.templateVersion });
        // There a type without `external` is disconnected; elsewhere it keeps it (an older version's save).
        const candidate = externalSettings ? { ...kept, objects: kept.objects.map(({ external: _kept, ...object }) => {
          const external = parsed.objects.find(item => item.id === object.id)?.external;
          return external ? { ...object, external } : object;
        }) } : kept;
        if (!externalSettings) refuseExternalChange(current, candidate);
        if (accessRulesChanged(current, candidate)) refuseAgentAccessChange(actor);
        if (scope !== "local" && !actor.admin && accessRulesChanged(current, candidate))
          throw new ApiError(403, "back_office_access_rule", "Only firm administrators can change who sees new records.");
        if (scope !== "local" && !actor.admin && createProjectsChanged(current, candidate))
          throw new ApiError(403, "back_office_create_projects", "Only firm administrators can change whether new matters get a project.");
        this.requireModelSupport(scope, candidate);
        try {
          assertModelChange(current, candidate);
        } catch (error) {
          throw new ApiError(
            400,
            "back_office_protected",
            error instanceof Error ? error.message : "Check the model.",
          );
        }
        const allRecords = this.db.all(
          "SELECT data FROM bo_records WHERE scope=?",
          [scope],
        );
        for (const row of allRecords) {
          const record = BackOfficeRecordSchema.parse(
            JSON.parse(String(row.data)),
          );
          const object = candidate.objects.find(
            (object) => object.id === record.objectId,
          );
          if (!object)
            throw new ApiError(
              409,
              "back_office_migration",
              "Archive an object instead of deleting records it contains.",
            );
          try {
            validateBackOfficeValues(object, record.values);
          } catch {
            throw new ApiError(
              409,
              "back_office_migration",
              "This model change requires a data migration. Preserve existing field types and values, or fill required fields first.",
            );
          }
        }
        const next = {
          ...candidate,
          templateVersion: current.templateVersion,
          revision: current.revision + 1,
        };
        this.db.run("UPDATE bo_models SET data=? WHERE scope=?", [
          JSON.stringify(next),
          scope,
        ]);
        this.audit(scope, actor, "model.update", "model", {
          before: current,
          after: next,
        });
        this.enqueue(scope, actor, "model", current.revision, next);
        return next;
      },
      { actor, action: "model.update" },
    );
  }
  /**
   * "Apply to existing" in this computer's own directory (the firm does it for its
   * own: firmAccessRule): every record of the type gets what its rule gives a new
   * one, owners kept, or only counted (`apply: false`).
   */
  applyAccessRule(scope: string, actor: BackOfficeActor, objectId: string, apply: boolean) {
    if (scope !== "local") throw new ApiError(409, "back_office_access_rule", "Your firm applies rules to its records.");
    return this.transaction(() => {
      const object = this.model(scope).objects.find(item => item.id === objectId && !item.archived);
      if (!object) throw new ApiError(404, "back_office_object", "The object is unavailable.");
      const sharing = backOfficeNewSharing(object), now = new Date().toISOString();
      const changed = this.db.all("SELECT data FROM bo_records WHERE scope=? AND object_id=?", [scope, objectId])
        .map(row => BackOfficeRecordSchema.parse(JSON.parse(String(row.data))))
        .filter(record => !sameBackOfficeSharing(backOfficeSharing(record), sharing));
      const privateToOthers = changed.filter(record => record.ownerId !== actor.userId && !backOfficeSharing(record).entries.some(entry => entry.kind === "firm")).length;
      if (apply) for (const record of changed) {
        const next = withBackOfficeSharing({ ...record, revision: record.revision + 1, updatedAt: now }, sharing);
        this.db.run("UPDATE bo_records SET data=? WHERE scope=? AND id=?", [JSON.stringify(next), scope, record.id]);
        this.audit(scope, actor, "record.update", record.id, { before: record, after: next });
      }
      return { changed: changed.length, privateToOthers, applied: apply };
    }, { actor, action: "access.apply-rule" });
  }
  views(scope: string): BackOfficeView[] {
    return this.db
      .all("SELECT data FROM bo_views WHERE scope=?", [scope])
      .map((row) => BackOfficeViewSchema.parse(JSON.parse(String(row.data))));
  }
  saveView(scope: string, actor: BackOfficeActor, input: unknown) {
    if (!actor.edit)
      throw new ApiError(403, "back_office_view", "You cannot save views.");
    const patch = z.record(z.string(), z.unknown()).parse(input);
    const expected = patch.expected === undefined ? undefined : BackOfficeViewSchema.nullable().parse(patch.expected);
    return this.transaction(
      () => {
        this.requireAccount(scope, actor);
        const existing = this.views(scope).find(view => view.id === patch.id);
        if (existing && expected === undefined)
          throw new ApiError(428, "back_office_view_base_required", "The original view settings are missing.");
        const comparable = (view?: BackOfficeView | null) => view ? { ...view, filterCriteria: view.filterCriteria ?? null } : null;
        if (canonicalBackOfficeAudit(comparable(existing)) !== canonicalBackOfficeAudit(comparable(expected)))
          throw new ApiError(409, "back_office_view_conflict", "This view changed elsewhere.");
        const view = BackOfficeViewSchema.parse({ ...existing, ...patch });
        try {
          validateBackOfficeView(this.model(scope), view);
        } catch (error) {
          throw new ApiError(400, "back_office_view", error instanceof Error ? error.message : "Check the view settings.");
        }
        this.db.run(
          "INSERT INTO bo_views VALUES(?,?,?) ON CONFLICT(scope,id) DO UPDATE SET data=excluded.data",
          [scope, view.id, JSON.stringify(view)],
        );
        this.enqueue(scope, actor, "view", 0, view);
        this.audit(scope, actor, "view.save", view.id, view);
        return view;
      },
      { actor, action: "view.save" },
    );
  }
  /** A record's plain versions here, oldest first (bo_record_versions). */
  versions(scope: string, id: string) {
    return this.db.all("SELECT * FROM bo_record_versions WHERE scope=? AND id=? ORDER BY version", [scope, id]).map(row => BackOfficeRecordVersionSchema.parse({
      recordId: row.id, version: row.version, recordedAt: row.recorded_at, actor: JSON.parse(String(row.actor)), action: row.action, data: JSON.parse(String(row.data)),
    }));
  }
  /** Whether the record was erased here, or arrived as erased (bo_erasures). */
  isErased(scope: string, id: string) {
    return Boolean(this.db.get("SELECT 1 FROM bo_erasures WHERE scope=? AND id=?", [scope, id]));
  }
  /** Whether a record was erased in any directory on this computer: nothing of it moves between directories (TaskStore, CalendarStore). */
  erasedAnywhere(id: string) {
    return Boolean(this.db.get("SELECT 1 FROM bo_erasures WHERE id=?", [id]));
  }
  /** A review's earlier runs in a directory. */
  runsOf(scope: string, reviewId: string) {
    return this.db.all("SELECT data FROM bo_records WHERE scope=? AND object_id='reviewRuns' AND json_extract(data,'$.values.review')=?", [scope, reviewId])
      .map(row => BackOfficeRecordSchema.parse(JSON.parse(String(row.data))));
  }
  /** What other stores keep of an erased record, removed in the erase's transaction (TaskStore, CalendarStore). */
  onErase(hook: (scope: string, id: string) => void) { this.eraseHooks.push(hook); }
  private eraseHooks: ((scope: string, id: string) => void)[] = [];
  /** Erased stays erased, and a record with content in this computer's signed history is not erased: what remains readable would keep it. */
  private eraseBlocked(scope: string, record: BackOfficeRecord): ApiError | null {
    if (this.isErased(scope, record.id) || (scope !== "local" && record.erased === true))
      return new ApiError(409, "back_office_erased", BACK_OFFICE_ERASED);
    if (backOfficeHistoryMode(this.model(scope), record.objectId) === "signed" || !this.db.get("SELECT 1 FROM bo_history_releases WHERE scope=? AND id=?", [scope, record.id])
        || this.journal.holdsContent(scope, record.id))
      return new ApiError(409, "back_office_erase_signed", "Only a private record without signed history can be erased.");
    return null;
  }
  /**
   * Why `actor` may not erase this record here (docs/back-office.md, "Erase"); null: they may. Its owner erases a
   * private record of a type with versions (`projectShared`: its project shares this content with the firm) that
   * has no content in this computer's signed history; never a project, a task from Intake or a running review, and
   * not yet a folder connection. A review goes with its earlier runs; a note's or review's files go too (project-item-erase.ts). The codes the firm decides on are `back_office_erase`.
   */
  eraseRefusal(scope: string, actor: BackOfficeActor, record: BackOfficeRecord, projectShared: boolean): ApiError | null {
    const blocked = this.eraseBlocked(scope, record);
    if (blocked) return blocked;
    if (record.objectId === "projects")
      return new ApiError(409, "back_office_erase_project", "A project is not erased as a record. Remove the project with Remove project, or choose Leave project.");
    if (!ERASABLE.includes(record.objectId)) return new ApiError(409, "back_office_erase_later", "This item cannot be erased yet.");
    if (record.ownerId !== actor.userId) return new ApiError(403, "back_office_erase", "Only its owner can erase a record.");
    if (record.objectId === "tasks" && record.values.origin === "Intake")
      return new ApiError(409, "back_office_erase", "A task that came in through Intake cannot be erased.");
    if (record.objectId === "reviews" && record.values.status === "Running")
      return new ApiError(409, "back_office_erase_running", "Stop the Tabular Review before erasing it.");
    // A review goes with its earlier runs: one with signed history keeps it from going.
    for (const run of record.objectId === "reviews" ? this.runsOf(scope, record.id) : []) {
      const blocked = this.eraseBlocked(scope, run);
      if (blocked && blocked.code !== "back_office_erased") return blocked;
    }
    if (scope !== "local" && !backOfficePrivateRecord(record, this.model(scope), projectShared))
      return new ApiError(409, "back_office_erase", "Only a private record without signed history can be erased.");
    return null;
  }
  /**
   * Erases a record here (docs/back-office.md, "Erase"): it becomes its tombstone, in `local` this computer's
   * (backOfficeErasedRecord, with a signed `erase:<id>` entry without content), in a firm's directory the firm's,
   * accepted only as the tombstone of this record. What else this computer keeps of it goes (forgetErased).
   */
  erase(scope: string, actor: BackOfficeActor, id: string, tombstone?: unknown): BackOfficeRecord {
    return this.transaction(() => {
      this.requireAccount(scope, actor);
      const record = this.raw(scope, id), object = record && this.model(scope).objects.find(object => object.id === record.objectId);
      if (!record || !object || !this.canRead(scope, record, actor)) throw new ApiError(404, "back_office_record", "The record is unavailable.");
      const blocked = this.eraseBlocked(scope, record);
      if (blocked) throw blocked;
      const at = new Date().toISOString();
      const parsed = tombstone === undefined ? null : BackOfficeRecordSchema.safeParse(tombstone).data;
      if (tombstone !== undefined && (!parsed || parsed.erased !== true || parsed.id !== record.id || parsed.objectId !== record.objectId || !erasedRecord(parsed)))
        throw new ApiError(502, "back_office_erase", "The firm's server answered with another record.");
      const erased = parsed ?? backOfficeErasedRecord(record, at);
      this.db.run("UPDATE bo_records SET data=? WHERE scope=? AND id=?", [JSON.stringify(erased), scope, id]);
      this.forgetErased(scope, id);
      if (scope === "local") this.journal.erased(scope, id, { erasedAt: at, by: this.journal.actor(actor).id });
      return readableBackOfficeRecord(erased, object, actor);
    }, { actor, action: "record.erase" });
  }
  /**
   * In an erase's transaction, or for a tombstone that arrived (erased on another computer): the record is marked
   * erased, and what this computer keeps of it besides goes: files, queued changes, text conflicts, versions but
   * the tombstone's, its place in a rebase and a first sync, and what other stores keep (onErase).
   */
  private forgetErased(scope: string, id: string) {
    this.db.run("DELETE FROM bo_files WHERE scope=? AND json_extract(data,'$.recordId')=?", [scope, id]);
    this.fileCleanupNeeded = true;
    this.db.run("DELETE FROM bo_outbox WHERE scope=? AND json_extract(data,'$.kind')='record' AND json_extract(data,'$.data.id')=?", [scope, id]);
    this.db.run("DELETE FROM bo_text_conflicts WHERE scope=? AND record_id=?", [scope, id]);
    this.db.run("DELETE FROM bo_record_versions WHERE scope=? AND id=? AND version<(SELECT max(version) FROM bo_record_versions WHERE scope=? AND id=?)", [scope, id, scope, id]);
    const key = `"${id}"`;
    this.db.run(`UPDATE bo_rebase SET data=json_remove(data,'$.held.${key}','$.tries.${key}','$.links.${key}') WHERE scope=?`, [scope]);
    if (scope === "local") this.db.run("DELETE FROM bo_first_sync WHERE id=?", [id]);
    this.db.run("DELETE FROM bo_first_sync_project_links WHERE (record_id=? AND (?='local' OR scope=?)) OR (project_id=? AND scope=?)",
      [id, scope, scope, id, scope]);
    this.db.run("INSERT INTO bo_erasures VALUES(?,?)", [scope, id]);
    for (const hook of this.eraseHooks) hook(scope, id);
  }
  history(scope: string, actor: BackOfficeActor, id: string) {
    this.requireAccount(scope, actor);
    if (id !== "model") {
      const record = this.raw(scope, id);
      if (!record || !this.canRead(scope, record, actor))
        throw new ApiError(
          404,
          "back_office_record",
          "The record is unavailable.",
        );
    }
    if (!actor.model) return [];
    return this.journal.history(scope, id);
  }
  pending(scope: string, limit = 100, actor?: BackOfficeActor) {
    if (actor) this.requireAccount(scope, actor);
    return this.db
      .all(
        "SELECT seq,data,error,json_extract(data,'$.selectionBase') AS selection_base FROM bo_outbox WHERE scope=?" + (actor ? " AND json_extract(data,'$.authorKey')=?" : "") + " ORDER BY seq" +
          (limit ? ` LIMIT ${limit}` : ""),
        actor ? [scope, backOfficeAuthorKey(actor)] : [scope],
      )
      .map((row) => ({
        seq: Number(row.seq),
        change: BackOfficeChangeSchema.parse(JSON.parse(String(row.data))),
        error: row.error,
        selectionBase: row.selection_base == null ? undefined : z.array(z.string()).parse(JSON.parse(String(row.selection_base))),
      }));
  }
  syncState(scope: string, actor?: BackOfficeActor) {
    const row = this.db.get("SELECT * FROM bo_sync WHERE scope=?", [scope]);
    const personal = this.pending(scope, 0, actor);
    const blocked = personal.find((entry) => entry.error);
    return {
      enabled: Boolean(row?.enabled),
      cursor: Number(row?.cursor ?? 0),
      error: blocked
        ? String(blocked.error)
        : typeof row?.last_error === "string"
          ? row.last_error
          : null,
      pending: personal.length,
    };
  }
  setSync(scope: string, enabled: boolean) {
    this.db.run(
      "INSERT INTO bo_sync(scope,enabled) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET enabled=excluded.enabled WHERE bo_sync.enabled<>excluded.enabled",
      [scope, enabled ? 1 : 0],
    );
  }
  supportsOrderedListFields(scope: string) {
    if (scope === "local") return true;
    const row = this.db.get("SELECT data FROM bo_replicas WHERE scope=?", [scope]);
    return !!row && ReplicaBindingSchema.parse(JSON.parse(String(row.data))).orderedListFields === true;
  }
  requireOrderedListFields(scope: string) {
    if (!this.supportsOrderedListFields(scope))
      throw new ApiError(409, "back_office_list_fields", "Update the firm platform and sync before using ordered list fields.");
  }
  requireModelSupport(scope: string, model: BackOfficeModel) {
    if (hasOrderedListFields(model))
      this.requireOrderedListFields(scope);
  }
  directoryPosition(scope: string, actor: BackOfficeActor): DirectoryPosition | null {
    this.requireAccount(scope, actor);
    const row = this.db.get("SELECT data FROM bo_replicas WHERE scope=?", [scope]);
    if (!row) return null;
    const binding = ReplicaBindingSchema.parse(JSON.parse(String(row.data)));
    return binding.principalKey === backOfficeAuthorKey(actor) && binding.replicaId === actor.replicaId ? binding.position ?? null : null;
  }
  /** Protocol 2: the containers this computer holds for the signed-in user, as the firm last gave them; null before its first protocol 2 sync. */
  heldContainers(scope: string, actor: BackOfficeActor): BackOfficeHeld | null {
    const row = this.db.get("SELECT data FROM bo_replicas WHERE scope=?", [scope]);
    const binding = row ? ReplicaBindingSchema.parse(JSON.parse(String(row.data))) : null;
    return binding?.principalKey === backOfficeAuthorKey(actor) && (!actor.replicaId || binding.replicaId === actor.replicaId) ? binding.held ?? null : null;
  }
  /** Whether this firm's directory reads billing online: the firm echoed it and the held billing copies are gone. */
  billingOnline(scope: string) {
    const row = scope === "local" ? undefined : this.db.get("SELECT data FROM bo_replicas WHERE scope=?", [scope]);
    return !!row && ReplicaBindingSchema.parse(JSON.parse(String(row.data))).billingOnline === true;
  }
  /** A held copy this computer no longer keeps (billing read online): with its text conflicts and its place in a rebase. */
  private dropHeld(scope: string, id: string) {
    this.heldAt.delete(`${scope}\n${id}`);
    this.db.run("DELETE FROM bo_records WHERE scope=? AND id=?", [scope, id]);
    this.db.run("DELETE FROM bo_text_conflicts WHERE scope=? AND record_id=?", [scope, id]);
    const key = `"${id}"`;
    this.db.run(`UPDATE bo_rebase SET data=json_remove(data,'$.held.${key}','$.tries.${key}','$.links.${key}') WHERE scope=?`, [scope]);
  }
  /** Whether a change of a billing type waits to be sent. */
  billingWaiting(scope: string) {
    return Boolean(this.db.get("SELECT 1 FROM bo_outbox WHERE scope=? AND json_extract(data,'$.kind')='record' AND json_extract(data,'$.data.objectId') IN (SELECT value FROM json_each(?)) LIMIT 1",
      [scope, JSON.stringify(ONLINE_BILLING_OBJECTS)]));
  }
  /** The record ids of billing changes waiting to be sent: their copies stay held while billing is read online. */
  billingWaitingIds(scope: string) {
    return new Set(this.db.all("SELECT json_extract(data,'$.data.id') AS id FROM bo_outbox WHERE scope=? AND json_extract(data,'$.kind')='record' AND json_extract(data,'$.data.objectId') IN (SELECT value FROM json_each(?))",
      [scope, JSON.stringify(ONLINE_BILLING_OBJECTS)]).map(row => String(row.id)));
  }
  /**
   * Read online: the held billing copies this computer still needs, those of billingWaitingIds and those a change of
   * another record waiting to be sent links to.
   */
  billingNeededIds(scope: string) {
    const needed = this.billingWaitingIds(scope);
    for (const row of this.db.all("SELECT json_extract(data,'$.data.values') AS vals FROM bo_outbox WHERE scope=? AND json_extract(data,'$.kind')='record'", [scope])) {
      const values = z.record(z.string(), z.unknown()).safeParse(typeof row.vals === "string" ? JSON.parse(row.vals) : null);
      if (values.success) for (const value of Object.values(values.data)) for (const id of backOfficeRelationIds(value)) needed.add(id);
    }
    return needed;
  }
  /** Read online: the held billing copies to drop now, all but the member's own time and those still needed (billingNeededIds). */
  private releasableBilling(scope: string, actor: BackOfficeActor, spare: ReadonlySet<string> = new Set()) {
    const needed = this.billingNeededIds(scope);
    return this.db.all("SELECT data FROM bo_records WHERE scope=? AND object_id IN (SELECT value FROM json_each(?))", [scope, JSON.stringify(ONLINE_BILLING_OBJECTS)])
      .map(row => BackOfficeRecordSchema.parse(JSON.parse(String(row.data))))
      .filter(record => !needed.has(record.id) && !spare.has(record.id) && !keptBillingRecord(scope, actor.userId, record) && !this.heldForRequest(scope, record.id));
  }
  /**
   * Read online, held billing copies a request still needs. A hold is numbered (holdSeq) and pinned to the request that
   * took it (its actor) until the request ends (releaseBilling); a round (beginBillingRound) lets go only copies held
   * before it began and pinned by no request.
   */
  private holdSeq = 0;
  private heldAt = new Map<string, number>();
  private roundFrom = new Map<string, number>();
  private pins = new Map<BackOfficeActor, Set<string>>();
  pinBilling(scope: string, holder: BackOfficeActor, ids: readonly string[]) {
    const at = ++this.holdSeq, pinned = this.pins.get(holder) ?? new Set<string>();
    for (const id of ids) {
      this.heldAt.set(`${scope}\n${id}`, at);
      pinned.add(`${scope}\n${id}`);
    }
    this.pins.set(holder, pinned);
  }
  releaseBilling(holder: BackOfficeActor) { this.pins.delete(holder); }
  beginBillingRound(scope: string) { this.roundFrom.set(scope, ++this.holdSeq); }
  private heldForRequest(scope: string, id: string) {
    const key = `${scope}\n${id}`;
    for (const pinned of this.pins.values()) if (pinned.has(key)) return true;
    return (this.heldAt.get(key) ?? 0) > (this.roundFrom.get(scope) ?? Infinity);
  }
  /** Copies retired because access to records was reduced (revocations), by scope: a request that read meanwhile reads again. */
  private revocationCount = new Map<string, number>();
  /** Per replica started here (retireCache): the revocations before it. */
  private replicaRevocations = new Map<string, number>();
  /** Per replica started here: the one it replaced, and whether access was reduced then. */
  private replicaParents = new Map<string, { from: string; revocation: boolean }>();
  /** At sign-out (suspendTeam): nothing of the account's copies and requests stays in memory. */
  private forgetReplicaHistory() {
    this.replicaRevocations.clear();
    this.replicaParents.clear();
    this.revocationCount.clear();
    this.pins.clear();
    this.heldAt.clear();
    this.roundFrom.clear();
  }
  /** How many replicas the succession maps hold, and how many requests hold pins (tests). */
  replicaHistorySize() { return { revocations: this.replicaRevocations.size, parents: this.replicaParents.size, pins: this.pins.size }; }
  /** Whether `current` follows `earlier` only through copies started anew to let billing copies go (no revocation). */
  private releasedOnlySince(current: string | null, earlier: string) {
    for (let at = current, steps = 0; at && steps <= REPLICA_HISTORY; steps++) {
      if (at === earlier) return true;
      const parent = this.replicaParents.get(at);
      if (!parent || parent.revocation) return false;
      at = parent.from;
    }
    return false;
  }
  revocations(scope: string) { return this.revocationCount.get(scope) ?? 0; }
  /**
   * Whether access to records was reduced after a request read from its copy: `replicaId` the copy it read last (a
   * request that syncs adopts the copy its own round starts), `before` the revocations when it began.
   */
  revokedSince(scope: string, replicaId: string | undefined, before: number) {
    return this.revocations(scope) > (replicaId ? this.replicaRevocations.get(replicaId) ?? before : before);
  }
  /**
   * Read online: billing records fetched from the firm to be written here (billing-reads.ts, holdBilling) are held as the
   * firm sent them, so the normal save path writes them. Each stays while a change of it waits, and goes at the first agreeing
   * read after (receive). A record already held is kept as it is.
   */
  holdBilling(scope: string, actor: BackOfficeActor, records: readonly BackOfficeRecord[]) {
    if (!this.billingOnline(scope)) return;
    this.pinBilling(scope, actor, records.filter(record => ONLINE_BILLING_OBJECTS.includes(record.objectId)).map(record => record.id));
    const fresh = records.filter(record => ONLINE_BILLING_OBJECTS.includes(record.objectId) && !this.raw(scope, record.id));
    if (!fresh.length) return;
    this.transaction(() => {
      this.requireAccount(scope, actor);
      for (const record of fresh) if (!this.raw(scope, record.id))
        this.db.run("INSERT INTO bo_records VALUES(?,?,?,?)", [scope, record.id, record.objectId, JSON.stringify(BackOfficeRecordSchema.parse(record))]);
    }, { actor, action: "sync.holdBilling" });
  }
  /** The clock of the switch (tests set it). */
  now = () => Date.now();
  /** The state a complete read's echo asks for, if it may change now: none when the pages disagree, it is the state already, or the last change is younger than BILLING_SWITCH_MS (and not more than a minute ahead). */
  private billingSwitch(scope: string, echo: BillingEcho) {
    const bound = scope === "local" ? undefined : this.db.get("SELECT data FROM bo_replicas WHERE scope=?", [scope]);
    const binding = bound ? ReplicaBindingSchema.parse(JSON.parse(String(bound.data))) : null;
    if (!binding || echo === "mixed" || (echo === "on") === (binding.billingOnline === true)) return null;
    // A change more than a minute ahead of the clock (the clock was set back) counts as old.
    const since = binding.billingSwitchedAt === undefined ? Infinity : this.now() - binding.billingSwitchedAt;
    if (since < BILLING_SWITCH_MS && since >= -60_000) return null;
    return { binding, online: echo === "on" };
  }
  /** Whether a read with this echo changes the state (switchBilling would). */
  billingSwitchDue(scope: string, echo: BillingEcho) { return this.billingSwitch(scope, echo) !== null; }
  /**
   * At the end of a complete read: billing read online starts (every page echoed it) or ends (none did), at most once in
   * BILLING_SWITCH_MS. Starting drops the held billing copies (invoices, billing items, fee agreements, other people's time
   * entries) but those with a change waiting to be sent; ending keeps everything and reads every container from the start.
   * Either way every container is read again, so exactly what the firm sends stays. True: the state changed.
   */
  switchBilling(scope: string, actor: BackOfficeActor, echo: BillingEcho) {
    if (!this.billingSwitchDue(scope, echo)) return false;
    return this.transaction(() => {
      this.requireAccount(scope, actor);
      const due = this.billingSwitch(scope, echo);
      if (!due) return false;
      const { binding, online } = due;
      if (!online) {
        this.db.run("UPDATE bo_replicas SET data=? WHERE scope=?", [JSON.stringify({ ...binding, billingOnline: undefined, billingSwitchedAt: this.now(), position: undefined, held: undefined }), scope]);
        return true;
      }
      // The member's own time stays, and what a change waiting to be sent needs; the fresh read (every container again) follows.
      const gone = this.releasableBilling(scope, actor);
      for (const record of gone) this.dropHeld(scope, record.id);
      this.db.run("UPDATE bo_replicas SET data=? WHERE scope=?", [JSON.stringify({ ...binding, billingOnline: true, billingSwitchedAt: this.now(), held: undefined }), scope]);
      if (gone.length) this.retireCache(scope, actor, false);
      return true;
    }, { actor, action: "sync.billingOnline" });
  }
  acknowledgeUploads(scope: string, actor: BackOfficeActor, accepted: string[]) {
    this.transaction(() => {
      this.requireAccount(scope, actor);
      for (const id of accepted) {
        this.db.run("UPDATE bo_first_sync SET confirmed=1,operation=NULL WHERE operation=? AND principal=?", [id, backOfficeAuthorKey(actor)]);
        this.db.run("DELETE FROM bo_outbox WHERE scope=? AND id=? AND json_extract(data,'$.authorKey')=?", [scope, id, backOfficeAuthorKey(actor)]);
      }
    });
  }
  /**
   * Whether a whole listing the sync round just asked for is from before what this computer holds:
   * the firm's server went back (a restored backup). Its round then rebases instead of refusing it.
   */
  isBehind(scope: string, cursor: number, incremental: boolean): boolean {
    return !incremental && cursor < Number(this.db.get("SELECT cursor FROM bo_sync WHERE scope=?", [scope])?.cursor ?? 0);
  }
  rebaseState(scope: string): Rebase | null {
    const row = this.db.get("SELECT data FROM bo_rebase WHERE scope=?", [scope]);
    return row ? RebaseSchema.parse(JSON.parse(String(row.data))) : null;
  }
  /**
   * Another copy of the firm's data answers from now on: the next listing is read whole, and
   * what it lacks of this computer's copy is kept and put back instead of deleted.
   */
  startRebase(scope: string) {
    this.transaction(() => {
      if (!this.rebaseState(scope)) {
        const row = this.db.get("SELECT data FROM bo_models WHERE scope=?", [scope]);
        const rebase: Rebase = { model: row ? BackOfficeModelSchema.parse(JSON.parse(String(row.data))) : undefined, held: {}, tries: {}, links: {} };
        this.db.run("INSERT INTO bo_rebase VALUES(?,?)", [scope, JSON.stringify(rebase)]);
      }
      this.db.run("UPDATE bo_sync SET cursor=0 WHERE scope=?", [scope]);
      const binding = this.db.get("SELECT data FROM bo_replicas WHERE scope=?", [scope]);
      if (binding) {
        const previous = ReplicaBindingSchema.parse(JSON.parse(String(binding.data)));
        this.db.run("UPDATE bo_replicas SET data=? WHERE scope=?", [JSON.stringify({ ...previous, position: undefined, held: undefined }), scope]);
      }
    });
  }
  /** Queues what the firm's server lacks of a rebase: the firm model first, then each kept record it fits. */
  private putBack(scope: string, actor: BackOfficeActor, rebase: Rebase, serverModel: BackOfficeModel) {
    if (rebase.model && !rebase.modelOp && actor.model)
      rebase.modelOp = this.enqueue(scope, actor, "model", serverModel.revision, { ...rebase.model, revision: serverModel.revision });
    if (!actor.edit) return;
    const ready = new Map<string, BackOfficeRecord>();
    // Read online, this computer is not the firm's billing backup: a copy merely held (one a round in flight still
    // spares, say) does not go back; the member's own time and what a waiting change needs do.
    const online = this.billingOnline(scope), needed = online ? this.billingNeededIds(scope) : new Set<string>();
    for (const [id, op] of Object.entries(rebase.held)) {
      if (op) continue;
      const record = this.raw(scope, id);
      const object = record && serverModel.objects.find(candidate => candidate.id === record.objectId);
      if (!record || !object || isInternalBackOfficeObject(record.objectId, serverModel) || (BILLING_OBJECTS.includes(record.objectId) && !actor.finance)) continue;
      if (online && ONLINE_BILLING_OBJECTS.includes(record.objectId) && !needed.has(id) && !keptBillingRecord(scope, actor.userId, record)) continue;
      if (!Object.keys(record.values).every(field => object.fields.some(candidate => candidate.id === field))) continue;
      ready.set(id, record);
    }
    // The server takes a record only when the records it links to are there, in the order sent:
    // what is linked to goes first. A record still waiting for one that is not sent yet waits too.
    const waitingFor = (record: BackOfficeRecord) => serverModel.objects.find(object => object.id === record.objectId)!.fields
      .filter(field => field.type === "relation")
      .filter(field => [record.values[field.id]].flat().some(target => typeof target === "string" && target !== record.id && rebase.held[target] === null))
      .map(field => field.id);
    const send = (id: string, record: BackOfficeRecord, without: string[]) => {
      const values = Object.fromEntries(Object.entries(record.values).filter(([field]) => !without.includes(field)));
      // The copy kept here already holds this computer's unsent edits; they go with it.
      this.db.run("DELETE FROM bo_outbox WHERE scope=? AND json_extract(data,'$.kind')='record' AND json_extract(data,'$.data.id')=? AND json_extract(data,'$.authorKey')=?", [scope, id, backOfficeAuthorKey(actor)]);
      // Of the firm's model as it is now: one kept here may be newer, and goes back first.
      rebase.held[id] = this.enqueue(scope, actor, "record", 0, { ...record, values, revision: 1, schemaRevision: serverModel.revision }, Object.keys(values), [], undefined, serverModel.revision) ?? null;
      if (without.length) rebase.links[id] = without;
      ready.delete(id);
    };
    while (ready.size) {
      const next = [...ready].filter(([, record]) => !waitingFor(record).length);
      for (const [id, record] of next) send(id, record, []);
      if (next.length) continue;
      // Only records linking to each other are left: one goes without those links, which follow once it is there.
      const [id, record] = [...ready][0];
      send(id, record, waitingFor(record));
    }
  }
  /**
   * Applies a sync answer. Protocol 1: a whole listing, or (`incremental`) what changed since `position`.
   * Protocol 2 (`containers`, the records in `inbox`): its records and removals, the containers read from
   * the start replaced, those no longer held dropped; a read from nothing (`full`) is a whole listing.
   */
  receive(scope: string, snapshot: BackOfficeSnapshot, actor: BackOfficeActor, position?: DirectoryPosition, incremental = false, inbox?: SyncInbox, containers?: BackOfficeContainerUpdate) {
    if (containers) incremental = !containers.full;
    const before = this.restrictionState(scope, actor);
    const localized = incremental && before.signature === this.lastRestricted?.signature;
    const replicaId = this.transaction(() => {
      this.requireAccount(scope, actor);
      const cursor = Number(this.db.get("SELECT cursor FROM bo_sync WHERE scope=?", [scope])?.cursor ?? 0);
      if (snapshot.cursor < cursor)
        throw new ApiError(409, "back_office_snapshot_stale", "A newer team snapshot is already stored.");
      const rebase = this.rebaseState(scope);
      // A model admin keeps the firm model the server lacks until the server has it again.
      const keepModel = Boolean(rebase?.model && !incremental && actor.model && !modelCovers(snapshot.model, rebase.model));
      if (rebase?.model && !keepModel && modelCovers(snapshot.model, rebase.model)) {
        if (rebase.modelOp) this.db.run("DELETE FROM bo_outbox WHERE scope=? AND id=?", [scope, rebase.modelOp]);
        rebase.model = undefined;
        rebase.modelOp = undefined;
      }
      const previousModel = this.db.get("SELECT data FROM bo_models WHERE scope=?", [scope]);
      let revoked = Boolean(previousModel && canonicalBackOfficeAudit(BackOfficeModelSchema.parse(JSON.parse(String(previousModel.data)))) !== canonicalBackOfficeAudit(snapshot.model));
      // Billing copies let go (read online): the copy starts anew, but nobody's access was reduced.
      let released = false;
      const withdrawnOwn = new Set<string>();
      const settledIds = new Set<string>();
      if (incremental || containers) for (const id of [...snapshot.accepted, ...snapshot.conflicts.map(item => item.id)]) {
        const entry=this.db.get("SELECT json_extract(data,'$.data.id') AS record FROM bo_outbox WHERE scope=? AND id=? AND json_extract(data,'$.kind')='record' AND json_extract(data,'$.authorKey')=?",
          [scope,id,backOfficeAuthorKey(actor)]);
        if (entry?.record) settledIds.add(String(entry.record));
      }
      this.acknowledgeUploads(scope, actor, snapshot.accepted);
      const dropped = new Set<string>();
      for (const conflict of snapshot.conflicts) {
        const params = [scope, conflict.id, backOfficeAuthorKey(actor)];
        const where = " WHERE scope=? AND id=? AND json_extract(data,'$.authorKey')=?";
        const row = this.db.get("SELECT data,json_extract(data,'$.editBase') AS base FROM bo_outbox" + where, params);
        // The record was erased (at the firm, from any computer), of a type that can be: the change never goes again, and
        // before its mark is here (or for a record this member cannot read) it is erased here as the mark would erase it.
        // Any other type's change answered so is an ordinary conflict.
        const refused = row && conflict.message === BACK_OFFICE_ERASED ? recordOf(row.data) : undefined;
        if (refused && ERASABLE.includes(refused.objectId) && backOfficeHistoryMode(this.model(scope), refused.objectId) !== "signed") {
          this.db.run("DELETE FROM bo_outbox" + where, params);
          dropped.add(conflict.id);
          if (!this.isErased(scope, refused.id)) {
            const erased = backOfficeErasedRecord(this.raw(scope, refused.id) ?? refused, new Date().toISOString());
            this.db.run("INSERT INTO bo_records VALUES(?,?,?,?) ON CONFLICT(scope,id) DO UPDATE SET data=excluded.data", [scope, erased.id, erased.objectId, JSON.stringify(erased)]);
            this.forgetErased(scope, erased.id);
          }
          continue;
        }
        // Project records (and tasks and calendar entries) are edited without the edit role too.
        if (row && typeof row.base === "string" && (actor.edit || MEMBER_WRITTEN.includes(recordObjectOf(row.data) ?? ""))) {
          const change = BackOfficeChangeSchema.parse(JSON.parse(String(row.data)));
          const draft = BackOfficeRecordSchema.parse(change.data);
          const found = inbox ? inbox.get(draft.id) : snapshot.records.find(record => record.id === draft.id);
          const remote = found?.objectId === draft.objectId ? found : undefined;
          const fieldBase = storedFieldBase(JSON.parse(String(row.data)));
          // A task merges field by field: what is left goes again on the firm's revision, nothing left drops it.
          if (remote && fieldBase && remote.revision > change.baseRevision) {
            const merged = mergeFieldByField(change, draft, fieldBase, remote);
            for (const text of merged.conflicts)
              this.db.run("INSERT INTO bo_text_conflicts VALUES(?,?,?,?) ON CONFLICT(scope,record_id,field_id) DO UPDATE SET data=excluded.data",
                [scope, text.recordId, text.fieldId, JSON.stringify({ mine: text.mine, theirs: text.theirs, base: text.base })]);
            const fields = Object.keys(merged.values);
            if (!fields.length && !merged.archive) {
              this.db.run("DELETE FROM bo_outbox" + where, params);
              dropped.add(conflict.id);
              continue;
            }
            this.db.run("UPDATE bo_outbox SET data=?,error=NULL" + where, [JSON.stringify({
              ...change, baseRevision: remote.revision, changedFields: fields, changedMetadata: merged.archive ? ["archive"] : [],
              editBase: editBaseDigest(remote, fields), ...fieldMergeBase(remote, fields),
              data: { ...draft, values: merged.values, revision: remote.revision + 1, archivedAt: merged.archive ? draft.archivedAt : remote.archivedAt },
            }), ...params]);
            continue;
          }
          const base = z.object({ selectionBase: z.array(z.string()).optional() }).parse(JSON.parse(String(row.data))).selectionBase;
          const field = remote && base && !remote.archivedAt && !draft.archivedAt && selectionField(snapshot.model, remote, change.changedFields);
          const desired = field ? selectionIds(draft.values[field]) : undefined;
          const current = field && remote ? selectionIds(remote.values[field]) : undefined;
          const selection = base && desired && current ? mergeSelection(base, desired, current) : undefined;
          if (remote && remote.revision > change.baseRevision && change.changedFields &&
              (selection || editBaseDigest(remote, change.changedFields) === row.base ||
                (change.changedMetadata?.includes("archive") && !change.changedFields.length && Boolean(draft.archivedAt) === Boolean(remote.archivedAt)))) {
            // Only a rejected operation is rebased. Accepted operation IDs stay immutable.
            const archiveTime = remote.archivedAt && draft.archivedAt ? remote.archivedAt : draft.archivedAt;
            this.db.run("UPDATE bo_outbox SET data=?,error=NULL" + where, [JSON.stringify({
              ...change, baseRevision: remote.revision, editBase: editBaseDigest(remote, change.changedFields),
              selectionBase: selection && current?.map(memberHash),
              data: { ...draft, values: field && selection ? { ...draft.values, [field]: selection } : draft.values, revision: remote.revision + 1, archivedAt: archiveTime },
            }), ...params]);
            continue;
          }
        }
        // Sent before a rebase put the firm model back: it waits for that model (firstSyncBatch), unrefused.
        if (row && rebase && recordSchemaRevision(row.data) > snapshot.model.revision) continue;
        if (row && this.settledByFirm(row.data, inbox, snapshot)) {
          this.db.run("DELETE FROM bo_outbox" + where, params);
          dropped.add(conflict.id);
          continue;
        }
        this.db.run("UPDATE bo_outbox SET error=?" + where, [conflict.message, ...params]);
      }
      const pending = this.pending(scope, 0, actor);
      if (!keepModel) this.db.run(
          "INSERT INTO bo_models VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET data=excluded.data WHERE bo_models.data<>excluded.data",
          [scope, JSON.stringify(snapshot.model)],
        );
      const newDrafts = new Set(
        pending.flatMap((entry) =>
          entry.change.kind === "record" &&
          entry.change.baseRevision === 0 &&
          !entry.error
            ? [BackOfficeRecordSchema.parse(entry.change.data).id]
            : [],
        ),
      );
      const incomingIds = new Set(snapshot.records.map(record => record.id));
      const missing = containers ? this.containersMissing(scope, containers, settledIds, inbox)
        : incremental
        ? [...settledIds].filter(id => !(inbox ? inbox.get(id) : incomingIds.has(id))).map(id => ({id}))
        : inbox ? inbox.missing(this.db,scope) : this.db.all("SELECT id FROM bo_records WHERE scope=?", [scope]).filter(row => !incomingIds.has(String(row.id)));
      // Billing read online (switchBilling): a billing change waiting to be sent keeps its copy. A read that does not
      // agree with the state (its pages disagree, or the state may not change yet) deletes no billing record.
      const replica = this.db.get("SELECT data FROM bo_replicas WHERE scope=?", [scope]);
      const readsOnline = replica ? ReplicaBindingSchema.parse(JSON.parse(String(replica.data))).billingOnline === true : false;
      const echo = containers?.billingEcho ?? "off";
      const waiting = readsOnline || echo !== "off" ? this.billingWaitingIds(scope) : new Set<string>();
      const keepBilling = readsOnline ? echo !== "on" : echo !== "off";
      const billingKinds = new Set(ONLINE_BILLING_OBJECTS);
      for (const row of missing) {
        const id = String(row.id);
        if (newDrafts.has(id) || waiting.has(id)) continue;
        const stored = this.db.get("SELECT object_id FROM bo_records WHERE scope=? AND id=?", [scope, id]);
        // Listed as removed but never here: nothing goes, nobody's access changes.
        if (!stored) continue;
        const kind = String(stored.object_id);
        if (keepBilling && billingKinds.has(kind)) continue;
        const gone = this.raw(scope, id);
        // Lacking from another copy of the firm's data is not deleted: it is kept and put back.
        if (rebase && (!incremental || id in rebase.held)) {
          rebase.held[id] ??= null;
          continue;
        }
        // Read online, a billing copy merely held going takes no one's access away; one kept by rule (the member's own
        // time) or one a request is using (pinned) the firm took away: a revocation.
        if (readsOnline && billingKinds.has(kind) && gone && !keptBillingRecord(scope, actor.userId, gone) && !this.heldForRequest(scope, id)) released = true;
        else revoked = true;
        this.db.run("DELETE FROM bo_records WHERE scope=? AND id=?", [scope, id]);
      }
      const changedIds: string[] = [], withdrawn = new Set<string>(), skipped: string[] = [];
      for (const incoming of inbox ? inbox.records() : snapshot.records) {
        // Read online, billing stays at the firm: but the member's own time and copies with a change waiting. An echoed read
        // stores every time entry it carries (one a colleague recorded for them included); those not the member's own go
        // at the end of the round (releasableBilling). A read that does not echo stores only their own.
        if (readsOnline && billingKinds.has(incoming.objectId) && !waiting.has(incoming.id) &&
            (incoming.objectId !== "timeEntries" || (echo !== "on" && !ownTimeEntry(actor.userId, incoming)))) continue;
        const previous = this.raw(scope, incoming.id);
        // Kept by rule until this read (the member's own time) and no longer: if it goes below, the firm took it away.
        if (readsOnline && previous && keptBillingRecord(scope, actor.userId, previous) && !keptBillingRecord(scope, actor.userId, incoming)) withdrawnOwn.add(incoming.id);
        // A record keeps its type: one of another type under an id held here is not taken, and the rest still is.
        const held = previous?.objectId ?? this.db.get("SELECT object_id FROM bo_history_releases WHERE scope=? AND id=?", [scope, incoming.id])?.object_id;
        if (held !== undefined && held !== incoming.objectId) {
          skipped.push(incoming.id);
          continue;
        }
        // Erased stays erased. A record the firm marks erased (on another computer) is taken as its tombstone, without this computer's queued changes.
        const tombstone = backOfficeHistoryMode(snapshot.model, incoming.objectId) !== "signed" && incoming.erased === true;
        const { erased: _mark, ...unmarked } = incoming;
        const record = tombstone ? incoming : unmarked;
        if (!tombstone && this.isErased(scope, record.id)) continue;
        if (rebase && record.id in rebase.held) {
          // The server has it again (put back from here or by a colleague): a queued copy is not needed.
          const op = rebase.held[record.id];
          if (op) this.db.run("DELETE FROM bo_outbox WHERE scope=? AND id=? AND json_extract(data,'$.authorKey')=?", [scope, op, backOfficeAuthorKey(actor)]);
          if (op) withdrawn.add(op);
          delete rebase.held[record.id];
          // It went without links to records sent after it: they follow now, as an edit.
          const links = rebase.links[record.id]?.filter(field => previous && previous.values[field] !== undefined && record.values[field] === undefined);
          delete rebase.links[record.id];
          if (links?.length && previous && actor.edit) {
            this.enqueue(scope, actor, "record", record.revision, { ...record, values: { ...record.values, ...Object.fromEntries(links.map(field => [field, previous.values[field]])) }, revision: record.revision + 1 }, links, [], record);
          }
        }
        // Written there after this computer's copy (put back by another computer): the server's is taken.
        if (rebase && !incremental && previous && previous.revision > record.revision && previous.objectId === record.objectId && !(record.updatedAt > previous.updatedAt)) {
          // The server went back to an older version: this computer's newer one stays and goes back.
          // Put back with the same values: the server's copy is taken.
          const fields = Object.keys(previous.values).filter(id => JSON.stringify(previous.values[id]) !== JSON.stringify(record.values[id]));
          if (fields.length || previous.archivedAt !== record.archivedAt) {
            if (actor.edit && fields.length && !pending.some(entry => entry.change.kind === "record" && BackOfficeRecordSchema.parse(entry.change.data).id === record.id))
              this.enqueue(scope, actor, "record", record.revision, { ...previous, revision: record.revision + 1 }, fields, [], record);
            continue;
          }
        }
        let projected = tombstone ? { ...record, values: backOfficeErasedRecord(record, record.updatedAt).values, archivedAt: record.archivedAt ?? record.updatedAt } : record;
        const object = snapshot.model.objects.find(object => object.id === record.objectId);
        for (const queued of tombstone ? [] : pending) {
          if (queued.change.kind !== "record" || queued.error || !object || withdrawn.has(queued.change.id)) continue;
          const draft = BackOfficeRecordSchema.parse(queued.change.data);
          if (draft.id !== record.id) continue;
          const authored = new Set(queued.change.changedFields ?? []);
          const values = readableBackOfficeRecord({ ...record, values: Object.fromEntries(Object.entries(draft.values).filter(([id]) => authored.has(id))) }, object, actor).values;
          const field = queued.selectionBase && selectionField(snapshot.model, record, queued.change.changedFields);
          if (field && queued.selectionBase && Object.hasOwn(values, field)) {
            const current = selectionIds(projected.values[field]), desired = selectionIds(values[field]);
            if (current && desired) values[field] = mergeSelection(queued.selectionBase, desired, current);
          }
          const metadata = queued.change.changedMetadata;
          projected = { ...projected, values: { ...projected.values, ...values },
            revision: Math.max(projected.revision, draft.revision),
            updatedAt: draft.updatedAt,
            sourceId: metadata?.includes("sourceId") ? draft.sourceId : projected.sourceId,
            access: metadata?.includes("sharing") ? draft.access : projected.access,
            members: metadata?.includes("sharing") ? draft.members : projected.members,
            sharing: metadata?.includes("sharing") ? draft.sharing : projected.sharing,
            archivedAt: metadata?.includes("archive") ? draft.archivedAt : projected.archivedAt,
          };
        }
        // An unsent field can be absent from the platform snapshot but still
        // present in the authorized projection. That is not an access change.
        if (previous && (Object.keys(previous.values).some(id => !(id in projected.values)) ||
            previous.fieldPreviews?.some(field => !projected.fieldPreviews?.some(next => next.id === field.id)) ||
            previous.access !== record.access || previous.ownerId !== record.ownerId || canonicalBackOfficeAudit(previous.members) !== canonicalBackOfficeAudit(record.members) ||
            !sameBackOfficeSharing(backOfficeSharing(previous), backOfficeSharing(record)))) revoked = true;
        if (previous && JSON.stringify(previous) === JSON.stringify(projected)) continue;
        if (incremental) changedIds.push(record.id);
        this.db.run(
          "INSERT INTO bo_records VALUES(?,?,?,?) ON CONFLICT(scope,id) DO UPDATE SET data=excluded.data",
          [scope, record.id, record.objectId, JSON.stringify(projected)],
        );
        if (tombstone && !this.isErased(scope, record.id)) this.forgetErased(scope, record.id);
      }
      // Read online, an agreeing read confirms the firm has what was written here: every held billing copy goes, a
      // colleague's time entry included, but the member's own time and what a change waiting to be sent needs.
      if (readsOnline && echo === "on") {
        const stale = this.releasableBilling(scope, actor, newDrafts);
        for (const record of stale) this.dropHeld(scope, record.id);
        if (stale.some(record => withdrawnOwn.has(record.id))) revoked = true;
        else if (stale.length) released = true;
      }
      if (!pending.some(entry => entry.change.kind === "view")) {
        const kept = new Set(snapshot.views.map(view => view.id));
        for (const row of this.db.all("SELECT id FROM bo_views WHERE scope=?", [scope])) {
          if (!kept.has(String(row.id))) this.db.run("DELETE FROM bo_views WHERE scope=? AND id=?", [scope, String(row.id)]);
        }
        for (const view of snapshot.views) {
          this.db.run(
            "INSERT INTO bo_views VALUES(?,?,?) ON CONFLICT(scope,id) DO UPDATE SET data=excluded.data WHERE bo_views.data<>excluded.data",
            [scope, view.id, JSON.stringify(view)],
          );
        }
      }
      if (rebase) {
        // A put-back the server refused (a record it links to was not there yet) goes again, after it.
        for (const [id, op] of Object.entries(rebase.held)) {
          if (!op || (rebase.tries[id] ?? 0) >= PUT_BACK_TRIES) continue;
          if (!this.db.get("SELECT 1 FROM bo_outbox WHERE scope=? AND id=? AND error IS NOT NULL", [scope, op])) continue;
          this.db.run("DELETE FROM bo_outbox WHERE scope=? AND id=?", [scope, op]);
          rebase.held[id] = null;
          rebase.tries[id] = (rebase.tries[id] ?? 0) + 1;
        }
        this.putBack(scope, actor, rebase, keepModel ? snapshot.model : this.model(scope));
        if (!rebase.model && !Object.keys(rebase.held).length) this.db.run("DELETE FROM bo_rebase WHERE scope=?", [scope]);
        else this.db.run("UPDATE bo_rebase SET data=? WHERE scope=?", [JSON.stringify(rebase), scope]);
      }
      const open = Boolean(rebase && (rebase.model || Object.keys(rebase.held).length));
      this.db.run(
        "INSERT INTO bo_sync(scope,cursor,enabled,last_error) VALUES(?,?,1,?) ON CONFLICT(scope) DO UPDATE SET cursor=excluded.cursor,last_error=excluded.last_error WHERE bo_sync.cursor<>excluded.cursor OR bo_sync.enabled<>1 OR bo_sync.last_error IS NOT excluded.last_error",
        [scope, snapshot.cursor, snapshot.conflicts.find(conflict => !dropped.has(conflict.id))?.message ??
          (skipped.length ? `Your firm's server sent an item that has a different kind than the item with the same ID on this computer, so it was not taken: ${skipped.join(", ")}.` : open ? BACK_OFFICE_REBASE_NOTICE : null)],
      );
      this.restrictTeamAccess(scope, actor, localized && !revoked && !released ? changedIds : undefined);
      if (revoked || released) this.retireCache(scope, actor, revoked);
      const bound = this.db.get("SELECT data FROM bo_replicas WHERE scope=?", [scope]);
      if (bound) {
        const binding=ReplicaBindingSchema.parse(JSON.parse(String(bound.data)));
        // Billing read online starts and ends after the read (switchBilling).
        const next = { ...binding, position, held: containers?.held };
        if (binding.position?.access !== position?.access || binding.position?.cursor !== position?.cursor || binding.orderedListFields !== snapshot.orderedListFields ||
            canonicalBackOfficeAudit(binding.held ?? null) !== canonicalBackOfficeAudit(containers?.held ?? null))
          this.db.run("UPDATE bo_replicas SET data=? WHERE scope=?",[JSON.stringify({...next,orderedListFields:snapshot.orderedListFields}),scope]);
      }
      return this.replicaId(scope);
    });
    if (!this.transactionDepth) {
      const after = this.restrictionState(scope, replicaId ? {...actor, replicaId} : actor);
      this.lastRestricted = after.version === before.version ? after : null;
    }
    return replicaId;
  }

  /**
   * Protocol 2: what this computer holds that the answer takes away. The ids removed, the records of a
   * container no longer held or read from the start that did not come again, and a change just sent
   * whose record did not come back (as under protocol 1).
   */
  private *containersMissing(scope: string, update: BackOfficeContainerUpdate, settled: Set<string>, inbox?: SyncInbox) {
    const held = new Set(update.held.flatMap(group => group.containers));
    const came = (id: string) => Boolean(inbox?.get(id));
    for (const id of settled) if (!came(id)) yield { id };
    for (const id of update.removed) if (!settled.has(id)) yield { id };
    const gone = this.db.all("SELECT DISTINCT container FROM bo_record_index WHERE scope=?", [scope]).map(row => String(row.container))
      .filter(container => !held.has(container) || update.reset.has(container));
    if (!gone.length) return;
    for (const row of this.db.all("SELECT record_id,container FROM bo_record_index WHERE scope=? AND container IN (SELECT value FROM json_each(?))", [scope, JSON.stringify(gone)])) {
      const id = String(row.record_id);
      if (settled.has(id) || update.removed.has(id) || (held.has(String(row.container)) && came(id))) continue;
      yield { id };
    }
  }

  /**
   * A refused change the firm needs no more: it holds what the change wanted already,
   * or the change is to a project's record. Project records have no conflicts to show:
   * the firm's record wins (one another computer made first, or edited since), and
   * project-records.ts brings the project to it.
   */
  private settledByFirm(data: unknown, inbox: SyncInbox | undefined, snapshot: BackOfficeSnapshot) {
    const change = BackOfficeChangeSchema.parse(JSON.parse(String(data)));
    if (change.kind !== "record") return false;
    const draft = BackOfficeRecordSchema.parse(change.data);
    const remote = inbox ? inbox.get(draft.id) : snapshot.records.find(record => record.id === draft.id);
    if (remote?.objectId !== draft.objectId) return false;
    if (draft.objectId === "projects") return true;
    const same = (a: BackOfficeValue | undefined, b: BackOfficeValue | undefined) => canonicalBackOfficeAudit(a ?? null) === canonicalBackOfficeAudit(b ?? null);
    return (change.changedFields ?? []).every(id => same(remote.values[id], draft.values[id])) &&
      (change.changedMetadata ?? []).every(key => key === "archive" ? Boolean(remote.archivedAt) === Boolean(draft.archivedAt)
        : key === "sharing" ? sameBackOfficeSharing(backOfficeSharing(remote), backOfficeSharing(draft)) : remote.sourceId === draft.sourceId);
  }

  /** Current permissions also apply to cached values and copied proposal data. */
  restrictTeamAccess(scope: string, actor: BackOfficeActor, changedIds?: string[]) {
    if (scope === "local") return;
    this.requireAccount(scope, actor);
    // Only committed signed work can be memoized. Pending operations inside a
    // transaction have not reached the journal yet and must be checked directly.
    const outer = this.transactionDepth === 0 && !changedIds;
    const before = outer ? this.restrictionState(scope, actor) : null;
    if (before && this.lastRestricted?.signature === before.signature) {
      // Other stores share runtime.sqlite. An external write still triggers
      // integrity verification. Reapply permissions only if the CRM head moved.
      if (this.lastRestricted.version !== before.version) this.checkIntegrity();
      this.lastRestricted = before;
      return;
    }
    this.transaction(() => {
      this.requireAccount(scope, actor);
      const modelRow = this.db.get("SELECT data FROM bo_models WHERE scope=?", [scope]);
      if (!modelRow) return;
      const model = BackOfficeModelSchema.parse(JSON.parse(String(modelRow.data)));
      let revoked = false;
      // The platform resets a paged transfer whenever directory visibility
      // changes. Inside a stable incremental transfer only these rows changed.
      const rows = changedIds
        ? this.db.all("SELECT data FROM bo_records WHERE scope=? AND id IN (SELECT value FROM json_each(?))", [scope, JSON.stringify(changedIds)])
        : this.db.all("SELECT data FROM bo_records WHERE scope=?", [scope]);
      const records = rows.map(row => BackOfficeRecordSchema.parse(JSON.parse(String(row.data))));
      for (const record of records) {
        const object = model.objects.find(object => object.id === record.objectId);
        if (!object || !this.canRead(scope, record, actor, model)) {
          this.db.run("DELETE FROM bo_records WHERE scope=? AND id=?", [scope, record.id]);
          revoked = true;
          continue;
        }
        const next = readableBackOfficeRecord(record, object, actor);
        if (canonicalBackOfficeAudit(record.values) !== canonicalBackOfficeAudit(next.values) ||
            canonicalBackOfficeAudit(record.fieldPreviews ?? null) !== canonicalBackOfficeAudit(next.fieldPreviews ?? null)) {
          this.db.run("UPDATE bo_records SET data=? WHERE scope=? AND id=?", [JSON.stringify(next), scope, record.id]);
          revoked = true;
        }
      }
      // Saved filters only require membership checks for IDs they reference.
      const readableIds = { has: (id: string) => {
        const record = this.raw(scope, id);
        return !!record && this.canRead(scope, record, actor, model);
      } };
      for (const entry of this.pending(scope, 0, actor)) {
        const change = entry.change;
        if (change.kind === "view") {
          const view = BackOfficeViewSchema.parse(change.data);
          const next = readableBackOfficeView(view, model, actor, readableIds);
          if (!next) {
            this.db.run("DELETE FROM bo_outbox WHERE scope=? AND id=?", [scope, change.id]);
            revoked = true;
          } else if (canonicalBackOfficeAudit(next) !== canonicalBackOfficeAudit({ ...view, filterCriteria: view.filterCriteria ?? null })) {
            this.db.run("UPDATE bo_outbox SET data=?,error=? WHERE scope=? AND id=?", [JSON.stringify({ ...change, data: next }), "Access changed. Review the remaining view settings before sending.", scope, change.id]);
            revoked = true;
          } else if (!actor.edit && !entry.error)
            this.db.run("UPDATE bo_outbox SET error=? WHERE scope=? AND id=?", ["Editor permission is required before sending this view.", scope, change.id]);
          continue;
        }
        if (change.kind === "model") {
          if (!actor.model && JSON.stringify(change.data) !== JSON.stringify(model)) {
            this.db.run("UPDATE bo_outbox SET data=?,error=? WHERE scope=? AND id=?", [JSON.stringify({ ...change, data: model }), "Model access changed. Review the current definitions before editing.", scope, change.id]);
            revoked = true;
          }
          continue;
        }
        const record = BackOfficeRecordSchema.parse(change.data);
        const object = model.objects.find(object => object.id === record.objectId);
        const current = this.raw(scope, record.id);
        const authored = new Set(change.changedFields ?? (change.baseRevision === 0 ? Object.keys(record.values) : []));
        // A create carries model defaults even when the caller only supplied a name.
        const defaults = change.baseRevision === 0 && object ? defaultBackOfficeValues(object) : {};
        const values = Object.fromEntries(Object.entries(record.values).filter(([id, value]) => authored.has(id) || defaults[id] === value));
        const permitted = object && visibleBackOfficeRecord(record, actor)
          ? readableBackOfficeRecord({ ...record, values }, object, actor).values : {};
        const filtered = Object.fromEntries(Object.entries(permitted).filter(([id, value]) => {
          const field = object?.fields.find(field => field.id === id);
          if (!current && change.baseRevision > 0 && field?.type === "file") return false;
          if (field?.type !== "relation" || value === null) return true;
          return (Array.isArray(value) ? value : [value]).every(id => {
            const related = typeof id === "string" ? this.raw(scope, id) : null;
            return related && this.canRead(scope, related, actor, model);
          });
        }));
        const reduced = canonicalBackOfficeAudit(record.values) !== canonicalBackOfficeAudit(filtered);
        const next = { ...change, changedFields: Object.keys(filtered), data: { ...record, values: filtered,
          sourceId: current || change.baseRevision === 0 ? record.sourceId : undefined,
          members: current || change.baseRevision === 0 ? record.members : [],
          sharing: current || change.baseRevision === 0 ? record.sharing : undefined,
        } };
        const blocked = reduced || (!current && change.baseRevision > 0) || (!actor.edit && !MEMBER_WRITTEN.includes(record.objectId));
        if (JSON.stringify(next) !== JSON.stringify(change) || (blocked && !entry.error))
          this.db.run("UPDATE bo_outbox SET data=?,error=COALESCE(?,error) WHERE scope=? AND id=?", [JSON.stringify(next), blocked ? "Access changed. Review the remaining authored fields before sending." : null, scope, change.id]);
        if (reduced) revoked = true;
      }
      for (const row of this.db.all("SELECT id,data FROM bo_views WHERE scope=?", [scope])) {
        const view = BackOfficeViewSchema.parse(JSON.parse(String(row.data)));
        const next = readableBackOfficeView(view, model, actor, readableIds);
        if (!next) {
          this.db.run("DELETE FROM bo_views WHERE scope=? AND id=?", [scope, String(row.id)]);
          revoked = true;
        } else if (canonicalBackOfficeAudit({ ...view, filterCriteria: view.filterCriteria ?? null }) !== canonicalBackOfficeAudit(next)) {
          this.db.run("UPDATE bo_views SET data=? WHERE scope=? AND id=?", [JSON.stringify(next), scope, String(row.id)]);
          revoked = true;
        }
      }
      if (revoked) this.retireCache(scope, actor);
    }, { action: "cache.permissions" });
    if (before) {
      const after = this.restrictionState(scope, actor);
      this.lastRestricted = after.version === before.version ? after : null;
    }
  }
  syncError(scope: string, message: string) {
    this.db.run("UPDATE bo_sync SET last_error=? WHERE scope=?", [
      message,
      scope,
    ]);
  }
  /** Called in the transaction before a firm's copy goes because sync is no longer allowed (not at sign-out or when another person's account binds). */
  private static readonly suspendHooks: ((store: BackOfficeStore, scope: string) => void)[] = [];
  /** `hook` keeps what must stay of a firm's copy before it goes; it also runs for a store still opening. */
  static beforeSuspend(hook: (store: BackOfficeStore, scope: string) => void) {
    BackOfficeStore.suspendHooks.push(hook);
  }
  /** Whether the cached policy lets the connected member sync this firm's directory. */
  syncAllowed(scope: string) {
    return this.cachedPolicyActor(scope) !== null;
  }
  suspendTeam(scope: string, message: string, keep = true) {
    try {
      this.suspendTeamNow(scope, message, keep);
    } finally {
      this.forgetReplicaHistory();
    }
  }
  private suspendTeamNow(scope: string, message: string, keep: boolean) {
    this.transaction(() => {
      if (keep && this.db.get("SELECT id FROM bo_records WHERE scope=? LIMIT 1", [scope])) {
        for (const hook of BackOfficeStore.suspendHooks) {
          try { this.transaction(() => hook(this, scope)); } catch (error) { console.warn("[back-office] Keeping content before suspending failed", error instanceof Error ? error.message : "unknown error"); }
        }
      }
      const modelRow = this.db.get("SELECT data FROM bo_models WHERE scope=?", [scope]);
      if (!modelRow && !this.db.get("SELECT id FROM bo_records WHERE scope=? LIMIT 1", [scope]) && !this.db.get("SELECT id FROM bo_views WHERE scope=? LIMIT 1", [scope]) && !this.db.get("SELECT id FROM bo_files WHERE scope=? LIMIT 1", [scope])) {
        // A reconnect can enable sync before a new model arrives. The first
        // suspension already trimmed the author's queue; do not strip it twice.
        if (this.db.get("SELECT enabled FROM bo_sync WHERE scope=?", [scope])?.enabled) {
          this.setSync(scope, false);
          this.retireCache(scope);
        }
        this.syncError(scope, message);
        return;
      }
      const model = modelRow ? BackOfficeModelSchema.parse(JSON.parse(String(modelRow.data))) : null;
      for (const { change } of this.pending(scope, 0)) {
        if (change.kind !== "record") {
          this.db.run("DELETE FROM bo_outbox WHERE scope=? AND id=?", [scope, change.id]);
          continue;
        }
        const record = BackOfficeRecordSchema.parse(change.data);
        const object = model?.objects.find(object => object.id === record.objectId);
        const authored = new Set(change.changedFields ?? (change.baseRevision === 0 ? Object.keys(record.values) : []));
        const values = Object.fromEntries(Object.entries(record.values).filter(([id]) => {
          const field = object?.fields.find(field => field.id === id);
          return authored.has(id) && field?.visibility === "normal" && field.type !== "file" && field.type !== "relation" && !["feeAgreements", "billingItems", "invoices"].includes(record.objectId);
        }));
        this.db.run("UPDATE bo_outbox SET data=? WHERE scope=? AND id=?", [JSON.stringify({ ...change, changedFields: Object.keys(values), changedMetadata: [], data: { ...record, values, sourceId: undefined, members: [], access: "org", sharing: undefined } }), scope, change.id]);
      }
      for (const table of ["bo_records", "bo_models", "bo_views"])
        this.db.run(`DELETE FROM ${table} WHERE scope=?`, [scope]);
      this.db.run("UPDATE bo_outbox SET error=? WHERE scope=?", [
        message,
        scope,
      ]);
      this.setSync(scope, false);
      this.syncError(scope, message);
      this.retireCache(scope);
    });
  }
  stagePublish(
    scope: string,
    actor: BackOfficeActor,
    source: BackOfficeRecord[],
  ) {
    this.requireAccount(scope, actor);
    const model = this.model(scope);
    // A type the firm takes from another system gets nothing from here: its source writes it.
    source = source.filter(record => !model.objects.find(object => object.id === record.objectId)?.external);
    // A folder link has two mandatory endpoints even though the generic relation fields are optional.
    // Send it once, after both records. A partial create would be invalid and strand a private connection.
    const requiredLink = (record: BackOfficeRecord) => model.templateVersion >= 14 && record.objectId === "folderLinks";
    const waiting = source.filter(
      (record) => record.objectId !== "projectLinks",
    );
    const ordered: BackOfficeRecord[] = [];
    const known = new Set(
      this.db
        .all("SELECT id FROM bo_records WHERE scope=?", [scope])
        .map((row) => String(row.id)),
    );
    while (waiting.length) {
      const index = waiting.findIndex((record) => {
        const object = model.objects.find(
          (object) => object.id === record.objectId,
        );
        return (
          object &&
          object.fields
            .filter((field) => field.type === "relation" && (field.required || requiredLink(record) || field.id === "matter" && record.values.matter != null))
            .every((field) => {
              const value = record.values[field.id];
              return (Array.isArray(value) ? value : [value]).every(
                (id) => typeof id === "string" && known.has(id),
              );
            })
        );
      });
      if (index < 0)
        throw new ApiError(
          409,
          "back_office_publish",
          "Required relationships form a cycle or target an unpublished record. Make those relationships optional before publishing.",
        );
      const [record] = waiting.splice(index, 1);
      ordered.push(record);
      known.add(record.id);
    }
    for (const record of ordered) {
      if (this.raw(scope, record.id)) continue;
      const object = model.objects.find(
        (object) => object.id === record.objectId,
      );
      if (!object) continue;
      const values = Object.fromEntries(
        Object.entries(record.values).filter(([id]) => {
          const field = object.fields.find((field) => field.id === id);
          return (
            field &&
            (field.type !== "relation" || field.required || requiredLink(record) || field.id === "matter") &&
            (field.visibility !== "finance" || actor.finance)
          );
        }),
      );
      const identity = {
        ...record,
        values,
        revision: 1,
        schemaRevision: model.revision,
        ownerId: actor.userId,
      };
      this.db.run("INSERT INTO bo_records VALUES(?,?,?,?)", [
        scope,
        identity.id,
        identity.objectId,
        JSON.stringify(identity),
      ]);
      this.enqueue(scope, actor, "record", 0, identity, Object.keys(values));
    }
    for (const record of source) {
      const object = model.objects.find(
        (object) => object.id === record.objectId,
      );
      if (!object) continue;
      if (requiredLink(record)) continue;
      const relations = Object.fromEntries(
        Object.entries(record.values).filter(
          ([id]) =>
            id !== "matter" && object.fields.find((field) => field.id === id)?.type === "relation",
        ),
      );
      if (record.objectId === "projectLinks") {
        if (this.raw(scope, record.id)) continue;
        const next = {
          ...record,
          revision: 1,
          schemaRevision: model.revision,
          ownerId: actor.userId,
        };
        this.db.run("INSERT INTO bo_records VALUES(?,?,?,?)", [
          scope,
          next.id,
          next.objectId,
          JSON.stringify(next),
        ]);
        this.enqueue(scope, actor, "record", 0, next, Object.keys(next.values));
      } else if (Object.keys(relations).length) {
        const existing = this.raw(scope, record.id);
        if (!existing) continue;
        const next = {
          ...existing,
          values: { ...existing.values, ...relations },
          revision: existing.revision + 1,
        };
        this.db.run("UPDATE bo_records SET data=? WHERE scope=? AND id=?", [
          JSON.stringify(next),
          scope,
          next.id,
        ]);
        this.enqueue(
          scope,
          actor,
          "record",
          existing.revision,
          next,
          Object.keys(relations),
        );
      }
    }
    this.audit(scope, actor, "directory.publish", "directory", {
      records: source.map((record) => record.id),
    });
  }
  holdFirstSyncConflict(scope: string, actor: BackOfficeActor, record: BackOfficeRecord, revision: number, fields: string[], metadata: NonNullable<BackOfficeChange["changedMetadata"]>) {
    this.requireAccount(scope, actor);
    const id = this.enqueue(scope, actor, "record", revision, { ...record, revision: revision + 1 }, fields, metadata);
    this.db.run("UPDATE bo_outbox SET error=? WHERE scope=? AND id=?", ["The local and firm copies changed. Review your changes.", scope, id!]);
  }
  queuedRecordIntent(scope: string, operationId: string, actor?: BackOfficeActor) {
    const pending = this.pending(scope, 0, actor),
      entry = pending.find((entry) => entry.change.id === operationId);
    if (!entry || entry.change.kind !== "record")
      throw new ApiError(
        404,
        "back_office_pending",
        "The queued record edit is unavailable.",
      );
    const id = BackOfficeRecordSchema.parse(entry.change.data).id;
    const related = pending.filter(
      (entry) =>
        entry.change.kind === "record" &&
        BackOfficeRecordSchema.parse(entry.change.data).id === id,
    );
    const last = BackOfficeRecordSchema.parse(
      related[related.length - 1].change.data,
    );
    const record: BackOfficeRecord = { ...last, values: {} };
    const values: BackOfficeRecord["values"] = {};
    for (const entry of related) {
      const proposed = BackOfficeRecordSchema.parse(entry.change.data);
      Object.assign(values, proposed.values);
      const metadata = entry.change.changedMetadata;
      if (!metadata || metadata.includes("sourceId")) record.sourceId = proposed.sourceId;
      if (!metadata || metadata.includes("sharing")) {
        record.access = proposed.access;
        record.members = proposed.members;
        record.sharing = proposed.sharing;
      }
      if (!metadata || metadata.includes("archive")) record.archivedAt = proposed.archivedAt;
    }
    record.values = values;
    const fields = [
      ...new Set(
        related.flatMap(
          (entry) =>
            entry.change.changedFields ??
            Object.keys(BackOfficeRecordSchema.parse(entry.change.data).values),
        ),
      ),
    ];
    const metadata = [...new Set(related.flatMap(entry => entry.change.changedMetadata ?? ["sourceId", "sharing", "archive"]))];
    return { record, fields, metadata };
  }
  discardQueued(scope: string, operationId: string, actor?: BackOfficeActor) {
    const entry = this.pending(scope, 0, actor).find(
      (entry) => entry.change.id === operationId,
    );
    if (!entry)
      throw new ApiError(
        404,
        "back_office_pending",
        "The queued change is unavailable.",
      );
    this.transaction(() => {
      if (actor) this.requireAccount(scope, actor);
      if (entry.change.kind === "record") {
        const id = BackOfficeRecordSchema.parse(entry.change.data).id;
        for (const row of this.db.all(
          "SELECT id,data FROM bo_outbox WHERE scope=?",
          [scope],
        )) {
          const change = BackOfficeChangeSchema.parse(
            JSON.parse(String(row.data)),
          );
          if (
            change.kind === "record" &&
            BackOfficeRecordSchema.parse(change.data).id === id && change.authorKey === entry.change.authorKey
          )
            this.db.run("DELETE FROM bo_outbox WHERE id=?", [String(row.id)]);
        }
        // Discarding the draft also cancels project selections that depended on its first upload.
        this.db.run("DELETE FROM bo_first_sync_project_links WHERE principal=? AND scope=? AND record_id=?", [entry.change.authorKey ?? "", scope, id]);
        // A reviewed first-sync draft now follows the team copy; do not enqueue it again.
        this.db.run("UPDATE bo_first_sync SET operation=NULL,confirmed=1 WHERE id=? AND principal=? AND operation IS NOT NULL", [id, entry.change.authorKey ?? ""]);
        this.db.run("DELETE FROM bo_records WHERE scope=? AND id=?", [
          scope,
          id,
        ]);
      } else
        this.db.run("DELETE FROM bo_outbox WHERE scope=? AND id=?", [
          scope,
          operationId,
        ]);
    });
  }
  /** Task texts a merge could not join (the firm's text was kept), each given once: for the task store to keep. */
  takeTextConflicts(scope: string): BackOfficeTextConflict[] {
    return this.db.all("DELETE FROM bo_text_conflicts WHERE scope=? RETURNING record_id,field_id,data", [scope]).map(row => ({
      recordId: String(row.record_id), fieldId: String(row.field_id),
      ...z.object({ mine: z.string(), theirs: z.string(), base: z.string() }).parse(JSON.parse(String(row.data))) }));
  }
  // Records from another system in this directory (external.ts, docs/back-office.md "Records from other systems"):
  // the index of their records (bo_external_records) and one pass at a time per source and type (bo_external_passes).
  externalPassState(scope: string, key: string, objectId: string) {
    return ExternalPassRowSchema.nullable().parse(this.db.get("SELECT * FROM bo_external_passes WHERE scope=? AND source_key=? AND object_id=?", [scope, key, objectId]) ?? null);
  }
  /** A pass that is due (`now`: Update now; `full`: list everything), or null: not due, or one runs. */
  startExternalPass(scope: string, key: string, objectId: string, at: string, ask: { now?: boolean; full?: boolean } = {}) {
    const row = this.externalPassState(scope, key, objectId), time = Date.parse(at);
    if (row?.pass_id && row.lease_until && Date.parse(row.lease_until) > time) return null;
    const full = Boolean(ask.full || !row?.last_full_at || !row.last_completed_start || time - Date.parse(row.last_full_at) >= EXTERNAL_FULL_MS);
    // Any pass, full or not, waits 15 minutes after the last start (a system that fails is not called every check);
    // "Update now" waits a minute after the last pass ended. A time in the future: the clock went back, and it counts again.
    const soon = (ms: number, value: string | null | undefined) => Boolean(value) && time - Date.parse(String(value)) < ms && time - Date.parse(String(value)) > -EXTERNAL_SKEW_MS;
    if (ask.now ? soon(EXTERNAL_NOW_MS, row?.ended_at) : soon(EXTERNAL_PASS_MS, row?.started_at)) return null;
    const pass = randomUUID();
    // Passes are numbered, so the records a pass did not see are those last seen by an earlier one.
    this.db.run(`INSERT INTO bo_external_passes(scope,source_key,object_id,pass_id,full,started_at,lease_until,number) VALUES(?,?,?,?,?,?,?,1)
      ON CONFLICT(scope,source_key,object_id) DO UPDATE SET pass_id=excluded.pass_id,full=excluded.full,started_at=excluded.started_at,lease_until=excluded.lease_until,cursor=NULL,number=number+1`,
    [scope, key, objectId, pass, Number(full), at, new Date(time + EXTERNAL_LEASE_MS).toISOString()]);
    return { pass, full, changedSince: full || !row?.last_completed_start ? null : new Date(Date.parse(row.last_completed_start) - EXTERNAL_SKEW_MS).toISOString() };
  }
  /** Whether this computer asks the firm about a source now: every 15 minutes, or at once (`now`). Kept per directory, source and type. */
  externalDue(scope: string, key: string, objectId: string, at: string, now: boolean) {
    const started = this.externalPassState(scope, key, objectId)?.started_at, since = started ? Date.parse(at) - Date.parse(started) : Infinity;
    // A start in the future: this computer's clock went back, and the 15 minutes count again from now.
    if (!now && since < EXTERNAL_PASS_MS && since > -EXTERNAL_SKEW_MS) return false;
    this.db.run(`INSERT INTO bo_external_passes(scope,source_key,object_id,started_at) VALUES(?,?,?,?)
      ON CONFLICT(scope,source_key,object_id) DO UPDATE SET started_at=excluded.started_at`, [scope, key, objectId, at]);
    return true;
  }
  /** Each page renews the lease; false: the pass is no longer this one. */
  renewExternalPass(scope: string, key: string, objectId: string, pass: string, cursor: string | null, at: string) {
    return Boolean(this.db.get("UPDATE bo_external_passes SET lease_until=?,cursor=? WHERE scope=? AND source_key=? AND object_id=? AND pass_id=? RETURNING 1",
      [new Date(Date.parse(at) + EXTERNAL_LEASE_MS).toISOString(), cursor, scope, key, objectId, pass]));
  }
  /** A pass that could not finish: the index stays as it is, the problem is kept until a pass completes. */
  /** A pass ended without completing: with the system's problem, or (null) one of LegalWork's, which leaves the status as it was. */
  endExternalPass(scope: string, key: string, objectId: string, pass: string, problem: string | null, at: string) {
    this.db.run(`UPDATE bo_external_passes SET pass_id=NULL,lease_until=NULL,cursor=NULL,ended_at=?,problem=COALESCE(?,problem),problem_at=CASE WHEN ? IS NULL THEN problem_at ELSE ? END
      WHERE scope=? AND source_key=? AND object_id=? AND pass_id=?`, [at, problem, problem, at, scope, key, objectId, pass]);
  }
  /**
   * Writes a page of their records into the index as the source's own writer: found by the index, else adopted (exactly
   * one record of the type whose source ID is exactly their id and no `external:` marker, as a CSV import leaves it), else new
   * under its derived id. A record with a marker is its source's, found only through that source's index. Written only when it
   * differs; an archived one is restored. Each is marked seen in `pass` (null: read outside a pass), also one it may not write.
   */
  writeExternalItems(scope: string, actor: BackOfficeActor, objectId: string, items: readonly ExternalItem[], at: string, pass: string | null) {
    const model = this.model(scope), object = model.objects.find(item => item.id === objectId && !item.archived), source = object?.external;
    if (!object || !source) throw new ApiError(409, "back_office_external", "These records no longer come from another system.");
    const running = pass ? this.externalPassState(scope, source.key, objectId) : null, seen = running && running.pass_id === pass ? running.number : null;
    const indexed = (target: string, id: string) => {
      const row = this.db.get("SELECT record_id FROM bo_external_records WHERE scope=? AND source_key=? AND object_id=? AND external_id=?", [scope, source.key, target, id]);
      return row ? String(row.record_id) : null;
    };
    const idOf = (target: string, ids: readonly string[]) => ids.map(id => indexed(target, id) ?? externalRecordId(source.key, target, id)).filter(id => {
      const linked = this.raw(scope, id);
      return linked?.objectId === target && !linked.archivedAt;
    });
    const result = { written: 0, unchanged: 0, restored: 0, refused: [] as { id: string; message: string }[] };
    return this.transaction(() => {
      for (const item of items) {
        const known = indexed(objectId, item.id);
        let existing = known ? this.raw(scope, known) : null;
        if (!existing) {
          const unmarked = this.db.all("SELECT data FROM bo_records WHERE scope=? AND object_id=? AND json_extract(data,'$.sourceId')=? AND substr(json_extract(data,'$.sourceId'),1,9)<>'external:' LIMIT 2",
            [scope, objectId, item.id]);
          existing = unmarked.length === 1 ? BackOfficeRecordSchema.parse(JSON.parse(String(unmarked[0].data))) : null;
        }
        const values = externalIndexValues(model, object, item, idOf), sourceId = externalSource(source.key, item.id);
        const id = existing?.id ?? externalRecordId(source.key, objectId, item.id);
        try {
          if (!existing) {
            this.saveRecord(scope, actor, { id, create: true, objectId, revision: 0, values, sourceId }, undefined, undefined, { external: true, now: at });
            result.written++;
          } else if (existing.archivedAt || existing.sourceId !== sourceId ||
              Object.entries(values).some(([field, value]) => canonicalBackOfficeAudit(existing.values[field] ?? null) !== canonicalBackOfficeAudit(value))) {
            this.saveRecord(scope, actor, { id, objectId, revision: existing.revision, values, ...(existing.sourceId === sourceId ? {} : { sourceId }),
              ...(existing.archivedAt ? { archived: false } : {}) }, undefined, undefined, { external: true, now: at });
            if (existing.archivedAt) result.restored++;
            else result.written++;
          } else result.unchanged++;
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          result.refused.push({ id: item.id, message: error.message });
          // The source still has it: a full pass must not archive it.
          if (!existing) continue;
        }
        this.markExternalSeen(scope, source.key, objectId, item.id, id, seen);
      }
      return result;
    }, { actor, action: "external.index" });
  }
  private markExternalSeen(scope: string, key: string, objectId: string, externalId: string, recordId: string, pass: number | null) {
    this.db.run(`INSERT INTO bo_external_records VALUES(?,?,?,?,?,?) ON CONFLICT(scope,source_key,object_id,external_id)
      DO UPDATE SET record_id=excluded.record_id,seen_pass=COALESCE(excluded.seen_pass,seen_pass)`, [scope, key, objectId, externalId, recordId, pass]);
  }
  /** Records of the index that are not archived. */
  externalCount(scope: string, key: string, objectId: string) {
    return Number(this.db.get(`SELECT count(*) AS n FROM bo_external_records e JOIN bo_records r ON r.scope=e.scope AND r.id=e.record_id
      WHERE e.scope=? AND e.source_key=? AND e.object_id=? AND json_extract(r.data,'$.archivedAt') IS NULL`, [scope, key, objectId])?.n ?? 0);
  }
  /** The index's records that pass `number` did not see and no pass has seen since (not archived). */
  private externalUnseen(scope: string, key: string, objectId: string, number: number) {
    return this.db.all(`SELECT e.record_id FROM bo_external_records e JOIN bo_records r ON r.scope=e.scope AND r.id=e.record_id
      WHERE e.scope=? AND e.source_key=? AND e.object_id=? AND (e.seen_pass IS NULL OR e.seen_pass<?) AND json_extract(r.data,'$.archivedAt') IS NULL`,
    [scope, key, objectId, number]).map(item => String(item.record_id));
  }
  private archiveExternal(scope: string, actor: BackOfficeActor, objectId: string, ids: readonly string[], at: string) {
    for (const id of ids) {
      const record = this.raw(scope, id);
      if (record) this.saveRecord(scope, actor, { id, objectId, revision: record.revision, values: {}, archived: true }, undefined, undefined, { external: true, now: at });
    }
  }
  /**
   * The end of a pass. A full one archives the records of the index it did not see (last seen by an earlier pass; no clock
   * decides), unless that is more than max(20, 10 %) of the index or all of it: then nothing is archived and they are held
   * under the pass's number. Held removals stay until a full pass needs none, or they are confirmed; an incremental pass keeps them.
   */
  finishExternalPass(scope: string, actor: BackOfficeActor, key: string, objectId: string, pass: string, at: string) {
    const row = this.externalPassState(scope, key, objectId);
    if (!row || row.pass_id !== pass || !row.started_at) throw new ApiError(409, "back_office_external_pass", "Another update of these records is running.");
    const startedAt = row.started_at;
    return this.transaction(() => {
      let archived = 0, held: number | null = row.held_removals, heldPass = row.held_pass;
      if (row.full) {
        const gone = this.externalUnseen(scope, key, objectId, row.number), count = this.externalCount(scope, key, objectId);
        const hold = gone.length > Math.max(EXTERNAL_REMOVAL_FLOOR, Math.ceil(count * EXTERNAL_REMOVAL_SHARE)) || gone.length > 0 && gone.length === count;
        [held, heldPass, archived] = hold ? [gone.length, row.number, 0] : [null, null, gone.length];
        if (!hold) this.archiveExternal(scope, actor, objectId, gone, at);
      }
      this.db.run(`UPDATE bo_external_passes SET pass_id=NULL,lease_until=NULL,cursor=NULL,ended_at=?,last_completed_start=?,last_full_at=CASE WHEN full=1 THEN ? ELSE last_full_at END,
        problem=?,problem_at=?,held_removals=?,held_pass=? WHERE scope=? AND source_key=? AND object_id=?`,
      [at, startedAt, startedAt, held === null ? null : "removals_held", held === null ? null : row.full || row.problem !== "removals_held" ? at : row.problem_at, held, heldPass, scope, key, objectId]);
      return { archived, heldRemovals: held };
    }, { actor, action: "external.removed" });
  }
  /** Held removals as the status shows them: the pass that held them and how many of them are still unseen and not archived. */
  externalHeld(scope: string, key: string, objectId: string) {
    const row = this.externalPassState(scope, key, objectId), count = row?.held_pass ? this.externalUnseen(scope, key, objectId, row.held_pass).length : 0;
    return row?.held_pass && count ? { heldPass: row.held_pass, heldRemovals: count } : { heldPass: null, heldRemovals: null };
  }
  /**
   * Confirms held removals exactly as the status showed them: archives the records the pass `heldPass` did not see and no
   * pass has seen since, only while that pass still holds them and they are `heldRemovals` many; else nothing (409).
   */
  confirmExternalRemovals(scope: string, actor: BackOfficeActor, key: string, objectId: string, heldPass: number, heldRemovals: number, at: string) {
    return this.transaction(() => {
      const row = this.externalPassState(scope, key, objectId), gone = row?.held_pass === heldPass ? this.externalUnseen(scope, key, objectId, heldPass) : [];
      if (!row || row.held_pass !== heldPass || gone.length !== heldRemovals) throw new ApiError(409, "back_office_external_removals", "The records to remove changed. Look again.");
      this.archiveExternal(scope, actor, objectId, gone, at);
      this.db.run(`UPDATE bo_external_passes SET held_removals=NULL,held_pass=NULL,problem=CASE WHEN problem='removals_held' THEN NULL ELSE problem END,
        problem_at=CASE WHEN problem='removals_held' THEN NULL ELSE problem_at END WHERE scope=? AND source_key=? AND object_id=?`, [scope, key, objectId]);
      return { archived: gone.length };
    }, { actor, action: "external.removed" });
  }
  /** What this computer last read of a record's details (any directory): never synced, never in history. */
  externalDetailsCache(scope: string, recordId: string) {
    const row = this.db.get("SELECT fetched_at,data FROM bo_external_details WHERE scope=? AND record_id=?", [scope, recordId]);
    return row ? { fetchedAt: String(row.fetched_at), ...ExternalCacheSchema.parse(JSON.parse(String(row.data))) } : null;
  }
  cacheExternalDetails(scope: string, recordId: string, at: string, details: z.infer<typeof ExternalCacheSchema> | null) {
    if (!details) this.db.run("DELETE FROM bo_external_details WHERE scope=? AND record_id=?", [scope, recordId]);
    else this.db.run("INSERT INTO bo_external_details VALUES(?,?,?,?) ON CONFLICT(scope,record_id) DO UPDATE SET fetched_at=excluded.fetched_at,data=excluded.data",
      [scope, recordId, at, JSON.stringify(details)]);
  }
  clearTeam(scope: string, actor?: BackOfficeActor) {
    this.transaction(() => {
      if (actor) this.requireIdentity(scope, actor);
      this.suspendTeam(scope, "The account disconnected. Reconnect as the author to review remaining drafts.", false);
      for (const table of [
        "bo_records",
        "bo_models",
        "bo_views",
        "bo_sync",
        "bo_replicas",
        "bo_rebase",
        "bo_text_conflicts",
        "bo_external_details",
      ])
        this.db.run(`DELETE FROM ${table} WHERE scope=?`, [scope]);
      this.db.run("DELETE FROM bo_outbox WHERE scope=?" + (actor ? " AND json_extract(data,'$.authorKey')=?" : ""), actor ? [scope, backOfficeAuthorKey(actor)] : [scope]);
      this.journal.retire(scope);
    });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } finally {
      this.releaseAuditStorage();
    }
  }
}
const instances = new Map<string, Promise<BackOfficeStore>>();
export async function existingBackOfficeStore(config: ServerConfig): Promise<BackOfficeStore | null> {
  const path = runtimeDbPath(config);
  const instance = instances.get(path);
  if (instance) return instance;
  if (!existsSync(path)) return null;
  const db = await openSqlite(path);
  try {
    if (!db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='bo_models'")) return null;
  } finally { db.close(); }
  return backOfficeStore(config);
}

export async function closeBackOfficeStoreForTests(config: ServerConfig) {
  // As the server's stop: what runs for this computer ends first, and nothing more starts.
  await settleSyncWork(config);
  const path = runtimeDbPath(config), instance = instances.get(path);
  if (instance) { (await instance).close(); instances.delete(path); }
}
export function backOfficeStore(
  config: ServerConfig,
): Promise<BackOfficeStore> {
  return backOfficeStoreAt(runtimeDbPath(config), config);
}
/** The store of the runtime database at `path`, opened once (with `config`, legacy files move in first). */
export function backOfficeStoreAt(path: string, config?: ServerConfig): Promise<BackOfficeStore> {
  let instance = instances.get(path);
  if (!instance) {
    instance = (async () => {
      await ensureDir(dirname(path));
      const db = await openSqlite(path);
      let store: BackOfficeStore | null = null;
      try {
        const existing = Boolean(
          db.get(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='bo_journal_streams'",
          ) && db.get("SELECT stream_id FROM bo_journal_streams LIMIT 1"),
        );
        const storage = await openBackOfficeAuditStorage(
          join(dirname(path), "back-office-audit"),
          existing,
        );
        // Most of the full verification below, in slices: other requests are answered meanwhile.
        await authenticateBackOfficeJournalInSlices(db, storage);
        store = new BackOfficeStore(db, storage);
        // The user's own types move out of the way before any other store reads this computer's records.
        if (db.get("SELECT scope FROM bo_models WHERE scope='local'")) store.model("local");
        if (config) {
          const { migrateLegacyFiles } = await import("./files.js");
          await migrateLegacyFiles(config, store);
        }
        return store;
      } catch (error) {
        if (store) store.close(); else db.close();
        throw error;
      }
    })();
    instances.set(path, instance);
    void instance.catch(() => {
      if (instances.get(path) === instance) instances.delete(path);
    });
  }
  return instance;
}
