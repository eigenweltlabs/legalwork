import { moveFileAcrossVolumes } from "./project-storage-file-move.js";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, sep } from "node:path";

import { ApiError } from "./errors.js";
import type { StorageAdapter } from "./file-storage/common.js";
import { MERGEABLE_TEXT_MAX_BYTES, mergeableText, mergeText } from "./text-merge.js";

/**
 * One project folder kept in step with a remote copy of its documents.
 *
 * Every file is compared three ways: as it is here, as it is remotely, and
 * as both sides last agreed (the "base", kept by the caller). Whichever side
 * moved away from the base is the change, and it goes to the other side:
 *
 *   changed here only            → uploaded, naming the version it replaces
 *   changed remotely only        → downloaded over the unchanged local file
 *   deleted here only            → deleted remotely (that version only)
 *   deleted remotely only        → moved to .legalwork/sync-trash here
 *   deleted on one side, edited
 *   on the other                 → the edit wins and comes back
 *   edited differently on both   → text a person writes (notes) is merged,
 *                                  as Git merges; otherwise, or where both
 *                                  changed the same words, the remote version
 *                                  keeps the name and this computer's version
 *                                  is kept beside it as a copy, which then
 *                                  syncs like any new file
 *
 * Nothing is overwritten or removed without the other side's version being
 * the one last seen: uploads and remote deletes are conditional, and a local
 * file is only replaced if it has not changed since it was read. Whatever is
 * refused as stale is settled on the next reconcile. Many deletions made here
 * at once (an emptied or swapped folder) are held back until the user
 * confirms them.
 *
 * Talks to the remote only through a StorageAdapter that lists versions, so
 * it is the same for the Eigenwelt platform and any other connected storage.
 */

export type FileBase = { path: string; sha256: string; size: number; mtimeMs: number };

/** What both sides last agreed on, per file key (see `fileKey`). */
export type FileBaseStore = {
  entries(): Map<string, FileBase>;
  put(key: string, entry: FileBase): void;
  drop(key: string): void;
  /** For text that is merged (`mergeableText`): its agreed content, the base of a merge; null when not kept. */
  text?(key: string): string | null;
  putText?(key: string, text: string | null): void;
};

export type FileSyncOptions = {
  signal?: AbortSignal;
  root: string;
  stateRoot?: string;
  remote: Pick<StorageAdapter, "listFiles" | "download" | "upload" | "deleteFile">;
  base: FileBaseStore;
  /** Whether a project-relative path is part of what this project syncs. */
  includes: (path: string) => boolean;
  /**
   * List the remote and settle both sides. Without it only local changes are
   * pushed, each conditional on the base: cheap, and enough while nothing
   * changed remotely.
   */
  reconcile: boolean;
  /** Deletions over the safety threshold were confirmed by the user. */
  allowDeletions: boolean;
  /** Names this computer's copy in a conflict, e.g. the member's name. */
  label: string;
  maxFileBytes: number;
  /** A file changed more recently than this is still being written; it waits. */
  settleMs?: number;
  now?: () => Date;
  /** False when folder policy blocks this file scan. */
  enabled?: boolean;
  /**
   * The remote's batch protocol, when it has one: a round's uploads and
   * deletions then go to it together (see project-sync-v2.ts) instead of one
   * file at a time through `remote`.
   */
  batch?: BatchRemote | null;
  /** The folder's files as change tracking keeps them (project-local-tree.ts); without it the folder is walked. */
  localFiles?: () => Promise<Iterable<LocalEntry>>;
  /** The sha256 of a file (from a cache, in a worker); without it read here. */
  hash?: (file: LocalEntry) => Promise<string>;
  /** Told of every file this round writes, moves or removes here, as it is afterwards (null: gone). */
  onWrite?: (path: string, after: { size: number; mtimeMs: number } | null) => void;
  /** Only the folder's own files, not its subfolders' (a folder of Legal storage: each subfolder syncs on its own). */
  shallow?: boolean;
};

/** A file of the project folder: project-relative path (`/`, NFC), where it is, size and modification time. */
export type LocalEntry = { path: string; abs: string; size: number; mtimeMs: number };

