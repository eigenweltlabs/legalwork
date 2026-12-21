import { watch, type FSWatcher } from "node:fs";
import { onSyncWorkStop, syncWork, syncWorkSignal } from "../sync-work.js";
import { hashInWorker } from "../file-hash-worker.js";
import { mkdir, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { PROJECT_MAX_FILE_BYTES } from "../eigenwelt-projects.js";
import { ApiError } from "../errors.js";
import type { StorageAdapter } from "../file-storage/common.js";
import { fileKey, MAX_LOCAL_FILES, safeRemotePath, syncExcluded, syncProjectFiles, type FileBase, type FileBaseStore } from "../project-file-sync.js";
import { openSqlite, runtimeDbPath, type SqliteHandle } from "../runtime-db.js";
import type { ServerConfig } from "../types.js";
import { ensureDir } from "../utils.js";

/**
 * Legal storage folders mirrored on this computer for the agent (mirrors.ts).
 * Connected storage is never mirrored (file-storage/cloud-connections.ts);
 * the cloud tables below stay only so older databases open unchanged.
 * No sync engine of its own: a round is `syncProjectFiles` over the
 * source's view of the folder, then the folders likewise; one round at a
 * time per mirror (timer, watcher and explicit triggers queue behind each
 * other).
 *
 * Nothing here is deleted. A mirror no project connects any more pushes what
 * it holds, then its folder moves to `.retired/<time>-<id>` beside the
 * mirrors (kept 30 days), and only once nothing is pending, held,
 * conflicting or skipped. A mirror folder found without a record of what was
 * agreed is moved there too rather than sent up as it is.
 */

const ROUND_MS = 60_000;
const WATCH_DEBOUNCE_MS = 2_000;
const RETIRED_KEEP_MS = 30 * 86_400_000;

const SCHEMA = [
  // Each Legal storage folder projects here connected, as last seen: the ids and names from the top down to it, and the caller's role there. Mirrors resolve from it offline.
  `CREATE TABLE IF NOT EXISTS legal_storage_folders (
    folder_id TEXT PRIMARY KEY NOT NULL, ids_json TEXT NOT NULL, names_json TEXT NOT NULL, permission TEXT NOT NULL
  )`,
  // The mirrors here (of every kind) and how their last round ended; `allow_deletions`: the user confirmed the deletions held back, for the next round.
  `CREATE TABLE IF NOT EXISTS legal_storage_mirrors (
    folder_id TEXT PRIMARY KEY NOT NULL, synced_at INTEGER, pending INTEGER NOT NULL DEFAULT 1, settled INTEGER NOT NULL DEFAULT 0, last_error TEXT,
    allow_deletions INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'legal-storage'
  )`,
  // What a mirror's files and the source last agreed on (project-file-sync.ts's base).
  `CREATE TABLE IF NOT EXISTS legal_storage_mirror_files (
    mirror_id TEXT NOT NULL, path_key TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms REAL NOT NULL,
    PRIMARY KEY (mirror_id, path_key)
  )`,
  // The folders both sides had after the last round: one gone on one side was deleted there.
  `CREATE TABLE IF NOT EXISTS legal_storage_mirror_folders (
    mirror_id TEXT NOT NULL, path_key TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (mirror_id, path_key)
  )`,
  // Folders a file was opened from in its own app (Files): synced here like projects' folders while lately opened.
  `CREATE TABLE IF NOT EXISTS legal_storage_opened (folder_id TEXT PRIMARY KEY NOT NULL, opened_at INTEGER NOT NULL)`,
  // A cloud mirror's connection and folder.
  `CREATE TABLE IF NOT EXISTS cloud_mirror_refs (mirror_id TEXT PRIMARY KEY NOT NULL, connection_id TEXT NOT NULL, path TEXT NOT NULL)`,
  // What a cloud file's content is (its sha256), by how the provider lists it (`listed`: its eTag, or time and size)
  // and the version a conditional write names (`version`, from a download); `checked`: the provider's stat version
  // just after this computer wrote it, until the listing that shows it is learned.
  `CREATE TABLE IF NOT EXISTS cloud_mirror_versions (
    connection_id TEXT NOT NULL, path_key TEXT NOT NULL, listed TEXT, sha256 TEXT NOT NULL, version TEXT NOT NULL, checked TEXT,
    PRIMARY KEY (connection_id, path_key)
  )`,
];
const MIGRATIONS = [
  // Tables from before held deletions could be confirmed, and before cloud mirrors.
  "ALTER TABLE legal_storage_mirrors ADD COLUMN allow_deletions INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE legal_storage_mirrors ADD COLUMN kind TEXT NOT NULL DEFAULT 'legal-storage'",
];

type MirrorRow = { syncedAt: number | null; pending: number; settled: boolean; error: string | null };
export type FolderBase = { entries(): Map<string, string>; put(path: string): void; drop(path: string): void };

export class MirrorStore {
  constructor(readonly db: SqliteHandle) {}

  mirrorIds(kind: string): string[] {
    return this.db.all("SELECT folder_id FROM legal_storage_mirrors WHERE kind = ?", [kind]).map((row) => String(row.folder_id));
  }
  mirror(id: string): MirrorRow | null {
    const row = this.db.get("SELECT * FROM legal_storage_mirrors WHERE folder_id = ?", [id]);
    return row ? {
      syncedAt: typeof row.synced_at === "number" ? row.synced_at : null, pending: Number(row.pending), settled: row.settled === 1,
      error: typeof row.last_error === "string" ? row.last_error : null,
    } : null;
  }
  addMirror(id: string, kind: string) {
    this.db.run("INSERT INTO legal_storage_mirrors (folder_id, kind) VALUES (?, ?) ON CONFLICT(folder_id) DO NOTHING", [id, kind]);
  }
  allowDeletions(id: string) {
    this.db.run("UPDATE legal_storage_mirrors SET allow_deletions = 1 WHERE folder_id = ?", [id]);
  }
  /** Whether the user confirmed held deletions, for this round only. */
  takeAllowDeletions(id: string): boolean {
    const allowed = this.db.get("SELECT allow_deletions FROM legal_storage_mirrors WHERE folder_id = ?", [id])?.allow_deletions === 1;
    if (allowed) this.db.run("UPDATE legal_storage_mirrors SET allow_deletions = 0 WHERE folder_id = ?", [id]);
    return allowed;
  }
  saveRound(id: string, round: { pending: number; settled: boolean }) {
    this.db.run("UPDATE legal_storage_mirrors SET synced_at = ?, pending = ?, settled = ?, last_error = NULL WHERE folder_id = ?", [Date.now(), round.pending, round.settled ? 1 : 0, id]);
  }
  saveError(id: string, error: string) {
    this.db.run("UPDATE legal_storage_mirrors SET settled = 0, last_error = ? WHERE folder_id = ?", [error, id]);
  }
  hasBase(id: string): boolean {
    return Boolean(this.db.get("SELECT 1 AS found FROM legal_storage_mirror_files WHERE mirror_id = ? LIMIT 1", [id])
      ?? this.db.get("SELECT 1 AS found FROM legal_storage_mirror_folders WHERE mirror_id = ? LIMIT 1", [id]));
  }
  clearBase(id: string) {
    this.db.run("DELETE FROM legal_storage_mirror_files WHERE mirror_id = ?", [id]);
    this.db.run("DELETE FROM legal_storage_mirror_folders WHERE mirror_id = ?", [id]);
  }
  dropMirror(id: string) {
    this.clearBase(id);
    this.db.run("DELETE FROM legal_storage_mirrors WHERE folder_id = ?", [id]);
    this.db.run("DELETE FROM cloud_mirror_refs WHERE mirror_id = ?", [id]);
  }
  base(id: string): FileBaseStore {
    return {
      entries: () => new Map(this.db.all("SELECT * FROM legal_storage_mirror_files WHERE mirror_id = ?", [id]).map((row): [string, FileBase] => [
        String(row.path_key), { path: String(row.path), sha256: String(row.sha256), size: Number(row.size), mtimeMs: Number(row.mtime_ms) },
      ])),
      put: (key, entry) => this.db.run(`INSERT INTO legal_storage_mirror_files (mirror_id, path_key, path, sha256, size, mtime_ms) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(mirror_id, path_key) DO UPDATE SET path = excluded.path, sha256 = excluded.sha256, size = excluded.size, mtime_ms = excluded.mtime_ms`,
      [id, key, entry.path, entry.sha256, entry.size, entry.mtimeMs]),
      drop: (key) => this.db.run("DELETE FROM legal_storage_mirror_files WHERE mirror_id = ? AND path_key = ?", [id, key]),
    };
  }
  folders(id: string): FolderBase {
    return {
      entries: () => new Map(this.db.all("SELECT path_key, path FROM legal_storage_mirror_folders WHERE mirror_id = ?", [id]).map((row): [string, string] => [String(row.path_key), String(row.path)])),
      put: (path) => this.db.run("INSERT INTO legal_storage_mirror_folders (mirror_id, path_key, path) VALUES (?, ?, ?) ON CONFLICT(mirror_id, path_key) DO UPDATE SET path = excluded.path", [id, fileKey(path), path]),
      // The folder and everything in it.
      drop: (path) => this.db.run("DELETE FROM legal_storage_mirror_folders WHERE mirror_id = ? AND (path_key = ? OR substr(path_key, 1, ?) = ?)", [id, fileKey(path), fileKey(path).length + 1, `${fileKey(path)}/`]),
    };
  }
}

const stores = new Map<string, Promise<MirrorStore>>();
export function mirrorStore(config: ServerConfig): Promise<MirrorStore> {
  const path = runtimeDbPath(config);
  const existing = stores.get(path);
  if (existing) return existing;
  const opened = (async () => {
    await ensureDir(dirname(path));
    const db = await openSqlite(path);
    db.exec("PRAGMA busy_timeout = 5000");
    for (const statement of SCHEMA) db.exec(statement);
    for (const statement of MIGRATIONS) {
      try {
        db.exec(statement);
      } catch {
        // There already.
      }
    }
    return new MirrorStore(db);
  })();
  stores.set(path, opened);
  return opened;
}

/** What a mirror's round sees of its source, and may do there. */
export type RoundRemote = Pick<StorageAdapter, "listFiles" | "download" | "upload" | "deleteFile"> & {
  /** The folders there: listed at the round's start, and those made since. */
  folders(): string[];
  makeFolder(path: string): Promise<unknown>;
  /**
   * A folder deleted here, removed there (to the trash where the source has
   * one) once nothing is in it there any more, judged afresh: "kept" while
   * something is (`agreed`: the folders both had), "refused" when it is not
   * the user's to remove.
   */
  removeFolder(path: string, agreed: Map<string, string>): Promise<"removed" | "kept" | "refused">;
};
export type MirrorView = {
  remote: RoundRemote;
  /** Nothing goes up (the user may only read there). */
  readOnly: boolean;
  /** Files there, against the most a mirror keeps. */
  fileCount: number;
  /** Anything there at all: a mirror folder here without a record is kept aside rather than sent up then. */
  hasContent: boolean;
  /** The folder's name, for messages. */
  name: string;
  /** What of the mirror is its own: not the folders of mirrors nested in it. */
  includes: (path: string) => boolean;
};
/** A source of mirrors: where they are, and one round's view of a mirror's folder there. */
export type MirrorKind = {
  name: string;
  root(config: ServerConfig): string;
  stateDir(config: ServerConfig, id: string): string;
  /** Opens a round's view of a mirror's folder (`wanted`: the mirrors the demand needs) and runs `run` within it. */
  open<T>(config: ServerConfig, id: string, wanted: Set<string>, run: (view: MirrorView) => Promise<T>): Promise<T>;
};

type Mirror = {
  id: string; timer: ReturnType<typeof setInterval>; watcher: FSWatcher | null; debounce: ReturnType<typeof setTimeout> | null;
  /** The rounds run one after another; `next` is the round waiting, which every new trigger joins. */
  queue: Promise<void>; next: Promise<void> | null;
  pending: number;
  /** Deletions made here the last round held back, until the user allows them. */
  held: number;
};
/**
 * One kind's mirrors on one server. `demand`: what was last asked (as JSON;
 * null until asked). `wanted`: the mirrors the demand needs, once arranged.
 * `abort` ends running rounds when the mirrors stop.
 */
export type MirrorSet = { demand: string | null; wanted: Set<string>; arranged: boolean; mirrors: Map<string, Mirror>; arranging: Promise<void>; abort: AbortController };
const sets = new Map<string, MirrorSet>();
export function mirrorSet(kind: MirrorKind, config: ServerConfig): MirrorSet {
  const key = `${kind.name}\n${runtimeDbPath(config)}`;
  const found = sets.get(key) ?? { demand: null, wanted: new Set<string>(), arranged: false, mirrors: new Map<string, Mirror>(), arranging: Promise.resolve(), abort: new AbortController() };
  // The server's run ended (sync-work.ts): a set asked for now is stopped, and none is kept.
  if (syncWorkSignal(config).aborted) {
    found.abort.abort();
    return found;
  }
  sets.set(key, found);
  return found;
}

/** Told when a mirror has everything after it had not: projects can now work in it. */
const readyListeners = new Set<(config: ServerConfig) => void>();
export function onMirrorReady(listener: (config: ServerConfig) => void): void {
  readyListeners.add(listener);
}

export const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const retiredRoot = (kind: MirrorKind, config: ServerConfig) => join(kind.root(config), ".retired");

/** Queues `arrange` (which says what is wanted) behind the last arrangement. */
export function rearrange(kind: MirrorKind, config: ServerConfig, demand: string, wanted: () => Promise<Set<string>>): void {
  const set = mirrorSet(kind, config);
  set.demand = demand;
  set.arranging = set.arranging.then(async () => {
    if (set.abort.signal.aborted) return;
    const store = await mirrorStore(config);
    set.wanted = await wanted();
    set.arranged = true;
    for (const id of set.wanted) store.addMirror(id, kind.name);
    for (const id of store.mirrorIds(kind.name)) {
      start(kind, config, set, id, store);
      // Wanted no more: a round pushes what it holds, then it goes.
      if (!set.wanted.has(id)) void enqueue(kind, config, id);
    }
    // Retired mirrors are kept a while, then go.
    for (const name of await readdir(retiredRoot(kind, config)).catch(() => [])) {
      const at = Number(name.split("-")[0]);
      if (Number.isFinite(at) && Date.now() - at > RETIRED_KEEP_MS) await rm(join(retiredRoot(kind, config), name), { recursive: true, force: true });
    }
  }).catch((error: unknown) => {
    console.warn(`[${kind.name}] Mirrors could not be arranged.`, messageOf(error));
  });
  void syncWork(config, "Legal storage mirrors", set.arranging);
}

function start(kind: MirrorKind, config: ServerConfig, set: MirrorSet, id: string, store: MirrorStore): void {
  if (set.mirrors.has(id)) return;
  const row = store.mirror(id);
  const mirror: Mirror = {
    id, watcher: null, debounce: null, queue: Promise.resolve(), next: null,
    pending: row && row.syncedAt !== null ? row.pending : 1, held: 0,
    timer: setInterval(() => void enqueue(kind, config, id), ROUND_MS),
  };
  mirror.timer.unref?.();
  set.mirrors.set(id, mirror);
  void enqueue(kind, config, id);
}

/** A round for a mirror, joining the one waiting; resolves when it ran. */
export function enqueue(kind: MirrorKind, config: ServerConfig, id: string): Promise<void> {
  const set = mirrorSet(kind, config);
  const mirror = set.mirrors.get(id);
  if (!mirror || set.abort.signal.aborted) return Promise.resolve();
  if (mirror.next) return mirror.next;
  const next = mirror.queue.then(() => {
    mirror.next = null;
    return round(kind, config, set, mirror);
  });
  mirror.next = next;
  mirror.queue = next.catch(() => undefined);
  return syncWork(config, "Legal storage mirror round", next);
}

/** Changes here start a round soon. */
function watchMirror(kind: MirrorKind, config: ServerConfig, mirror: Mirror, dir: string): void {
  if (mirror.watcher) return;
  try {
    mirror.watcher = watch(dir, { recursive: true }, (_event, name) => {
      const last = String(name ?? "").split(/[\\/]/).at(-1);
      if (!last || syncExcluded(last)) return;
      if (mirror.debounce) clearTimeout(mirror.debounce);
      mirror.debounce = setTimeout(() => {
        mirror.debounce = null;
        void enqueue(kind, config, mirror.id);
      }, WATCH_DEBOUNCE_MS);
      mirror.debounce.unref?.();
    });
    mirror.watcher.on("error", () => {
      mirror.watcher?.close();
      mirror.watcher = null;
    });
  } catch {
    // Not watchable here: the timer still covers it.
  }
}

function stop(mirror: Mirror): void {
  clearInterval(mirror.timer);
  if (mirror.debounce) clearTimeout(mirror.debounce);
  mirror.watcher?.close();
  mirror.watcher = null;
}

/** A mirror's folder, and its sync's own, out of the way: kept a while in `.retired`, never deleted at once. */
async function moveAside(kind: MirrorKind, config: ServerConfig, id: string, dir: string): Promise<void> {
  const target = join(retiredRoot(kind, config), `${Date.now()}-${id}`);
  await mkdir(retiredRoot(kind, config), { recursive: true });
  await rename(dir, target);
  await rename(kind.stateDir(config, id), join(target, ".legalwork-sync")).catch(() => undefined);
}

/** The folders here, as paths in the mirror; hidden ones and those of nested mirrors are not the mirror's. */
async function localFolders(dir: string, includes: (path: string) => boolean): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const walk = async (path: string) => {
    for (const item of await readdir(path ? join(dir, ...path.split("/")) : dir, { withFileTypes: true }).catch(() => [])) {
      const child = path ? `${path}/${item.name}` : item.name;
      if (!item.isDirectory() || syncExcluded(item.name) || !safeRemotePath(child) || !includes(`${child}/`)) continue;
      found.set(fileKey(child), child);
      await walk(child);
    }
  };
  await walk("");
  return found;
}

