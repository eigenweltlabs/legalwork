import { createHash, randomUUID } from "node:crypto";
import { projectStorageMoving } from "./project-store.js";
import { onSyncWorkStop, syncWork, syncWorkSignal } from "./sync-work.js";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";

import { loadAttachedFile } from "./back-office/file-sync.js";
import { cachedFileIn, cacheFileIn } from "./back-office/files.js";
import {
  BACK_OFFICE_BODY_FIELDS,
  BACK_OFFICE_FILE_LIMIT,
  BACK_OFFICE_ITEM_SCREEN_FIELDS,
  BackOfficeChangeSchema,
  BackOfficeFilesSchema,
  BackOfficeRecordSchema,
  backOfficeContentSharing,
  backOfficeReviewStatusLabel,
  backOfficeRoleAllows,
  builtInBackOfficeObject,
  noteTitleOf,
  projectItemRecordId,
  type BackOfficeActor,
  type BackOfficeFile,
  type BackOfficeItemKind,
  type BackOfficeRecord,
  type BackOfficeValue,
} from "./back-office/schema.js";
import type { BackOfficeStore } from "./back-office/store.js";
import { scheduleBackOfficeSync } from "./back-office/sync.js";
import { readEigenweltConnection } from "./eigenwelt-connection-store.js";
import { ApiError } from "./errors.js";
import { entry, pageEntries, type StorageAdapter, type WriteCondition } from "./file-storage/common.js";
import { layoutTwo, reviewDocumentPaths } from "./project-connections.js";
import { syncProjectConnections, unsentConnectionChanges } from "./project-connection-records.js";
import { erasedNameRenames, erasedReviewFile, newNoteName, pruneErasedFiles, removeErasedFiles, savedNoteName, settleErasedFiles, type ErasedFileSkip } from "./project-item-erase.js";
import { fileKey, hashFile, syncExcluded, syncProjectFiles, type FileBaseStore, type FileSyncSkip, type LocalEntry } from "./project-file-sync.js";
import { pendingReviewChanges, REVIEW_SYNC_PREFIX, syncProjectReviews, type ReviewBaseStore } from "./project-review-sync.js";
import { projectSyncStore, type ProjectSyncStore } from "./project-sync-store.js";
import { noteProjectItemsSynced } from "./project-sync.js";
import { reviewRunActive } from "./reviews/service.js";
import { SavedReviewSchema } from "./reviews/schema.js";
import { runtimeDbPath } from "./runtime-db.js";
import { LOCAL_TASK_DIRECTORY, taskDirectoryOf, taskStore } from "./task-store.js";
import { MERGEABLE_TEXT_MAX_BYTES } from "./text-merge.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

/**
 * A layout 2 project's notes, Tabular Reviews and their earlier runs are
 * records of the Back Office store (`notes`, `reviews`, `reviewRuns`). The
 * files on disk stay the working copy; the records carry them to the firm.
 *
 * Two layers, both the existing merge code: the files and the record store
 * here are kept in step by syncProjectFiles and syncProjectReviews over a
 * StorageAdapter on the store (no network), and the store and the firm by
 * the record sync. A change the firm refuses because the record moved on is
 * merged field by field by the store, which keeps the firm's body; the
 * settle step then puts the file's base back to the body the firm last
 * confirmed, so the next pass merges disk, base and record three ways.
 *
 * A file here is moved to the sync trash only when its record is archived.
 * A record that is absent, unreadable or not here yet is listed as last
 * confirmed (nothing is downloaded over or removed from its file); after a
 * whole read it is detached: its file stays and no longer syncs.
 *
 * The project's folder connections go in the same pass (project-connection-records.ts).
 */