/** One upload of a batch: the file as it was read, and the version it replaces (null: none). */
export type BatchPut = {
  key: string;
  path: string;
  abs: string;
  sha256: string;
  size: number;
  mtimeMs: number;
  contentType: string;
  ifMatch: string | null;
};
export type BatchDelete = { key: string; path: string; ifMatch: string };
/**
 * What became of one file of a batch: synced (the remote holds this content
 * now), deleted, a conflict (the remote moved on: settled by the next
 * reconcile, as a refused write is), to be tried again in the next round, or
 * refused for good.
 */
export type BatchOutcome =
  | { status: "synced" }
  | { status: "deleted" }
  | { status: "conflict" }
  | { status: "retry"; detail: string }
  | { status: "rejected"; tooLarge: boolean; detail: string };
export type BatchRemote = {
  apply(puts: BatchPut[], deletes: BatchDelete[]): Promise<Map<string, BatchOutcome>>;
};

export type FileSyncConflict = { path: string; copyPath: string };
export type FileSyncSkip = { path: string; reason: "too_large" | "name_clash" | "failed"; detail?: string };

export type FileSyncResult = {
  /** Changed on both sides and merged: in place here, and at the firm. */
  merged: number;
  uploaded: number;
  downloaded: number;
  removedRemote: number;
  removedLocal: number;
  conflicts: FileSyncConflict[];
  skipped: FileSyncSkip[];
  /** Local deletions held back by the safety threshold. */
  heldDeletions: number;
  /** A conditional write found a newer remote version: reconcile next time. */
  stale: boolean;
  /** Local changes still not uploaded (held, skipped, still being written, stale). */
  pending: number;
  /** Files still being written, or to be sent again: a round soon takes them. */
  waiting: boolean;
};

/**
 * Never synced: hidden files and folders (the app's own `.legalwork` and
 * `.opencode`, `.git`, `.DS_Store`), Office lock files and temporary
 * downloads, and Windows folder clutter.
 */
export function syncExcluded(name: string): boolean {
  return (
    name.startsWith(".") ||
    name.startsWith("~$") ||
    /\.(tmp|crdownload|part|partial)$/i.test(name) ||
    /^(thumbs\.db|desktop\.ini)$/i.test(name)
  );
}

/**
 * A remote path that stays inside the project folder on every system: `/`
 * separated, no empty, hidden, `.` or `..` segment, no backslash, drive colon
 * or control character. Anything else from the remote is ignored.
 */
export function safeRemotePath(path: string): boolean {
  if (!path || /[\\:\x00-\x1f\x7f]/.test(path) || path.startsWith("/")) return false;
  return path.split("/").every((part) => part.length > 0 && part.length <= 255 && !syncExcluded(part));
}

/** Files are told apart without case, as the platform and two of the three desktop systems do. */
export function fileKey(path: string): string {
  return path.toLowerCase();
}

type LocalFile = LocalEntry;

export const MAX_LOCAL_FILES = 50_000;
/** Files hashed at once (in workers, when the caller hashes there). */
const HASH_CONCURRENCY = 4;
/**
 * Downloads at once. Each costs a request the platform counts against its
 * per-user `transfer` limit (1,200 a minute per server instance): six at a
 * time stay below it.
 */
const DOWNLOAD_CONCURRENCY = 6;
/** What a document is sent as; the platform keeps it with the file. */
const CONTENT_TYPE = "application/octet-stream";

/** Run `work` on every item, at most `limit` at once; the first failure stops it after the running ones end. */
export async function eachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const failures: unknown[] = [];
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (failures.length === 0 && next < items.length) {
      const item = items[next++];
      try {
        await work(item);
      } catch (error) {
        failures.push(error);
      }
    }
  }));
  if (failures.length > 0) throw failures[0];
}

/**
 * Every file below `folder` (project-relative to `root`), without what is
 * never synced (`syncExcluded`) and without following links: a link out of
 * the folder must not sync what it points at.
 */