/** Removes a folder here if nothing but empty folders is in it; false when something stays. */
async function removeEmpty(path: string): Promise<boolean> {
  for (const item of await readdir(path, { withFileTypes: true }).catch(() => [])) if (item.isDirectory()) await removeEmpty(join(path, item.name));
  await rmdir(path).catch(() => undefined);
  return !(await stat(path).then(() => true, () => false));
}

/**
 * Folders, as files are synced: new on one side → made on the other; gone on
 * one side that both had → gone on the other (there once nothing is in it
 * there any more). `before`: the folders here before the files' round,
 * which removes folders it emptied.
 */
async function syncFolders(input: { dir: string; remote: RoundRemote; agreed: FolderBase; before: Map<string, string>; includes: (path: string) => boolean; readOnly: boolean }): Promise<void> {
  const { dir, remote, agreed, before, includes, readOnly } = input;
  const there = new Map(remote.folders().filter((path) => safeRemotePath(path) && includes(`${path}/`)).map((path) => [fileKey(path), path]));
  const known = agreed.entries();
  const gone: string[] = [];
  for (const [key, path] of there) {
    if (!before.has(key) && known.has(key) && !readOnly) gone.push(path);
    else agreed.put(path);
    // New there: here too, also inside a folder deleted here (what is new wins over a deletion, as for files).
    if (!before.has(key) && !known.has(key)) await mkdir(join(dir, ...path.split("/")), { recursive: true });
  }
  for (const [key, path] of before) {
    if (there.has(key)) continue;
    // Gone there: here too, unless something not synced is in it.
    if (known.has(key)) {
      if (await removeEmpty(join(dir, ...path.split("/")))) agreed.drop(path);
    } else if (!readOnly) {
      await remote.makeFolder(path);
      agreed.put(path);
    }
  }
  for (const [key, path] of known) if (!there.has(key) && !before.has(key)) agreed.drop(path);
  // Deleted here: gone there, the outermost first, once nothing is in it there (deletions held back, a colleague's new file).
  const removed: string[] = [];
  for (const path of [...gone].sort((left, right) => left.length - right.length)) {
    const key = fileKey(path);
    if (removed.some((outer) => key.startsWith(`${outer}/`))) continue;
    const outcome = await remote.removeFolder(path, known);
    if (outcome === "removed") {
      removed.push(key);
      agreed.drop(path);
    }
    // Not this user's to delete: it comes back here.
    if (outcome === "refused") await mkdir(join(dir, ...path.split("/")), { recursive: true });
  }
  // Every folder both have is here, also those the files' round emptied and removed; not those deleted here and still waiting.
  const waiting = gone.map(fileKey);
  for (const [key, path] of agreed.entries()) {
    if (!waiting.some((outer) => key === outer || key.startsWith(`${outer}/`))) await mkdir(join(dir, ...path.split("/")), { recursive: true });
  }
}