/** A note, review or run: a folder connection is no file here. */
type ItemKind = Exclude<BackOfficeItemKind, "folder">;
const OBJECT: Record<ItemKind, string> = { note: "notes", review: "reviews", run: "reviewRuns" };
const FILE_FIELD: Record<ItemKind, string> = { note: "bodyFile", review: "reviewFile", run: "runFile" };
const ITEM_TYPES = Object.values(OBJECT);
/** A note's text up to this many characters is the record's `body`, a longer one its `bodyFile`. */
const NOTE_TEXT_MAX = 16_000;
/** A review running here is written at most this often (and when its run ends). */
export const RUNNING_REVIEW_WRITE_MS = 120_000;
/** A note written this recently is still being written: the next pass takes it. */
const SETTLE_MS = 400;
export const ITEM_NOT_SHARED = "Not shared with you any more";
export const ITEM_NAME_TAKEN = "A note of this name belongs to someone else. Rename it to share it.";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS project_item_records (scope TEXT NOT NULL, record_id TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL, item_key TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active', detail TEXT,
    confirmed_revision INTEGER, confirmed_sha256 TEXT, confirmed_body TEXT,
    written_sha256 TEXT, written_archive INTEGER NOT NULL DEFAULT 0,
    here_file TEXT, here_sha256 TEXT,
    PRIMARY KEY (scope, record_id))`,
  "CREATE TABLE IF NOT EXISTS project_item_migration (scope TEXT NOT NULL, project_id TEXT NOT NULL, done_at INTEGER, PRIMARY KEY (scope, project_id))",
];
/**
 * Per directory and item: why it is detached; the body the firm last confirmed (as this computer has it,
 * null above 2 MiB); what was written here and not confirmed yet; the version of the record's file here.
 */
const RowSchema = z.object({
  record_id: z.string(), kind: z.enum(["note", "review", "run"]), item_key: z.string(), state: z.enum(["active", "detached"]), detail: z.string().nullable(),
  confirmed_revision: z.number().nullable(), confirmed_sha256: z.string().nullable(), confirmed_body: z.string().nullable(),
  written_sha256: z.string().nullable(), written_archive: z.number(), here_file: z.string().nullable(), here_sha256: z.string().nullable(),
});
type Row = z.infer<typeof RowSchema>;
type RowChange = Partial<Omit<Row, "record_id" | "kind" | "item_key">>;

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const isNote = (path: string) => /^[^/]+\.md$/i.test(path);
/** One note is one record whatever the disk does to its name: its key in NFC, its case not counting. */
const nameKey = (name: string) => name.normalize("NFC").toLowerCase();
const stale = () => new ApiError(409, "storage_conflict", "The item changed. It is compared again.");
const missing = () => new ApiError(404, "storage_not_found", "The item was not found.");
const tooLarge = () => new ApiError(413, "project_item_too_large", "too large");

function locate(path: string): { kind: ItemKind; key: string } {
  if (path.startsWith(`${REVIEW_SYNC_PREFIX}/history/`)) return { kind: "run", key: path.slice(REVIEW_SYNC_PREFIX.length + 1) };
  if (path.startsWith(`${REVIEW_SYNC_PREFIX}/`)) return { kind: "review", key: path.slice(REVIEW_SYNC_PREFIX.length + 1) };
  return { kind: "note", key: path.normalize("NFC") };
}
const kindOf = (objectId: string): ItemKind | null => objectId === "notes" ? "note" : objectId === "reviews" ? "review" : objectId === "reviewRuns" ? "run" : null;

type ReviewPaths = Awaited<ReturnType<typeof reviewDocumentPaths>>;
/** When a review written here last went to the record (the 2-minute cadence of a running one). */
const reviewWrittenAt = new Map<string, number>();

/** One project's items in one directory, for one pass. */
class ProjectItems {
  /** A note record's file name on this disk, where it differs from its key (NFD, case). */
  readonly names = new Map<string, string>();
  readonly skipped: FileSyncSkip[] = [];
  wrote = false;
  private readonly texts = new Map<string, string>();

  constructor(
    readonly config: ServerConfig,
    readonly records: BackOfficeStore,
    readonly scope: string,
    readonly actor: BackOfficeActor,
    readonly projectId: string,
    /** The project's notes and reviews switches as this computer knows them (null: unknown). */
    readonly shared: Record<"note" | "review", boolean | null>,
    readonly paths: ReviewPaths,
    readonly fileBase: FileBaseStore,
    readonly reviewBase: ReviewBaseStore,
    readonly now: () => number,
  ) {
    for (const statement of SCHEMA) records.db.exec(statement);
  }
  private get db() { return this.records.db; }

  rows(): Row[] {
    return this.db.all("SELECT * FROM project_item_records WHERE scope = ? AND project_id = ?", [this.scope, this.projectId]).map(row => RowSchema.parse(row));
  }
  private row(id: string): Row | null {
    const row = this.db.get("SELECT * FROM project_item_records WHERE scope = ? AND record_id = ?", [this.scope, id]);
    return row ? RowSchema.parse(row) : null;
  }
  private update(id: string, kind: ItemKind, key: string, change: RowChange) {
    this.db.run("INSERT INTO project_item_records (scope, record_id, project_id, kind, item_key) VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope, record_id) DO NOTHING",
      [this.scope, id, this.projectId, kind, key]);
    const fields = Object.entries(change);
    if (fields.length) this.db.run(`UPDATE project_item_records SET ${fields.map(([name]) => `${name} = ?`).join(", ")} WHERE scope = ? AND record_id = ?`,
      [...fields.map(([, value]) => value ?? null), this.scope, id]);
  }
  /** The project's item records in this directory, readable or not. */
  private itemRecords(): BackOfficeRecord[] {
    return projectRecords(this.records, this.scope, this.projectId);
  }
  private readable(id: string): BackOfficeRecord | null {
    const record = this.records.raw(this.scope, id);
    return record && ITEM_TYPES.includes(record.objectId) && record.values.project === this.projectId && this.records.role(this.scope, record, this.actor) !== null ? record : null;
  }
  private pathOf(kind: ItemKind, key: string, id: string) {
    return kind === "note" ? this.names.get(id) ?? key : `${REVIEW_SYNC_PREFIX}/${key}`;
  }
  /** Detached notes, by name key: their files stay and are not compared. */
  detachedNotes(): Set<string> {
    return new Set(this.rows().filter(row => row.kind === "note" && row.state === "detached").map(row => nameKey(this.pathOf("note", row.item_key, row.record_id))));
  }

  // --- Bodies --------------------------------------------------------------

  private bodyFile(record: BackOfficeRecord, kind: ItemKind): BackOfficeFile | null {
    return BackOfficeFilesSchema.safeParse(record.values[FILE_FIELD[kind]]).data?.[0] ?? null;
  }
  /** A record's body as this computer has it (a review's documents where they are here); null without one. A file not here yet comes down. */
  private async text(record: BackOfficeRecord): Promise<string | null> {
    const kind = kindOf(record.objectId);
    if (!kind) return null;
    if (kind === "note" && typeof record.values.body === "string") return record.values.body;
    const file = this.bodyFile(record, kind);
    if (!file) return null;
    const known = this.texts.get(file.id);
    if (known !== undefined) return known;
    const bytes = cachedFileIn(dirname(runtimeDbPath(this.config)), file, this.records, this.scope, this.actor)
      ?? await loadAttachedFile(this.config, this.scope, file, undefined, { store: this.records, actor: this.actor });
    const text = kind === "note" ? Buffer.from(bytes).toString("utf8") : this.paths.fromFirm(gunzipSync(bytes).toString("utf8"));
    this.texts.set(file.id, text);
    return text;
  }
  /** A record's version: the sha256 of its body here. A file's is kept by its sha256, so an unchanged one is never unpacked again. */
  private async version(record: BackOfficeRecord): Promise<string | null> {
    const kind = kindOf(record.objectId);
    if (!kind) return null;
    if (kind === "note" && typeof record.values.body === "string") return sha256(record.values.body);
    const file = this.bodyFile(record, kind);
    if (!file) return null;
    if (kind === "note") return file.sha256;
    const row = this.row(record.id);
    if (row?.here_file === file.sha256 && row.here_sha256) return row.here_sha256;
    const text = await this.text(record);
    if (text === null) return null;
    const version = sha256(text);
    if (row) this.update(record.id, row.kind, row.item_key, { here_file: file.sha256, here_sha256: version });
    return version;
  }

  // --- The adapter ---------------------------------------------------------

  /**
   * Where an item stands: its readable record, the version of a live one, and
   * the version it is listed at when its record is not here (as written or
   * last confirmed; null: not listed).
   */
  private async at(path: string) {
    const { kind, key } = locate(path);
    const id = projectItemRecordId(this.projectId, kind, key);
    const record = this.readable(id), row = this.row(id);
    const version = record && !record.archivedAt ? await this.version(record).catch(() => null) : null;
    // The firm refused what was written here after this pass settled: as written until the next one compares both.
    if (version !== null && row && row.written_sha256 !== null && version !== row.written_sha256) return { kind, key, id, record, row, version: null, frozen: row.written_sha256 };
    const frozen = record?.archivedAt || version !== null ? null : row?.written_sha256 ?? row?.confirmed_sha256 ?? null;
    return { kind, key, id, record, row, version, frozen };
  }

  private async listing(): Promise<{ path: string; version: string }[]> {
    const listed = new Map<string, { path: string; version: string }>();
    for (const record of this.itemRecords()) {
      const kind = kindOf(record.objectId);
      if (!kind || typeof record.values.itemKey !== "string") continue;
      const at = await this.at(this.pathOf(kind, record.values.itemKey, record.id));
      const version = at.version ?? at.frozen;
      if (version !== null) listed.set(record.id, { path: this.pathOf(kind, at.key, record.id), version });
    }
    for (const row of this.rows()) {
      const version = row.written_sha256 ?? row.confirmed_sha256;
      if (!listed.has(row.record_id) && !this.readable(row.record_id) && version !== null) listed.set(row.record_id, { path: this.pathOf(row.kind, row.item_key, row.record_id), version });
    }
    return [...listed.values()];
  }

  /** The values of an item's record for `text` (its body here): what differs from `existing`. */
  private values(kind: ItemKind, key: string, id: string, text: string, existing: BackOfficeRecord | null): { values: Record<string, BackOfficeValue>; here: string } {
    const file = (bytes: Buffer, contentType: BackOfficeFile["contentType"], name: string, here: string): BackOfficeValue => {
      if (existing && this.bodyFile(existing, kind)?.sha256 === sha256(bytes)) return existing.values[FILE_FIELD[kind]] ?? null;
      const made: BackOfficeFile = { id: randomUUID(), recordId: id, fieldId: FILE_FIELD[kind], name, size: bytes.byteLength, sha256: sha256(bytes), contentType };
      cacheFileIn(dirname(runtimeDbPath(this.config)), made, bytes, this.records, this.scope, this.actor, OBJECT[kind]);
      this.texts.set(made.id, here);
      return [made];
    };
    const item = { project: this.projectId, itemKey: key };
    let values: Record<string, BackOfficeValue>, here = text;
    if (kind === "note") {
      if (Buffer.byteLength(text) > BACK_OFFICE_FILE_LIMIT) throw tooLarge();
      values = { ...(existing ? {} : { name: noteTitleOf(key) || key }), ...item,
        ...(text.length <= NOTE_TEXT_MAX ? { body: text, bodyFile: null } : { body: null, bodyFile: file(Buffer.from(text), "text/markdown", key, text) }) };
    } else {
      const review = SavedReviewSchema.parse(JSON.parse(text));
      const firm = this.paths.toFirm(text);
      here = this.paths.fromFirm(firm);
      const packed = gzipSync(firm, { level: 9 });
      if (packed.byteLength > BACK_OFFICE_FILE_LIMIT) {
        this.skipped.push({ path: `${REVIEW_SYNC_PREFIX}/${key}`, reason: "too_large" });
        throw tooLarge();
      }
      const body = file(packed, "application/octet-stream", "review.json.gz", here);
      values = kind === "run"
        ? { ...(existing ? {} : { name: review.name }), ...item, review: projectItemRecordId(this.projectId, "review", `${key.slice(8, 44)}.json`), runFile: body }
        : { ...item, name: review.name, status: backOfficeReviewStatusLabel(review.status), documentCount: review.documents.length, columnCount: review.columns.length, reviewFile: body };
    }
    const changed = Object.fromEntries(Object.entries(values).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(existing?.values[field] ?? null)));
    return { values: changed, here };
  }

  /** The record's sharing, derived from the project's switch as the firm derives it (the firm decides). */
  private save(id: string, kind: ItemKind, existing: BackOfficeRecord | null, values: Record<string, BackOfficeValue>, archived?: boolean): BackOfficeRecord {
    const objectId = OBJECT[kind];
    const object = this.scope === "local" ? undefined : builtInBackOfficeObject(this.records.model(this.scope), objectId);
    const next = { id, objectId, ownerId: existing?.ownerId ?? this.actor.userId, values: { ...existing?.values, ...values } };
    const sharing = object && backOfficeContentSharing(object, next, this.shared[kind === "note" ? "note" : "review"] ?? existing?.sharing?.follows === true, null);
    this.wrote = true;
    return this.records.saveRecord(this.scope, this.actor, {
      id, objectId, revision: existing?.revision ?? 0, values, ...(existing ? {} : { create: true }), ...(archived === undefined ? {} : { archived }),
    }, undefined, undefined, { now: new Date(this.now()).toISOString(), ...(sharing ? { sharing } : {}) });
  }

  /** A write went to the record: confirmed at once in this computer's own directory (it has no queue), else once the firm has it. */
  private written(id: string, kind: ItemKind, key: string, saved: BackOfficeRecord, written: { sha256: string | null; here: string | null; archive: boolean }) {
    this.update(id, kind, key, this.scope === "local"
      ? { written_sha256: null, written_archive: 0, ...this.confirmation(saved, written.here) }
      : { written_sha256: written.sha256, written_archive: written.archive ? 1 : 0 });
    if (written.here !== null && kind !== "note") this.update(id, kind, key, { here_file: this.bodyFile(saved, kind)?.sha256 ?? null, here_sha256: sha256(written.here) });
  }

  /** Who may change the item: its record's role, or for a new one the project's. A note refused is kept beside (403); a review waits (409). */
  private requireEdit(kind: ItemKind, record: BackOfficeRecord | null) {
    const target = record ?? this.records.raw(this.scope, this.projectId);
    if (backOfficeRoleAllows(target && this.records.role(this.scope, target, this.actor), "edit")) return;
    throw kind === "note" ? new ApiError(403, "back_office_forbidden", "This project is shared with you to view only.") : stale();
  }

  private async put(path: string, text: string, condition: WriteCondition) {
    const at = await this.at(path);
    const current = at.record && !at.record.archivedAt ? at.version : null;
    if (at.frozen !== null || (condition.version !== undefined ? current !== condition.version : condition.createOnly === true && current !== null)) throw stale();
    // At most one queued change of an item's body: the next pass after the record round.
    if (this.queued(at.id)?.body) throw stale();
    this.requireEdit(at.kind, at.record);
    // An earlier run is kept as it was made.
    if (at.kind === "run" && at.record) throw stale();
    const { values, here } = this.values(at.kind, at.key, at.id, text, at.record);
    const written = `${runtimeDbPath(this.config)}\n${this.scope}\n${at.id}`;
    if (at.kind === "review") {
      const running = at.record?.values.status === "Running" && (values.status ?? at.record.values.status) === "Running";
      if (running && this.now() - (reviewWrittenAt.get(written) ?? -Infinity) < RUNNING_REVIEW_WRITE_MS) throw stale();
      reviewWrittenAt.set(written, this.now());
    }
    const saved = Object.keys(values).length || at.record?.archivedAt ? this.save(at.id, at.kind, at.record, values, at.record?.archivedAt ? false : undefined) : at.record;
    if (saved) this.written(at.id, at.kind, at.key, saved, { sha256: sha256(here), here, archive: false });
  }

  private async remove(path: string, condition?: WriteCondition) {
    const at = await this.at(path);
    if (at.frozen !== null) throw stale();
    if (!at.record || at.record.archivedAt) return;
    if ((condition?.version !== undefined && at.version !== condition.version) || this.queued(at.id)?.body) throw stale();
    this.requireEdit(at.kind, at.record);
    const saved = this.save(at.id, at.kind, at.record, {}, true);
    this.written(at.id, at.kind, at.key, saved, { sha256: null, here: await this.text(saved).catch(() => null), archive: true });
  }

  private async body(path: string): Promise<string> {
    const at = await this.at(path);
    const text = at.record && !at.record.archivedAt ? await this.text(at.record) : null;
    if (text === null) throw missing();
    return text;
  }

  adapter(): StorageAdapter {
    const within = async (path: string) => {
      const prefix = path ? `${path}/` : "";
      return (await this.listing()).filter(item => item.path.startsWith(prefix)).map(item => ({ ...entry(item.path, "file"), version: item.version }));
    };
    return {
      list: async (path, cursor) => pageEntries((await within(path)).filter(item => !item.path.slice(path ? path.length + 1 : 0).includes("/")), cursor),
      listFiles: async (path) => ({ entries: await within(path) }),
      stat: async (path) => {
        const at = await this.at(path);
        return at.version === null ? null : { size: 0, version: at.version };
      },
      read: async (path) => {
        const data = Buffer.from(await this.body(path));
        return { size: data.byteLength, version: sha256(data), data };
      },
      download: async (path, destination) => {
        if (destination === undefined) throw new ApiError(400, "storage_destination_required", "Download needs a destination.");
        const text = await this.body(path);
        await writeFile(destination, text, { flag: "wx" });
        return { size: Buffer.byteLength(text), version: sha256(text), sha256: sha256(text) };
      },
      write: (path, data, _type, condition) => this.put(path, data.toString("utf8"), condition),
      upload: async (path, source, _type, condition) => this.put(path, await readFile(source, "utf8"), condition),
      mkdir: async () => {},
      deleteFile: (path, condition) => this.remove(path, condition),
    };
  }

  // --- Settling against the firm -------------------------------------------

  /** The record's queued changes: whether one changes its body, archives it, or was refused. */
  private queued(id: string): { body: boolean; archive: boolean; refused: string[] } | null {
    const rows = this.db.all("SELECT id, data, error FROM bo_outbox WHERE scope = ? AND json_extract(data, '$.kind') = 'record' AND json_extract(data, '$.data.id') = ?", [this.scope, id]);
    if (!rows.length) return null;
    const state = { body: false, archive: false, refused: new Array<string>() };
    for (const row of rows) {
      const change = BackOfficeChangeSchema.parse(JSON.parse(String(row.data)));
      if (change.kind !== "record") continue;
      const record = BackOfficeRecordSchema.parse(change.data), body = BACK_OFFICE_BODY_FIELDS[record.objectId] ?? [];
      const refused = row.error != null;
      if (refused) state.refused.push(String(row.id));
      state.body ||= !refused && (change.changedFields ?? Object.keys(record.values)).some(field => body.includes(field));
      state.archive ||= !refused && Boolean(change.changedMetadata?.includes("archive"));
    }
    return state;
  }

  private confirmation(record: BackOfficeRecord, text: string | null): RowChange {
    return { confirmed_revision: record.revision, confirmed_sha256: text === null ? null : sha256(text),
      confirmed_body: text !== null && Buffer.byteLength(text) <= MERGEABLE_TEXT_MAX_BYTES ? text : null };
  }

  /** What file and record last agreed on is the body the firm last confirmed: the next pass merges against it. */
  private resetBase(row: Row) {
    const path = this.pathOf(row.kind, row.item_key, row.record_id);
    const agreed = row.confirmed_sha256 === null ? null : { path, sha256: row.confirmed_sha256, size: Buffer.byteLength(row.confirmed_body ?? ""), mtimeMs: 0 };
    if (row.kind === "note") {
      if (!agreed) return this.fileBase.drop(fileKey(path));
      this.fileBase.put(fileKey(path), agreed);
      this.fileBase.putText?.(fileKey(path), row.confirmed_body);
    } else if (!agreed) this.reviewBase.drop(path);
    else this.reviewBase.put(path, { ...agreed, content: row.kind === "review" ? row.confirmed_body : null });
  }

  /**
   * After a record round, before a pass (docs: design E2). `whole`: the firm's
   * directory was read whole, so a record not here is not readable here.
   */
  async settle(whole: boolean) {
    const known = new Set(this.rows().map(row => row.record_id));
    for (const record of this.itemRecords()) {
      const kind = kindOf(record.objectId);
      if (!known.has(record.id) && kind && typeof record.values.itemKey === "string" && this.readable(record.id)) this.update(record.id, kind, record.values.itemKey, {});
    }
    for (const row of this.rows()) {
      const id = row.record_id, record = this.readable(id), queued = this.queued(id);
      if (row.written_sha256 !== null || row.written_archive) {
        // Still going to the firm.
        if (queued?.body || (row.written_archive && queued?.archive)) continue;
        const confirmed = record !== null && (row.written_archive ? Boolean(record.archivedAt) : await this.version(record).catch(() => null) === row.written_sha256);
        // Refused and merged, refused, or dropped (a suspend, a sign-out): the next pass merges against what the firm confirmed.
        if (!confirmed) this.resetBase(row);
        const refused = Boolean(queued?.refused.length);
        if (queued?.refused.length) this.records.acknowledgeUploads(this.scope, this.actor, queued.refused);
        // A new item whose change was dropped before it went: new again, the next pass makes it once more.
        if (!confirmed && !record && row.confirmed_sha256 === null && !refused) {
          this.db.run("DELETE FROM project_item_records WHERE scope = ? AND record_id = ?", [this.scope, id]);
          continue;
        }
        this.update(id, row.kind, row.item_key, { written_sha256: null, written_archive: 0 });
      }
      if (whole && row.state === "detached" && record) {
        this.update(id, row.kind, row.item_key, { state: "active", detail: null });
        this.resetBase(row);
      }
      if (record && !queued?.body && record.revision !== row.confirmed_revision) {
        const text = await this.text(record).catch(() => undefined);
        if (text !== undefined) this.update(id, row.kind, row.item_key, this.confirmation(record, text));
      }
      if (whole && row.state === "active" && !record)
        this.update(id, row.kind, row.item_key, { state: "detached", detail: row.kind === "note" && row.confirmed_sha256 === null ? ITEM_NAME_TAKEN : ITEM_NOT_SHARED });
    }
  }
}

/** Where the files and a directory's records of a project last agreed: `items:<directory>:<project>`. */
const baseKey = (scope: string, projectId: string) => `items:${scope}:${projectId}`;
const migrated = (records: BackOfficeStore, scope: string, projectId: string) =>
  records.db.get("SELECT 1 FROM project_item_migration WHERE scope = ? AND project_id = ?", [scope, projectId]) !== undefined;

/**
 * Once per firm and project (design E4): what the old item sync last agreed
 * on with that firm becomes what the files and the firm's records agreed on,
 * and each item a row that firm confirmed. A note unchanged since then follows
 * the firm's record (archived there, it goes to the sync trash); one changed
 * here goes up or is merged. Nothing already here is overwritten, so a run cut
 * short before its guard is simply done again.
 */
function seedFromOldSync(records: BackOfficeStore, store: ProjectSyncStore, scope: string, projectId: string) {
  if (migrated(records, scope, projectId)) return;
  if (store.linkByProject(projectId)?.orgId === scope) {
    const notes = store.fileBase(projectId), reviews = store.reviewBase(projectId);
    const toNotes = store.fileBase(baseKey(scope, projectId)), toReviews = store.reviewBase(baseKey(scope, projectId));
    const there = { notes: toNotes.entries(), reviews: toReviews.entries() };
    const row = (kind: ItemKind, key: string, sha: string, body: string | null) => records.db.run(
      `INSERT INTO project_item_records (scope, record_id, project_id, kind, item_key, confirmed_sha256, confirmed_body) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, record_id) DO NOTHING`, [scope, projectItemRecordId(projectId, kind, key), projectId, kind, key, sha, body]);
    for (const [key, entry] of notes.entries()) {
      if (!isNote(entry.path)) continue;
      const text = notes.text?.(key) ?? null;
      if (!there.notes.has(key)) {
        toNotes.put(key, entry);
        toNotes.putText?.(key, text);
      }
      row("note", entry.path.normalize("NFC"), entry.sha256, text);
    }
    for (const [path, entry] of reviews.entries()) {
      const { kind, key } = locate(path);
      if (kind === "note") continue;
      if (!there.reviews.has(path)) toReviews.put(path, entry);
      row(kind, key, entry.sha256, kind === "review" ? entry.content : null);
    }
  }
  records.db.run("INSERT INTO project_item_migration (scope, project_id, done_at) VALUES (?, ?, ?) ON CONFLICT(scope, project_id) DO NOTHING", [scope, projectId, Date.now()]);
}

/**
 * The firm's directory holds the project's items again (design E5): this
 * computer's own copies of them go, each once its firm record is readable
 * here (or after a whole read). A field the firm added that was set on the
 * copy goes on top as one edit, when the firm has no value for it or the copy
 * changed later than the firm's record as it came (`received`, before this pass).
 */
function dropMirrors(items: ProjectItems, store: ProjectSyncStore, whole: boolean, received: Map<string, string>) {
  const { records, scope, actor, projectId } = items;
  const notes = store.fileBase(baseKey("local", projectId)), reviews = store.reviewBase(baseKey("local", projectId));
  for (const mirror of projectRecords(records, "local", projectId)) {
    const firm = records.raw(scope, mirror.id), kind = kindOf(mirror.objectId);
    const readable = firm !== null && records.canRead(scope, firm, actor);
    // An erased item stays erased here (its tombstone): nothing of it moves between directories.
    if (!kind || (!readable && !whole) || records.isErased("local", mirror.id)) continue;
    if (readable) {
      const own = BACK_OFFICE_ITEM_SCREEN_FIELDS[mirror.objectId] ?? [], fields = builtInBackOfficeObject(records.model(scope), mirror.objectId)?.fields ?? [];
      const later = Date.parse(mirror.updatedAt) > Date.parse(received.get(mirror.id) ?? "");
      const values = Object.fromEntries(Object.entries(mirror.values).filter(([field, value]) => !own.includes(field) && fields.some(other => other.id === field) &&
        JSON.stringify(value) !== JSON.stringify(firm.values[field] ?? null) && (later || (firm.values[field] ?? null) === null)));
      try {
        if (Object.keys(values).length) records.saveRecord(scope, actor, { id: firm.id, objectId: firm.objectId, revision: firm.revision, values });
      } catch (error) {
        console.warn("[project-items] A field changed on this computer could not go to the firm", error instanceof Error ? error.message : "unknown error");
      }
    }
    records.transaction(() => {
      records.db.run("DELETE FROM bo_records WHERE scope = 'local' AND id = ?", [mirror.id]);
      records.db.run("DELETE FROM project_item_records WHERE scope = 'local' AND record_id = ?", [mirror.id]);
    }, { actor, action: "projectItems.rejoin" });
    // What the files and the copy agreed on goes with it: the next copy is made from the files.
    const key = typeof mirror.values.itemKey === "string" ? mirror.values.itemKey : "";
    if (kind === "note") notes.drop(fileKey(items.names.get(mirror.id) ?? key));
    else reviews.drop(`${REVIEW_SYNC_PREFIX}/${key}`);
  }
}

/** A project's notes, reviews and earlier runs in a directory, readable or not. */
function projectRecords(records: BackOfficeStore, scope: string, projectId: string): BackOfficeRecord[] {
  return records.db.all(`SELECT data FROM bo_records WHERE scope = ? AND object_id IN (${ITEM_TYPES.map(() => "?").join(", ")}) AND json_extract(data, '$.values.project') = ?`,
    [scope, ...ITEM_TYPES, projectId]).map(row => BackOfficeRecordSchema.parse(JSON.parse(String(row.data))));
}

/** Notes on disk by their names there, one per name key; another with the same key stays and is listed. */
async function notesOnDisk(folder: string) {
  const entries: LocalEntry[] = [], clashes: string[] = [], seen = new Set<string>();
  for (const item of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    if (!item.isFile() || syncExcluded(item.name) || !isNote(item.name)) continue;
    if (seen.has(nameKey(item.name))) {
      clashes.push(item.name);
      continue;
    }
    seen.add(nameKey(item.name));
    const abs = join(folder, item.name), info = await stat(abs);
    entries.push({ path: item.name, abs, size: info.size, mtimeMs: info.mtimeMs });
  }
  return { entries, clashes };
}

/** A project's switch for its notes or reviews, as this computer has it (null: not linked here). */
function switchOf(records: BackOfficeStore, projectId: string, content: "notes" | "reviews"): boolean | null {
  const row = records.db.get("SELECT settings_json FROM project_links WHERE project_id = ? AND state = 'active'", [projectId]);
  if (!row) return null;
  const settings = z.object({ scope: z.record(z.string(), z.unknown()).optional() }).safeParse(JSON.parse(String(row.settings_json)));
  return settings.success && settings.data.scope?.[content] === true;
}

export type ProjectItemsOptions = {
  /** The firm's directory was read whole in the record round before (as syncTaskRecords). */
  complete?: boolean;
  /** The server run of the work that asks for the pass (sync-work.ts): a run that ended starts none. */
  signal?: AbortSignal;
  /** Only this project. */
  workspaceId?: string;
  /** Before a sign-out takes the firm's records: what changed here goes into them, the sign-out's upload sends it. */
  beforeSignOut?: boolean;
  /** The clock (tests): the cadence of a running review, conflict copy names. */
  now?: () => number;
  /** Whether this computer runs a review now (tests). */
  runningHere?: (workspacePath: string, reviewId: string) => boolean;
};
export type ItemSyncReport = { pending: number; skipped: FileSyncSkip[]; renamed: { from: string; to: string }[]; waiting: ErasedFileSkip[] };

const reports = new Map<string, ItemSyncReport>();
const running = new Map<string, Promise<void>>();
/** The run that follows the one running now, with what its callers asked for. */
const following = new Map<string, { promise: Promise<void>; options: ProjectItemsOptions }>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const reportKey = (config: ServerConfig, workspaceId: string) => `${config.configPath ?? "default"}\n${workspaceId}`;

/**
 * After a record round, and when a project's notes or reviews changed: every
 * layout 2 project's items settle and pass. One run at a time per computer: a
 * call while one runs is answered by the next run, which starts after it (it
 * may have read before the change); a record round soon when anything was written.
 */
export function syncProjectItemRecords(config: ServerConfig, options: ProjectItemsOptions = {}): Promise<void> {
  const signal = syncWorkSignal(config, options.signal);
  if (signal.aborted) return Promise.resolve();
  return syncWork(config, "notes and Tabular Reviews", syncProjectItemRecordsInTurn(config, { ...options, signal }));
}
function syncProjectItemRecordsInTurn(config: ServerConfig, options: ProjectItemsOptions): Promise<void> {
  const key = config.configPath ?? "default";
  const current = running.get(key);
  if (!current) {
    const run = syncNow(config, options).finally(() => running.delete(key));
    running.set(key, run);
    return run;
  }
  const next = following.get(key);
  if (next) {
    // The latest round's word on completeness counts; a sign-out's pass stays one; one project and another are all.
    // A call of another run (a new server's) has its own signal: the latest call's counts.
    next.options = { ...options, beforeSignOut: next.options.beforeSignOut || options.beforeSignOut,
      workspaceId: next.options.workspaceId === options.workspaceId ? options.workspaceId : undefined };
    return next.promise;
  }
  const entry: { options: ProjectItemsOptions; promise: Promise<void> } = { options, promise: current.catch(() => undefined).then(() => {
    following.delete(key);
    // Its run ended meanwhile: it does not start.
    if (entry.options.signal?.aborted) return;
    return syncProjectItemRecordsInTurn(config, entry.options);
  }) };
  following.set(key, entry);
  return entry.promise;
}

onSyncWorkStop(config => {
  const key = config.configPath ?? "default";
  clearTimeout(timers.get(key));
  timers.delete(key);
});

/** A pass soon, coalescing a burst of changes in a project's notes or reviews into one. */
export function scheduleProjectItemSync(config: ServerConfig, delayMs = 450): void {
  const key = config.configPath ?? "default";
  // The server's run ended: no timer.
  if (syncWorkSignal(config).aborted) return;
  clearTimeout(timers.get(key));
  const timer = setTimeout(() => {
    timers.delete(key);
    void syncProjectItemRecords(config).catch(() => undefined);
  }, delayMs);
  timer.unref?.();
  timers.set(key, timer);
}

async function syncNow(config: ServerConfig, options: ProjectItemsOptions): Promise<void> {
  let wrote = false;
  const stopping = syncWorkSignal(config, options.signal);
  for (const workspace of config.workspaces ?? []) {
    // The server's run ended: the other projects pass at its next start.
    if (stopping.aborted) return;
    if (workspace.workspaceType !== "local" || !workspace.path || (options.workspaceId !== undefined && workspace.id !== options.workspaceId)) continue;
    try {
      wrote = (await syncProject(config, workspace, options)) || wrote;
    } catch (error) {
      console.warn("[project-items] A project's notes and reviews could not be synced", error instanceof Error ? error.message : "unknown error");
    }
  }
  // Files of erased items of projects no longer here never come back: unless a project's folder cannot be read now.
  if (options.workspaceId === undefined && !stopping.aborted) await pruneErasedQueue(config).catch(() => undefined);
  if (wrote && !options.beforeSignOut) scheduleBackOfficeSync(config, undefined, stopping);
}

async function pruneErasedQueue(config: ServerConfig) {
  const kept = new Set<string>();
  for (const workspace of config.workspaces ?? []) {
    if (workspace.workspaceType !== "local" || !workspace.path) continue;
    if (!await stat(workspace.path).then(info => info.isDirectory(), () => false)) return;
    const projectId = (await layoutTwo(workspace))?.projectId;
    if (projectId) kept.add(projectId);
  }
  pruneErasedFiles((await taskStore(config)).records.db, kept);
}

/** One project: its directory, the settle step, then reviews and notes through the existing merge code. Answers whether a record was written. */
async function syncProject(config: ServerConfig, workspace: WorkspaceInfo, options: ProjectItemsOptions): Promise<boolean> {
  // Its storage moving (project-storage.ts): its notes and reviews pass once the move lets go of it.
  if (projectStorageMoving(workspace.path, "notes and Tabular Reviews", () => scheduleProjectItemSync(config))) return false;
  const projectId = (await layoutTwo(workspace))?.projectId;
  if (!projectId) return false;
  const tasks = await taskStore(config), records = tasks.records, connection = await readEigenweltConnection(config);
  // Nothing of an erased item stays or comes back: its files go, a new note under its name takes the next free one.
  const waiting = await settleErasedFiles(records, workspace.path, projectId, (options.now ?? Date.now)());
  const holds = (scope: string, actor: BackOfficeActor) => {
    const project = records.raw(scope, projectId);
    return project?.objectId === "projects" && !project.archivedAt && records.canRead(scope, project, actor);
  };
  // The firm's directory when it holds the project's record, else this computer's own.
  const firm = taskDirectoryOf(connection, tasks, "notes");
  const { scope, actor } = firm.scope !== "local" && holds(firm.scope, firm.actor) ? firm : LOCAL_TASK_DIRECTORY;
  // Its folder connections only in the firm's: project.json is this computer's copy of them (project-connection-records.ts).
  const folders = taskDirectoryOf(connection, tasks, "folderConnections");
  const connections = folders.scope !== "local" && holds(folders.scope, folders.actor)
    && await syncProjectConnections(config, workspace, projectId, records, folders, Boolean(options.complete) && records.rebaseState(folders.scope) === null);
  if (!holds(scope, actor)) return connections;
  const now = options.now ?? Date.now;
  const store = await projectSyncStore(config);
  const items = new ProjectItems(config, records, scope, actor, projectId, { note: switchOf(records, projectId, "notes"), review: switchOf(records, projectId, "reviews") },
    await reviewDocumentPaths(config, workspace), store.fileBase(baseKey(scope, projectId)), store.reviewBase(baseKey(scope, projectId)), now);
  if (scope !== "local") seedFromOldSync(records, store, scope, projectId);
  const folder = join(workspace.path, "Notes");
  await mkdir(folder, { recursive: true });
  const disk = await notesOnDisk(folder);
  for (const file of disk.entries) items.names.set(projectItemRecordId(projectId, "note", file.path), file.path);
  const whole = Boolean(options.complete) && scope !== "local" && records.rebaseState(scope) === null;
  await items.settle(whole);
  const received = new Map(projectRecords(records, scope, projectId).map(record => [record.id, record.updatedAt]));
  const remote = items.adapter();
  const label = connection.account?.userName ?? "LegalWork";
  const reviews = await syncProjectReviews({
    root: workspace.path, remote, base: items.reviewBase, reconcile: true, now: () => new Date(now()),
    runningHere: (id) => (options.runningHere ?? reviewRunActive)(workspace.path, id),
    excludes: (key) => erasedReviewFile(records, projectId, key),
    runner: { userId: connection.account?.userId ?? actor.userId, name: connection.account?.userName ?? null },
  });
  const detached = items.detachedNotes();
  const files = await syncProjectFiles({
    root: folder, stateRoot: workspace.path, remote, base: items.fileBase, includes: (path) => isNote(path) && !detached.has(nameKey(path)) && !records.erasedAnywhere(projectItemRecordId(projectId, "note", path)),
    localFiles: async () => disk.entries, shallow: true, reconcile: true, allowDeletions: false, label, maxFileBytes: BACK_OFFICE_FILE_LIMIT,
    settleMs: SETTLE_MS, now: () => new Date(now()),
  });
  for (const conflict of files.conflicts) store.addConflict(projectId, conflict.path, conflict.copyPath);
  if (scope !== "local") dropMirrors(items, store, whole, received);
  const rows = items.rows();
  const before = JSON.stringify(reports.get(reportKey(config, workspace.id)) ?? null);
  reports.set(reportKey(config, workspace.id), {
    pending: files.pending + reviews.pending + rows.filter(row => row.written_sha256 !== null || row.written_archive).length + unsentConnectionChanges(records.db, projectId),
    skipped: [
      ...disk.clashes.map((path): FileSyncSkip => ({ path, reason: "name_clash" })),
      ...items.skipped, ...files.skipped,
      ...rows.flatMap((row): FileSyncSkip[] => row.state === "detached" ? [{ path: row.kind === "note" ? items.names.get(row.record_id) ?? row.item_key : `${REVIEW_SYNC_PREFIX}/${row.item_key}`, reason: "failed", detail: row.detail ?? ITEM_NOT_SHARED }] : []),
    ],
    renamed: erasedNameRenames(records.db, projectId, now()),
    waiting,
  });
  const changedHere = files.downloaded + files.removedLocal + files.conflicts.length + reviews.downloaded + reviews.removedLocal > 0;
  if (changedHere || before !== JSON.stringify(reports.get(reportKey(config, workspace.id)))) noteProjectItemsSynced(config, workspace.id, changedHere);
  return items.wrote || connections;
}

/** What the last pass left of a project's notes and reviews: changes not at the firm yet, and what does not sync, with why. */
export function itemSyncReport(config: ServerConfig, workspaceId: string): ItemSyncReport {
  return reports.get(reportKey(config, workspaceId)) ?? { pending: 0, skipped: [], renamed: [], waiting: [] };
}

/**
 * A write to `relativePath` of a project's folder whose file is not there (project-item-erase.ts): a new note (`create`, the note
 * dialog) under an erased note's name takes the next free name; a save from an open editor follows the note to the name it got,
 * and is refused when the note was erased.
 */
export async function projectFileWritePath(config: ServerConfig, workspace: WorkspaceInfo, relativePath: string, create: boolean): Promise<string> {
  const parts = relativePath.split("/");
  if (parts.length !== 2 || parts[0] !== "Notes" || workspace.workspaceType !== "local" || !workspace.path) return relativePath;
  const projectId = (await layoutTwo(workspace))?.projectId;
  if (!projectId) return relativePath;
  const records = (await taskStore(config)).records;
  const name = create ? await newNoteName(records, workspace.path, projectId, parts[1]) : savedNoteName(records, projectId, parts[1]);
  if (name === null) throw new ApiError(409, "note_erased", "This note was erased.");
  return `Notes/${name}`;
}

/** Right after an erase here: the files of erased notes and reviews in every project on this computer. */
export async function removeErasedItemFiles(config: ServerConfig): Promise<void> {
  const records = (await taskStore(config)).records;
  for (const workspace of config.workspaces ?? []) {
    // What cannot go now waits for the project's next pass, which says so.
    await (async () => {
      const projectId = workspace.workspaceType === "local" && workspace.path ? (await layoutTwo(workspace))?.projectId : undefined;
      if (projectId) await removeErasedFiles(records.db, workspace.path, projectId);
    })().catch(() => undefined);
  }
}

/**
 * How many of a project's notes and reviews here the firm `orgId` lacks (for
 * removing a copy and for sign-out): files that differ from what they last
 * agreed on with that firm's records (before the move, with the old item
 * sync), and changes of its records not sent yet. Unchanged files are not read.
 */
export async function unsentItemChanges(config: ServerConfig, workspace: WorkspaceInfo, orgId: string): Promise<number> {
  const projectId = (await layoutTwo(workspace))?.projectId;
  if (!projectId) return 0;
  const records = (await taskStore(config)).records, store = await projectSyncStore(config);
  for (const statement of SCHEMA) records.db.exec(statement);
  const key = migrated(records, orgId, projectId) ? baseKey(orgId, projectId) : projectId;
  const base = store.fileBase(key).entries(), seen = new Set<string>();
  let changed = 0;
  for (const file of (await notesOnDisk(join(workspace.path, "Notes"))).entries) {
    const known = base.get(fileKey(file.path));
    seen.add(fileKey(file.path));
    // A time that moved alone is no change: the content says.
    if (!known || known.size !== file.size || (known.mtimeMs !== file.mtimeMs && await hashFile(file.abs) !== known.sha256)) changed += 1;
  }
  for (const [path, entry] of base) if (isNote(entry.path) && !seen.has(path)) changed += 1;
  // A queued change carries the fields it changes: the record here says whose item it is.
  const queued = records.db.get(`SELECT COUNT(*) AS count FROM bo_outbox o JOIN bo_records r ON r.scope = o.scope AND r.id = json_extract(o.data, '$.data.id')
    WHERE o.scope = ? AND json_extract(o.data, '$.kind') = 'record' AND r.object_id IN (${[...ITEM_TYPES, "folderConnections"].map(() => "?").join(", ")})
      AND json_extract(r.data, '$.values.project') = ?`, [orgId, ...ITEM_TYPES, "folderConnections", projectId]);
  return changed + await pendingReviewChanges(workspace.path, store.reviewBase(key)) + Number(queued?.count ?? 0) + unsentConnectionChanges(records.db, projectId);
}