export async function walkLocal(root: string, folder = root, accept: (path: string) => boolean = () => true, shallow = false): Promise<LocalEntry[]> {
  const entries: LocalEntry[] = [];
  const folders = [folder];
  while (folders.length > 0) {
    const current = folders.pop() ?? folder;
    for (const item of await readdir(current, { withFileTypes: true })) {
      if (syncExcluded(item.name)) continue;
      const abs = join(current, item.name);
      if (item.isDirectory() && !shallow) folders.push(abs);
      if (!item.isFile()) continue;
      const path = relative(root, abs).split(sep).join("/").normalize("NFC");
      if (!accept(path)) continue;
      const info = await stat(abs);
      entries.push({ path, abs, size: info.size, mtimeMs: info.mtimeMs });
      if (entries.length > MAX_LOCAL_FILES) {
        throw new ApiError(413, "project_too_many_files", `A synced project holds at most ${MAX_LOCAL_FILES} files.`);
      }
    }
  }
  return entries;
}

function scanLocal(entries: Iterable<LocalEntry>, includes: (path: string) => boolean) {
  const files = new Map<string, LocalFile>();
  const clashes: string[] = [];
  const unsyncable: string[] = [];
  for (const { path, abs, size, mtimeMs } of entries) {
    if (!includes(path)) continue;
    // A name another system cannot hold (a colon, say) stays here, and says so.
    if (!safeRemotePath(path)) {
      unsyncable.push(path);
      continue;
    }
    const key = fileKey(path);
    if (files.has(key)) {
      clashes.push(path);
      continue;
    }
    files.set(key, { path, abs, size, mtimeMs });
    if (files.size > MAX_LOCAL_FILES) {
      throw new ApiError(413, "project_too_many_files", `A synced project holds at most ${MAX_LOCAL_FILES} files.`);
    }
  }
  return { files, clashes, unsyncable };
}

export async function hashFile(abs: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(abs)) hash.update(chunk);
  return hash.digest("hex");
}

type Action = "none" | "upload" | "download" | "delete-remote" | "delete-local" | "conflict" | "adopt" | "forget";

/**
 * What to do with one file, from its version here (L), remotely (R) and as
 * last agreed (B); null is "not there". Exported for the tests: this table is
 * the whole of the sync's policy.
 */
export function decide(local: string | null, remote: string | null, base: string | null): Action {
  if (local === remote) {
    if (local === null) return base === null ? "none" : "forget";
    return base === local ? "none" : "adopt";
  }
  if (base === null) {
    if (local === null) return "download";
    if (remote === null) return "upload";
    return "conflict";
  }
  if (remote === base) return local === null ? "delete-remote" : "upload";
  if (local === base) return remote === null ? "delete-local" : "download";
  // Both moved: an edit beats a deletion, two different edits keep both.
  if (local === null) return "download";
  if (remote === null) return "upload";
  return "conflict";
}