async function round(kind: MirrorKind, config: ServerConfig, set: MirrorSet, mirror: Mirror): Promise<void> {
  const signal = set.abort.signal;
  // Gone, or stopped, meanwhile.
  if (set.mirrors.get(mirror.id) !== mirror || signal.aborted) return;
  const store = await mirrorStore(config);
  try {
    await kind.open(config, mirror.id, set.wanted, async (view) => {
      if (view.fileCount > MAX_LOCAL_FILES)
        throw new ApiError(413, "mirror_too_many_files", `“${view.name}” holds more than ${MAX_LOCAL_FILES.toLocaleString("en")} files, more than this computer keeps a copy of. Connect a folder inside it instead.`);
      const dir = join(kind.root(config), mirror.id);
      const here = await readdir(dir).catch(() => null);
      // Gone here (removed by hand, say): it comes down again, and nothing is deleted there.
      if (here === null) store.clearBase(mirror.id);
      // Here without a record of what was agreed (lost, or left behind): kept aside rather than sent up as it is.
      else if (here.length > 0 && !store.hasBase(mirror.id) && view.hasContent) {
        mirror.watcher?.close();
        mirror.watcher = null;
        await moveAside(kind, config, mirror.id, dir);
      }
      await mkdir(dir, { recursive: true });
      watchMirror(kind, config, mirror, dir);
      const before = await localFolders(dir, view.includes);
      const account = (await readEigenweltConnection(config)).account;
      const result = await syncProjectFiles({
        root: dir, stateRoot: kind.stateDir(config, mirror.id), remote: view.remote, base: store.base(mirror.id), includes: view.includes, reconcile: true, signal,
        allowDeletions: store.takeAllowDeletions(mirror.id), label: account?.userName?.trim() || account?.userEmail?.trim() || "LegalWork", maxFileBytes: PROJECT_MAX_FILE_BYTES,
        // Hashed off the service's own thread, as project sync does: a large folder must not hold up its requests.
        hash: (file) => hashInWorker(file.abs, signal),
      });
      await syncFolders({ dir, remote: view.remote, agreed: store.folders(mirror.id), before, includes: view.includes, readOnly: view.readOnly });
      if (signal.aborted) return;
      // Held deletions are pending too.
      const was = mirror.pending;
      mirror.pending = result.pending;
      mirror.held = result.heldDeletions;
      if (was !== 0 && mirror.pending === 0) for (const listener of readyListeners) listener(config);
      const settled = mirror.pending === 0 && !result.stale && result.conflicts.length === 0 && result.skipped.length === 0;
      store.saveRound(mirror.id, { pending: mirror.pending, settled });
      if (settled && !set.wanted.has(mirror.id)) {
        // Failing, it stays a mirror: the next round tries again.
        mirror.watcher?.close();
        mirror.watcher = null;
        await moveAside(kind, config, mirror.id, dir);
        stop(mirror);
        set.mirrors.delete(mirror.id);
        store.dropMirror(mirror.id);
      }
    });
  } catch (error) {
    if (!signal.aborted && store.mirror(mirror.id)) store.saveError(mirror.id, messageOf(error));
  }
}