/** `Klage.pdf` → `Klage (Anna Muster, 2026-09-25 14.03).pdf`, numbered if that exists too. */
export function conflictCopyPath(path: string, label: string, at: Date, taken: (path: string) => boolean): string {
  const extension = extname(path);
  const stem = path.slice(0, path.length - extension.length);
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}.${pad(at.getMinutes())}`;
  const cleanLabel = label.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").trim() || "LegalWork";
  for (let index = 1; ; index++) {
    const candidate = `${stem} (${cleanLabel}, ${stamp}${index > 1 ? ` ${index}` : ""})${extension}`;
    if (!taken(candidate)) return candidate;
  }
}

/** Move a file of the project into the sync trash, as sync does with what it removes here. */
export async function moveToSyncTrash(root: string, path: string, at: Date = new Date(), stateRoot = root): Promise<void> {
  const target = join(stateRoot, ".legalwork", "sync-trash", at.toISOString().replace(/[:.]/g, "-"), ...path.split("/"));
  await mkdir(dirname(target), { recursive: true });
  await moveFileAcrossVolumes(join(root, ...path.split("/")), target);
}

/** How long files removed by sync stay recoverable in `.legalwork/sync-trash`. */
const TRASH_KEEP_MS = 30 * 86_400_000;

async function pruneTrash(root: string, at: Date): Promise<void> {
  const trash = join(root, ".legalwork", "sync-trash");
  const entries = await readdir(trash).catch(() => []);
  for (const name of entries) {
    // Folder names are the round's ISO time with ":" and "." made "-".
    const stamp = Date.parse(name.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "$1:$2:$3.$4Z"));
    if (Number.isFinite(stamp) && at.getTime() - stamp > TRASH_KEEP_MS) {
      await rm(join(trash, name), { recursive: true, force: true });
    }
  }
}

/** Only failures of this one file are skipped; anything else stops the round. */
function fileLevel(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status === 404 || error.status === 409 || error.status === 413 || error.status === 400 || error.status === 403;
}

const refused = (error: unknown) => error instanceof ApiError && error.status === 403;

function isStale(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 409 || error.status === 404);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function syncProjectFiles(options: FileSyncOptions): Promise<FileSyncResult> {
  const { root, remote, base, includes, label, maxFileBytes } = options;
  const now = options.now ?? (() => new Date());
  const settleMs = options.settleMs ?? 2_000;
  const result: FileSyncResult = {
    merged: 0,
    uploaded: 0,
    downloaded: 0,
    removedRemote: 0,
    removedLocal: 0,
    conflicts: [],
    skipped: [],
    heldDeletions: 0,
    stale: false,
    pending: 0,
    waiting: false,
  };

  if (options.enabled === false) return result;
  const stateRoot = options.stateRoot || root;
  const workDir = join(stateRoot, ".legalwork", "sync-tmp");
  await rm(workDir, { recursive: true, force: true });
  await pruneTrash(stateRoot, now());
  // One folder per round, so nothing moved to the trash replaces an earlier copy.
  const trashDir = join(stateRoot, ".legalwork", "sync-trash", now().toISOString().replace(/[:.]/g, "-"));

  const { files: local, clashes, unsyncable } = scanLocal(options.localFiles ? await options.localFiles() : await walkLocal(root, root, includes, options.shallow), includes);
  for (const path of clashes) result.skipped.push({ path, reason: "name_clash" });
  for (const path of unsyncable) result.skipped.push({ path, reason: "failed", detail: "unsupported file name" });

  const bases = base.entries();
  for (const [key, entry] of bases) {
    // Out of scope now (the owner stopped syncing that kind of file): the
    // file stays wherever it is and is simply no longer compared.
    if (!includes(entry.path)) {
      base.drop(key);
      bases.delete(key);
    }
  }

  const remoteFiles = new Map<string, { path: string; version: string }>();
  if (options.reconcile) {
    if (!remote.listFiles) throw new ApiError(400, "storage_listing_unsupported", "This storage cannot list a folder's files at once.");
    let cursor: string | undefined;
    do {
      const page = await remote.listFiles("", cursor);
      for (const item of page.entries) {
        if (item.kind !== "file" || item.version === undefined || !safeRemotePath(item.path) || !includes(item.path)) continue;
        remoteFiles.set(fileKey(item.path), { path: item.path, version: item.version });
      }
      cursor = page.nextCursor;
    } while (cursor);
  } else {
    // Unlisted: the remote is taken to be as last agreed. Any write the
    // remote refuses as stale sends the next round into a reconcile.
    for (const [key, entry] of bases) remoteFiles.set(key, { path: entry.path, version: entry.sha256 });
  }

  // This side's version of each file; unchanged size and time since the last
  // agreement means unchanged content, so only changed files are read.
  const localVersion = new Map<string, string>();
  const busy = new Set<string>();
  const settledBefore = now().getTime() - settleMs;
  const toHash: [string, LocalFile][] = [];
  for (const [key, file] of local) {
    const known = bases.get(key);
    if (known && known.size === file.size && known.mtimeMs === file.mtimeMs) {
      localVersion.set(key, known.sha256);
      continue;
    }
    if (file.mtimeMs > settledBefore) {
      busy.add(key);
      result.waiting = true;
      continue;
    }
    toHash.push([key, file]);
  }
  const hash = options.hash ?? ((file: LocalFile) => hashFile(file.abs));
  await eachLimited(toHash, HASH_CONCURRENCY, async ([key, file]) => {
    options.signal?.throwIfAborted();
    try {
      localVersion.set(key, await hash(file));
    } catch (error) {
      options.signal?.throwIfAborted();
      busy.add(key);
      result.skipped.push({ path: file.path, reason: "failed", detail: messageOf(error) });
    }
  });

  const keys = new Set([...local.keys(), ...remoteFiles.keys(), ...bases.keys()]);
  const plan: { key: string; action: Action; localSha: string | null }[] = [];
  for (const key of keys) {
    // Still being written (or unreadable): not a deletion, not a change — later.
    if (busy.has(key)) {
      result.pending += 1;
      continue;
    }
    const localSha = localVersion.get(key) ?? null;
    const action = decide(localSha, remoteFiles.get(key)?.version ?? null, bases.get(key)?.sha256 ?? null);
    if (action !== "none") plan.push({ key, action, localSha });
  }

  // A file moved here is a deletion and an upload of the same content: a rename, not a loss.
  const uploadedContent = new Set(plan.flatMap((step) => (step.action === "upload" && step.localSha ? [step.localSha] : [])));
  const deletions = plan.filter((step) => step.action === "delete-remote" && !uploadedContent.has(bases.get(step.key)?.sha256 ?? "")).length;
  const holdDeletions = !options.allowDeletions && deletions > Math.max(10, Math.floor(bases.size / 2));
  if (holdDeletions) result.heldDeletions = deletions;

  const takenPaths = new Set([...local.keys(), ...remoteFiles.keys()]);
  const extraUploads: string[] = [];
  const written = (path: string, after: { size: number; mtimeMs: number } | null) => options.onWrite?.(path, after);

  // A file moved at the firm arrives as a removal and a new path with the same
  // content: the file here moves along instead of being fetched again.
  const movedFrom = new Map<string, string>();
  const unchangedHere = new Map<string, string>();
  for (const step of plan) {
    const file = local.get(step.key);
    if (step.action === "delete-local" && file && step.localSha) unchangedHere.set(step.localSha, step.key);
  }
  for (const step of plan) {
    const version = remoteFiles.get(step.key)?.version;
    const from = version === undefined ? undefined : unchangedHere.get(version);
    if (step.action !== "download" || local.has(step.key) || from === undefined) continue;
    movedFrom.set(step.key, from);
    unchangedHere.delete(version ?? "");
  }
  const movedAway = new Set(movedFrom.values());

  /** Keep what both sides now agree a text says, if it is one that is merged. */
  const rememberText = async (key: string, path: string, abs: string, sha256: string): Promise<void> => {
    if (!base.putText || !mergeableText(path)) return;
    const bytes = await readFile(abs).catch(() => null);
    const agreed = bytes && bytes.byteLength <= MERGEABLE_TEXT_MAX_BYTES && createHash("sha256").update(bytes).digest("hex") === sha256;
    base.putText(key, agreed ? bytes.toString("utf8") : null);
  };

  /**
   * Both sides changed a text: merge the two against what they last agreed
   * on, in place here and at the firm. False when it cannot be merged (no
   * agreed text kept, or both changed the same words): the copy it is.
   */
  const mergeBoth = async (key: string, file: LocalFile, remoteFile: { path: string; version: string }): Promise<boolean> => {
    const agreed = mergeableText(file.path) && file.size <= MERGEABLE_TEXT_MAX_BYTES ? (base.text?.(key) ?? null) : null;
    if (agreed === null) return false;
    await mkdir(workDir, { recursive: true });
    const temporary = join(workDir, randomUUID());
    try {
      const received = await remote.download(remoteFile.path, temporary);
      if (received.sha256 !== remoteFile.version) {
        result.stale = true;
        return true;
      }
      const merged = mergeText(agreed, await readFile(file.abs, "utf8"), await readFile(temporary, "utf8"));
      if (merged === null) return false;
      // Only over the file this round read: one saved meanwhile waits for the next round.
      const current = await stat(file.abs);
      if (current.size !== file.size || current.mtimeMs !== file.mtimeMs) {
        result.stale = true;
        return true;
      }
      await writeFile(temporary, merged, "utf8");
      await moveFileAcrossVolumes(temporary, file.abs);
      const placed = await stat(file.abs);
      written(file.path, placed);
      const sha256 = createHash("sha256").update(merged).digest("hex");
      await remote.upload(file.path, file.abs, "application/octet-stream", { version: remoteFile.version });
      base.put(key, { path: file.path, sha256, size: placed.size, mtimeMs: placed.mtimeMs });
      base.putText?.(key, merged);
      result.merged += 1;
      result.downloaded += 1;
      result.uploaded += 1;
      return true;
    } finally {
      await rm(temporary, { force: true });
    }
  };

  const placeDownload = async (key: string, targetPath: string, expected: LocalFile | null): Promise<void> => {
    const remoteFile = remoteFiles.get(key);
    if (!remoteFile) return;
    await mkdir(workDir, { recursive: true });
    const temporary = join(workDir, randomUUID());
    try {
      const received = await remote.download(remoteFile.path, temporary);
      // The listed version, by its hash, or as the remote names what it listed (a provider's eTag whose hash
      // only this download tells): else it changed between the listing and the download, next reconcile.
      if (received.sha256 !== remoteFile.version && received.version !== remoteFile.version) {
        result.stale = true;
        return;
      }
      const target = join(root, ...targetPath.split("/"));
      // The local file must still be the one this round read, or absent.
      const current = await stat(target).catch(() => null);
      if (expected === null ? current !== null : current === null || current.size !== expected.size || current.mtimeMs !== expected.mtimeMs) {
        result.stale = true;
        return;
      }
      await mkdir(dirname(target), { recursive: true });
      await moveFileAcrossVolumes(temporary, target);
      const placed = await stat(target);
      written(targetPath, placed);
      base.put(key, { path: targetPath, sha256: received.sha256, size: placed.size, mtimeMs: placed.mtimeMs });
      await rememberText(key, targetPath, target, received.sha256);
      result.downloaded += 1;
    } finally {
      await rm(temporary, { force: true });
    }
  };

  const removeEmptyFolders = async (from: string): Promise<void> => {
    let folder = dirname(from);
    while (folder.startsWith(root + sep) && folder !== root) {
      try {
        await rmdir(folder);
      } catch {
        return;
      }
      folder = dirname(folder);
    }
  };

  /** A file moved at the firm, moved here: only the file this round read, and only onto nothing. */
  const moveHere = async (key: string, from: string): Promise<void> => {
    const source = local.get(from);
    const remoteFile = remoteFiles.get(key);
    if (!source || !remoteFile) return;
    const target = join(root, ...remoteFile.path.split("/"));
    const current = await stat(source.abs).catch(() => null);
    if (!current || current.size !== source.size || current.mtimeMs !== source.mtimeMs || (await stat(target).catch(() => null)) !== null) {
      result.stale = true;
      return;
    }
    await mkdir(dirname(target), { recursive: true });
    await moveFileAcrossVolumes(source.abs, target);
    await removeEmptyFolders(source.abs);
    const placed = await stat(target);
    written(source.path, null);
    written(remoteFile.path, placed);
    base.drop(from);
    base.put(key, { path: remoteFile.path, sha256: remoteFile.version, size: placed.size, mtimeMs: placed.mtimeMs });
    await rememberText(key, remoteFile.path, target, remoteFile.version);
    result.downloaded += 1;
    result.removedLocal += 1;
  };

  // With a batch protocol, uploads and remote deletions are collected and go together after the loop.
  const batchPuts: BatchPut[] = [];
  const batchDeletes: BatchDelete[] = [];
  type Step = (typeof plan)[number];
  const pathOf = (key: string) => local.get(key)?.path ?? remoteFiles.get(key)?.path ?? bases.get(key)?.path ?? key;

  const run = async ({ key, action, localSha }: Step): Promise<void> => {
    const file = local.get(key) ?? null;
    const remoteFile = remoteFiles.get(key) ?? null;
    const known = bases.get(key) ?? null;
    const path = pathOf(key);
    switch (action) {
      case "adopt":
        if (file && localSha) {
          base.put(key, { path: file.path, sha256: localSha, size: file.size, mtimeMs: file.mtimeMs });
          await rememberText(key, file.path, file.abs, localSha);
        }
        break;
      case "forget":
        base.drop(key);
        break;
      case "upload": {
        if (!file || !localSha) break;
        if (file.size > maxFileBytes) {
          result.skipped.push({ path, reason: "too_large" });
          result.pending += 1;
          break;
        }
        const version = remoteFile?.version;
        if (options.batch) {
          batchPuts.push({ key, path: file.path, abs: file.abs, sha256: localSha, size: file.size, mtimeMs: file.mtimeMs, contentType: CONTENT_TYPE, ifMatch: version ?? null });
          break;
        }
        await remote.upload(file.path, file.abs, CONTENT_TYPE, version === undefined ? { createOnly: true } : { version });
        base.put(key, { path: file.path, sha256: localSha, size: file.size, mtimeMs: file.mtimeMs });
        await rememberText(key, file.path, file.abs, localSha);
        result.uploaded += 1;
        break;
      }
      case "download": {
        const from = movedFrom.get(key);
        if (from !== undefined) await moveHere(key, from);
        else await placeDownload(key, file?.path ?? path, file);
        break;
      }
      case "delete-remote":
        if (holdDeletions || !known) {
          result.pending += 1;
          break;
        }
        if (options.batch) {
          batchDeletes.push({ key, path: known.path, ifMatch: known.sha256 });
          break;
        }
        if (!remote.deleteFile) throw new ApiError(400, "storage_delete_unsupported", "This storage cannot delete files.");
        await remote.deleteFile(known.path, { version: known.sha256 });
        base.drop(key);
        result.removedRemote += 1;
        break;
      case "delete-local": {
        if (!file || movedAway.has(key)) break;
        const trashed = join(trashDir, ...file.path.split("/"));
        await mkdir(dirname(trashed), { recursive: true });
        await moveFileAcrossVolumes(file.abs, trashed);
        written(file.path, null);
        await removeEmptyFolders(file.abs);
        base.drop(key);
        result.removedLocal += 1;
        break;
      }
      case "conflict": {
        if (!file || !remoteFile) break;
        if (await mergeBoth(key, file, remoteFile)) break;
        const copyPath = conflictCopyPath(file.path, label, now(), (candidate) => takenPaths.has(fileKey(candidate)));
        takenPaths.add(fileKey(copyPath));
        const copyAbs = join(root, ...copyPath.split("/"));
        await moveFileAcrossVolumes(file.abs, copyAbs);
        written(copyPath, await stat(copyAbs).catch(() => null));
        written(file.path, null);
        await placeDownload(key, file.path, null);
        result.conflicts.push({ path: file.path, copyPath });
        extraUploads.push(copyPath);
        break;
      }
      case "none":
        break;
    }
  };

  /** The remote said it is busy (429): the files still to send or fetch wait for a round a little later. */
  let throttled = false;
  const transfers = new Set<Action>(["upload", "download", "delete-remote", "conflict"]);
  /** One step of the plan: a failure of this file alone is noted, anything else stops the round. */
  const attempt = async (step: Step): Promise<void> => {
    options.signal?.throwIfAborted();
    if (throttled && transfers.has(step.action)) {
      result.pending += 1;
      return;
    }
    try {
      await run(step);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof ApiError && error.status === 429) {
        throttled = true;
        result.waiting = true;
        result.pending += 1;
        return;
      }
      if (!fileLevel(error)) throw error;
      // Not this user's to change there: the remote version comes back, and an edit made here stays beside it.
      const file = local.get(step.key), remoteFile = remoteFiles.get(step.key);
      if (refused(error) && remoteFile && (step.action === "upload" || step.action === "delete-remote")) {
        try {
          if (file) {
            const copyPath = conflictCopyPath(file.path, label, now(), (candidate) => takenPaths.has(fileKey(candidate)));
            takenPaths.add(fileKey(copyPath));
            const copyAbs = join(root, ...copyPath.split("/"));
            await moveFileAcrossVolumes(file.abs, copyAbs);
            written(copyPath, await stat(copyAbs).catch(() => null));
            written(file.path, null);
            result.conflicts.push({ path: file.path, copyPath });
          }
          base.drop(step.key);
          await placeDownload(step.key, remoteFile.path, null);
          return;
        } catch (again) {
          if (!fileLevel(again)) throw again;
        }
      }
      if (isStale(error)) result.stale = true;
      else result.skipped.push({ path: pathOf(step.key), reason: error instanceof ApiError && error.status === 413 ? "too_large" : "failed", detail: messageOf(error) });
      if (step.action === "upload" || step.action === "delete-remote" || step.action === "conflict") result.pending += 1;
    }
  };

  /** What the batch did with each file: as a write of the first version would have ended. */
  const settleBatch = async (puts: BatchPut[], deletes: BatchDelete[], outcomes: Map<string, BatchOutcome>): Promise<void> => {
    const refused = (path: string, outcome: BatchOutcome | undefined) => {
      result.pending += 1;
      if (outcome?.status === "conflict") result.stale = true;
      else if (outcome?.status === "rejected") result.skipped.push({ path, reason: outcome.tooLarge ? "too_large" : "failed", detail: outcome.detail });
      else result.waiting = true;
    };
    for (const put of puts) {
      const outcome = outcomes.get(put.key);
      if (outcome?.status !== "synced") {
        refused(put.path, outcome);
        continue;
      }
      base.put(put.key, { path: put.path, sha256: put.sha256, size: put.size, mtimeMs: put.mtimeMs });
      await rememberText(put.key, put.path, put.abs, put.sha256);
      result.uploaded += 1;
    }
    for (const entry of deletes) {
      const outcome = outcomes.get(entry.key);
      if (outcome?.status !== "deleted") {
        refused(entry.path, outcome);
        continue;
      }
      base.drop(entry.key);
      result.removedRemote += 1;
    }
  };

  // Downloads run side by side; everything else in order.
  const downloads: Step[] = [];
  for (const step of plan) {
    if (step.action === "download" && !movedFrom.has(step.key)) downloads.push(step);
    else await attempt(step);
  }
  await eachLimited(downloads, DOWNLOAD_CONCURRENCY, attempt);
  if (options.batch && (batchPuts.length > 0 || batchDeletes.length > 0)) {
    options.signal?.throwIfAborted();
    await settleBatch(batchPuts, batchDeletes, await options.batch.apply(batchPuts, batchDeletes));
  }

  // This computer's side of each conflict, as a new file under its own name.
  const copies: BatchPut[] = [];
  for (const copyPath of extraUploads) {
    options.signal?.throwIfAborted();
    const abs = join(root, ...copyPath.split("/"));
    try {
      const info = await stat(abs);
      const sha256 = await hash({ path: copyPath, abs, size: info.size, mtimeMs: info.mtimeMs });
      if (options.batch) {
        copies.push({ key: fileKey(copyPath), path: copyPath, abs, sha256, size: info.size, mtimeMs: info.mtimeMs, contentType: CONTENT_TYPE, ifMatch: null });
        continue;
      }
      await remote.upload(copyPath, abs, CONTENT_TYPE, { createOnly: true });
      base.put(fileKey(copyPath), { path: copyPath, sha256, size: info.size, mtimeMs: info.mtimeMs });
      result.uploaded += 1;
    } catch (error) {
      if (!fileLevel(error)) throw error;
      result.pending += 1;
      if (isStale(error)) result.stale = true;
    }
  }
  if (options.batch && copies.length > 0) await settleBatch(copies, [], await options.batch.apply(copies, []));

  await rm(workDir, { recursive: true, force: true });
  return result;
}