/** Runs a round now for these mirrors, one at a time per mirror; resolves when done. */
export async function syncMirrorIds(kind: MirrorKind, config: ServerConfig, ids?: string[]): Promise<void> {
  const set = mirrorSet(kind, config);
  await set.arranging;
  await Promise.all([...new Set(ids ?? set.mirrors.keys())].map((id) => enqueue(kind, config, id)));
}

/** The user confirmed the deletions a mirror held back: the next round sends them; resolves when it ran. */
export async function allowDeletions(kind: MirrorKind, config: ServerConfig, id: string): Promise<void> {
  (await mirrorStore(config)).allowDeletions(id);
  await enqueue(kind, config, id);
}

/** A mirror's uploads and downloads not done yet (held deletions included), and its held deletions; null without the mirror. */
export function mirrorCounts(kind: MirrorKind, config: ServerConfig, id: string): { pending: number; held: number } | null {
  const mirror = mirrorSet(kind, config).mirrors.get(id);
  return mirror ? { pending: mirror.pending, held: mirror.held } : null;
}

// The server's run ending (sync-work.ts), every mirror here stops too.
onSyncWorkStop(stopAllMirrors);
/** Stops every mirror of every kind here (server shutdown): running rounds end, timers and watchers too. Asking again starts them. */
export function stopAllMirrors(config: ServerConfig): void {
  for (const [key, set] of sets) {
    if (!key.endsWith(`\n${runtimeDbPath(config)}`)) continue;
    set.abort.abort();
    for (const mirror of set.mirrors.values()) stop(mirror);
    sets.delete(key);
  }
}
