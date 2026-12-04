import { watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DmsRole } from "@legalwork/types/legal-storage";
import { z } from "zod";

import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { PROJECT_MAX_FILE_BYTES } from "../eigenwelt-projects.js";
import { ApiError } from "../errors.js";
import { fileKey, MAX_LOCAL_FILES, safeRemotePath, syncExcluded, syncProjectFiles, type FileBase, type FileBaseStore } from "../project-file-sync.js";
import { openSqlite, runtimeDbPath, type SqliteHandle } from "../runtime-db.js";
import type { ServerConfig } from "../types.js";
import { ensureDir } from "../utils.js";
import { legalStorage, type LegalStorage } from "./client.js";
import { mirrorAdapter, type MirrorAdapter } from "./mirror-adapter.js";

/**
 * Legal storage folders on this computer, for the agent (docs §3, §6): each
 * folder a project here connects is mirrored at `<runtime dir>/Legal
 * storage/<folderId>/`, unless a folder above it is connected too and holds
 * it (its path there syncs, and the mirror may push what it may): then it is
 * that mirror's subfolder, so nothing is synced twice. No sync engine of its
 * own: a round is `syncProjectFiles` over the folder's tree at the firm
 * (mirror-adapter.ts), then the folders likewise; one round at a time per
 * mirror (timer, watcher and explicit triggers queue behind each other).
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
  // Each folder projects here connected, as last seen: the ids and names from the top down to it, and the caller's role there. Mirrors resolve from it offline.
  `CREATE TABLE IF NOT EXISTS legal_storage_folders (
    folder_id TEXT PRIMARY KEY NOT NULL, ids_json TEXT NOT NULL, names_json TEXT NOT NULL, permission TEXT NOT NULL
  )`,
  // The mirrors here and how their last round ended; `allow_deletions`: the user confirmed the deletions held back, for the next round.
  `CREATE TABLE IF NOT EXISTS legal_storage_mirrors (
    folder_id TEXT PRIMARY KEY NOT NULL, synced_at INTEGER, pending INTEGER NOT NULL DEFAULT 1, settled INTEGER NOT NULL DEFAULT 0, last_error TEXT,
    allow_deletions INTEGER NOT NULL DEFAULT 0
  )`,
  // What a mirror's files and the firm last agreed on (project-file-sync.ts's base).
  `CREATE TABLE IF NOT EXISTS legal_storage_mirror_files (
    mirror_id TEXT NOT NULL, path_key TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms REAL NOT NULL,
    PRIMARY KEY (mirror_id, path_key)
  )`,
  // The folders both sides had after the last round: one gone on one side was deleted there.
  `CREATE TABLE IF NOT EXISTS legal_storage_mirror_folders (
    mirror_id TEXT NOT NULL, path_key TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (mirror_id, path_key)
  )`,
];

/** A folder's place: ids and names from the top down to it (itself last). */
type Known = { id: string; chain: string[]; names: string[]; permission: DmsRole };
type MirrorRow = { syncedAt: number | null; pending: number; settled: boolean; error: string | null };
type FolderBase = { entries(): Map<string, string>; put(path: string): void; drop(path: string): void };

const strings = z.array(z.string());
const roleSchema = z.enum(["viewer", "editor", "manager"]);
const json = (value: unknown) => {
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
};

class MirrorStore {
  constructor(private readonly db: SqliteHandle) {}

  folder(id: string): Known | null {
    const row = this.db.get("SELECT * FROM legal_storage_folders WHERE folder_id = ?", [id]);
    const chain = strings.safeParse(json(row?.ids_json)), names = strings.safeParse(json(row?.names_json)), permission = roleSchema.safeParse(row?.permission);
    return chain.success && names.success && permission.success ? { id, chain: chain.data, names: names.data, permission: permission.data } : null;
  }
  saveFolder(known: Known) {
    this.db.run(`INSERT INTO legal_storage_folders (folder_id, ids_json, names_json, permission) VALUES (?, ?, ?, ?)
      ON CONFLICT(folder_id) DO UPDATE SET ids_json = excluded.ids_json, names_json = excluded.names_json, permission = excluded.permission`,
    [known.id, JSON.stringify(known.chain), JSON.stringify(known.names), known.permission]);
  }
  mirrorIds(): string[] {
    return this.db.all("SELECT folder_id FROM legal_storage_mirrors").map((row) => String(row.folder_id));
  }
  mirror(id: string): MirrorRow | null {
    const row = this.db.get("SELECT * FROM legal_storage_mirrors WHERE folder_id = ?", [id]);
    return row ? {
      syncedAt: typeof row.synced_at === "number" ? row.synced_at : null, pending: Number(row.pending), settled: row.settled === 1,
      error: typeof row.last_error === "string" ? row.last_error : null,
    } : null;
  }
  addMirror(id: string) {
    this.db.run("INSERT INTO legal_storage_mirrors (folder_id) VALUES (?) ON CONFLICT(folder_id) DO NOTHING", [id]);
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
function mirrorStore(config: ServerConfig): Promise<MirrorStore> {
  const path = runtimeDbPath(config);
  const existing = stores.get(path);
  if (existing) return existing;
  const opened = (async () => {
    await ensureDir(dirname(path));
    const db = await openSqlite(path);
    db.exec("PRAGMA busy_timeout = 5000");
    for (const statement of SCHEMA) db.exec(statement);
    try {
      // Tables from before held deletions could be confirmed.
      db.exec("ALTER TABLE legal_storage_mirrors ADD COLUMN allow_deletions INTEGER NOT NULL DEFAULT 0");
    } catch {
      // There already.
    }
    return new MirrorStore(db);
  })();
  stores.set(path, opened);
  return opened;
}

type Mirror = {
  id: string; timer: ReturnType<typeof setInterval>; watcher: FSWatcher | null; debounce: ReturnType<typeof setTimeout> | null;
  /** The rounds run one after another; `next` is the round waiting, which every new trigger joins. */
  queue: Promise<void>; next: Promise<void> | null;
  pending: number;
  /** Deletions made here the last round held back, until the user allows them. */
  held: number;
};
/** `demand`: null until asked. `wanted`: the mirrors the demand needs, once arranged (`arranged`). `abort` ends running rounds when the mirrors stop. */
type Mirrors = {
  demand: string[] | null; wanted: Set<string>; arranged: boolean; mirrors: Map<string, Mirror>; known: Map<string, Known>; arranging: Promise<void>; abort: AbortController;
};
const all = new Map<string, Mirrors>();
const mirrorsOf = (config: ServerConfig): Mirrors => {
  const key = runtimeDbPath(config);
  const found = all.get(key) ?? {
    demand: null, wanted: new Set<string>(), arranged: false, mirrors: new Map<string, Mirror>(), known: new Map<string, Known>(), arranging: Promise.resolve(), abort: new AbortController(),
  };
  all.set(key, found);
  return found;
};

/** Where this computer's mirrors are: one folder per mirror, named by the folder's id. */
export function mirrorRoot(config: ServerConfig): string {
  return join(dirname(runtimeDbPath(config)), "Legal storage");
}
const retiredRoot = (config: ServerConfig) => join(mirrorRoot(config), ".retired");
const stateDir = (config: ServerConfig, id: string) => join(dirname(runtimeDbPath(config)), "legal-storage-sync", id);
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const status = (error: unknown) => error instanceof ApiError ? error.status : 0;

async function learn(config: ServerConfig, storage: LegalStorage, id: string): Promise<Known> {
  const info = await storage.folder(id);
  const chain = info.path.at(-1)?.id === id ? info.path : [...info.path, { id, name: info.folder.name, limited: false }];
  const known = { id, chain: chain.map((crumb) => crumb.id), names: chain.map((crumb) => crumb.name), permission: info.folder.permission };
  (await mirrorStore(config)).saveFolder(known);
  mirrorsOf(config).known.set(id, known);
  return known;
}

/**
 * Whether the mirror of the folder at `index` of a folder's chain holds it:
 * its path there syncs (no hidden or overlong name on the way), and that
 * mirror pushes what may be pushed (a viewer's mirror pushes nothing).
 */
function holds(folder: Known, index: number, holder: Known | null): boolean {
  if (index === folder.chain.length - 1) return true;
  return safeRemotePath(folder.names.slice(index + 1).join("/")) && (holder?.permission !== "viewer" || folder.permission === "viewer");
}

/** The mirror a folder is in: the outermost mirror among it and the folders above it that holds it. */
function mirrorOf(folder: Known, isMirror: (id: string) => boolean, knownOf: (id: string) => Known | null) {
  const index = folder.chain.findIndex((id, at) => isMirror(id) && holds(folder, at, knownOf(id)));
  return index === -1 ? null : { id: folder.chain[index], index };
}

export async function resolveMirror(config: ServerConfig, folderId: string, options: { offline?: boolean } = {}): Promise<{ state: "ready" | "syncing"; localPath: string; readOnly: boolean; error?: string } | { state: "no-access" | "offline" | "missing" }> {
  const store = await mirrorStore(config);
  let known: Known | null;
  try {
    // `offline`: as this computer last knew the folder, without asking the firm.
    const storage = options.offline ? null : await legalStorage(config);
    known = storage ? await learn(config, storage, folderId) : store.folder(folderId);
  } catch (error) {
    // The firm answers 404 for a folder this user may not see, so it is not told apart from one that is gone.
    if (status(error) === 403 || status(error) === 404) return { state: "no-access" };
    known = store.folder(folderId);
  }
  if (!known) return { state: "offline" };
  // Not mirrored yet: it will be a mirror of its own.
  const state = mirrorsOf(config);
  const mirror = mirrorOf(known, (id) => state.arranged ? state.wanted.has(id) : store.mirror(id) !== null, (id) => state.known.get(id) ?? store.folder(id))
    ?? { id: folderId, index: known.chain.length - 1 };
  const localPath = join(mirrorRoot(config), mirror.id, ...known.names.slice(mirror.index + 1));
  const row = store.mirror(mirror.id);
  const synced = (row?.syncedAt ?? null) !== null;
  if (synced) await mkdir(localPath, { recursive: true });
  return { state: synced ? "ready" : "syncing", localPath, readOnly: known.permission === "viewer", ...(row?.error ? { error: row.error } : {}) };
}

/**
 * The Legal storage folders projects on this computer connect, all of them:
 * their mirrors start or keep running, the others push and go. Arranged in
 * the background; `syncMirrors` waits for it.
 */
/** Told when a mirror has everything after it had not: projects can now work in it. */
const readyListeners = new Set<(config: ServerConfig) => void>();
export function onMirrorReady(listener: (config: ServerConfig) => void): void {
  readyListeners.add(listener);
}

export function setMirrorDemand(config: ServerConfig, folderIds: string[]): boolean {
  const state = mirrorsOf(config);
  const demand = [...new Set(folderIds)].sort();
  // Unchanged, and every folder in reach: nothing to arrange. One out of reach (no access yet) is tried again.
  if (JSON.stringify(demand) === JSON.stringify(state.demand) && demand.every((id) => state.known.has(id))) return false;
  state.demand = demand;
  state.arranging = state.arranging.then(() => arrange(config, state)).catch((error: unknown) => {
    console.warn("[legal-storage] Mirrors could not be arranged.", messageOf(error));
  });
  return true;
}

async function arrange(config: ServerConfig, state: Mirrors): Promise<void> {
  if (state.abort.signal.aborted) return;
  const store = await mirrorStore(config);
  // Nothing connected needs the firm here: mirrors left over push in their own rounds.
  const storage = state.demand?.length ? await legalStorage(config).catch(() => null) : null;
  const known = new Map<string, Known>();
  for (const id of state.demand ?? []) {
    // Out of reach now, a folder is where it was last seen; one this user lost has no mirror.
    const folder = storage ? await learn(config, storage, id).catch((error: unknown) => status(error) === 403 || status(error) === 404 ? null : store.folder(id)) : store.folder(id);
    if (folder) known.set(id, folder);
  }
  for (const [id, folder] of known) state.known.set(id, folder);
  // A mirror for each connected folder that no other connected folder holds.
  state.wanted = new Set([...known.values()].filter((folder) => !folder.chain.slice(0, -1).some((id, at) => known.has(id) && holds(folder, at, known.get(id) ?? null))).map((folder) => folder.id));
  state.arranged = true;
  for (const id of state.wanted) store.addMirror(id);
  for (const id of store.mirrorIds()) {
    start(config, state, id, store);
    // Wanted no more: a round pushes what it holds, then it goes.
    if (!state.wanted.has(id)) void enqueue(config, state, id);
  }
  // Retired mirrors are kept a while, then go.
  for (const name of await readdir(retiredRoot(config)).catch(() => [])) {
    const at = Number(name.split("-")[0]);
    if (Number.isFinite(at) && Date.now() - at > RETIRED_KEEP_MS) await rm(join(retiredRoot(config), name), { recursive: true, force: true });
  }
}

function start(config: ServerConfig, state: Mirrors, id: string, store: MirrorStore): void {
  if (state.mirrors.has(id)) return;
  const row = store.mirror(id);
  const mirror: Mirror = {
    id, watcher: null, debounce: null, queue: Promise.resolve(), next: null,
    pending: row && row.syncedAt !== null ? row.pending : 1, held: 0,
    timer: setInterval(() => void enqueue(config, state, id), ROUND_MS),
  };
  mirror.timer.unref?.();
  state.mirrors.set(id, mirror);
  void enqueue(config, state, id);
}

function enqueue(config: ServerConfig, state: Mirrors, id: string): Promise<void> {
  const mirror = state.mirrors.get(id);
  if (!mirror || state.abort.signal.aborted) return Promise.resolve();
  if (mirror.next) return mirror.next;
  const next = mirror.queue.then(() => {
    mirror.next = null;
    return round(config, state, mirror);
  });
  mirror.next = next;
  mirror.queue = next.catch(() => undefined);
  return next;
}

/** Changes here start a round soon. */
function watchMirror(config: ServerConfig, state: Mirrors, mirror: Mirror, dir: string): void {
  if (mirror.watcher) return;
  try {
    mirror.watcher = watch(dir, { recursive: true }, (_event, name) => {
      const last = String(name ?? "").split(/[\\/]/).at(-1);
      if (!last || syncExcluded(last)) return;
      if (mirror.debounce) clearTimeout(mirror.debounce);
      mirror.debounce = setTimeout(() => {
        mirror.debounce = null;
        void enqueue(config, state, mirror.id);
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
async function moveAside(config: ServerConfig, id: string, dir: string): Promise<void> {
  const target = join(retiredRoot(config), `${Date.now()}-${id}`);
  await mkdir(retiredRoot(config), { recursive: true });
  await rename(dir, target);
  await rename(stateDir(config, id), join(target, ".legalwork-sync")).catch(() => undefined);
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
 * one side that both had → gone on the other (at the firm: to the trash,
 * once nothing is in it there any more). `before`: the folders here before
 * the files' round, which removes folders it emptied.
 */
async function syncFolders(input: {
  dir: string; storage: LegalStorage; rootId: string; remote: MirrorAdapter; agreed: FolderBase; before: Map<string, string>; includes: (path: string) => boolean; readOnly: boolean;
}): Promise<void> {
  const { dir, storage, rootId, remote, agreed, before, includes, readOnly } = input;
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
    // Gone at the firm: here too, unless something not synced is in it.
    if (known.has(key)) {
      if (await removeEmpty(join(dir, ...path.split("/")))) agreed.drop(path);
    } else if (!readOnly) {
      await remote.makeFolder(path);
      agreed.put(path);
    }
  }
  for (const [key, path] of known) if (!there.has(key) && !before.has(key)) agreed.drop(path);
  // Deleted here: to the firm's trash, the outermost first, once no file is in it there (deletions held back, a colleague's new file).
  if (gone.length) {
    const tree = await storage.tree(rootId);
    const trashed: string[] = [];
    for (const path of gone.sort((left, right) => left.length - right.length)) {
      const key = fileKey(path);
      if (trashed.some((outer) => key.startsWith(`${outer}/`))) continue;
      const folder = tree.folders.find((item) => fileKey(item.path) === key);
      const inside = (path: string) => fileKey(path).startsWith(`${key}/`);
      if (folder && (tree.files.some((file) => inside(file.path)) || tree.folders.some((item) => inside(item.path) && !known.has(fileKey(item.path))))) continue;
      try {
        if (folder) await storage.deleteFolder(folder.id);
        trashed.push(key);
        agreed.drop(path);
      } catch (error) {
        if (status(error) !== 403) throw error;
        // Not this user's to delete: it comes back here.
        await mkdir(join(dir, ...path.split("/")), { recursive: true });
      }
    }
  }
  // Every folder both have is here, also those the files' round emptied and removed; not those deleted here and still waiting.
  const waiting = gone.map(fileKey);
  for (const [key, path] of agreed.entries()) {
    if (!waiting.some((outer) => key === outer || key.startsWith(`${outer}/`))) await mkdir(join(dir, ...path.split("/")), { recursive: true });
  }
}

async function round(config: ServerConfig, state: Mirrors, mirror: Mirror): Promise<void> {
  const signal = state.abort.signal;
  // Gone, or stopped, meanwhile.
  if (state.mirrors.get(mirror.id) !== mirror || signal.aborted) return;
  const store = await mirrorStore(config);
  try {
    const storage = await legalStorage(config);
    if (!storage) throw new ApiError(409, "legal_storage_unavailable", "This computer is not signed in to a firm with Legal storage.");
    const known = await learn(config, storage, mirror.id);
    const tree = await storage.tree(mirror.id);
    if (tree.files.length > MAX_LOCAL_FILES)
      throw new ApiError(413, "legal_storage_too_many_files", `“${known.names.at(-1)}” holds more than ${MAX_LOCAL_FILES.toLocaleString("en")} files, more than this computer keeps a copy of. Connect a folder inside it instead.`);
    const dir = join(mirrorRoot(config), mirror.id);
    const here = await readdir(dir).catch(() => null);
    // Gone here (removed by hand, say): it comes down again, and nothing is deleted at the firm.
    if (here === null) store.clearBase(mirror.id);
    // Here without a record of what was agreed (lost, or left behind): kept aside rather than sent up as it is.
    else if (here.length > 0 && !store.hasBase(mirror.id) && (tree.files.length > 0 || tree.folders.length > 0)) {
      mirror.watcher?.close();
      mirror.watcher = null;
      await moveAside(config, mirror.id, dir);
    }
    await mkdir(dir, { recursive: true });
    watchMirror(config, state, mirror, dir);
    // The folders of mirrors nested in this one (under a hidden name, or pushing where this one may not) are theirs.
    const nested = [...state.wanted].flatMap((id) => {
      const other = id === mirror.id ? null : state.known.get(id) ?? store.folder(id);
      const at = other?.chain.indexOf(mirror.id) ?? -1;
      return other && at >= 0 ? [`${fileKey(other.names.slice(at + 1).join("/"))}/`] : [];
    });
    const includes = (path: string) => !nested.some((prefix) => fileKey(path).startsWith(prefix));
    const readOnly = known.permission === "viewer";
    const remote = mirrorAdapter(storage, mirror.id, tree, { readOnly });
    const before = await localFolders(dir, includes);
    const account = (await readEigenweltConnection(config)).account;
    const result = await syncProjectFiles({
      root: dir, stateRoot: stateDir(config, mirror.id), remote, base: store.base(mirror.id), includes, reconcile: true, signal,
      allowDeletions: store.takeAllowDeletions(mirror.id), label: account?.userName?.trim() || account?.userEmail?.trim() || "LegalWork", maxFileBytes: PROJECT_MAX_FILE_BYTES,
    });
    await syncFolders({ dir, storage, rootId: mirror.id, remote, agreed: store.folders(mirror.id), before, includes, readOnly });
    if (signal.aborted) return;
    // Held deletions are pending too.
    const was = mirror.pending;
    mirror.pending = result.pending;
    mirror.held = result.heldDeletions;
    if (was !== 0 && mirror.pending === 0) for (const listener of readyListeners) listener(config);
    const settled = mirror.pending === 0 && !result.stale && result.conflicts.length === 0 && result.skipped.length === 0;
    store.saveRound(mirror.id, { pending: mirror.pending, settled });
    if (settled && !state.wanted.has(mirror.id)) {
      // Failing, it stays a mirror: the next round tries again.
      mirror.watcher?.close();
      mirror.watcher = null;
      await moveAside(config, mirror.id, dir);
      stop(mirror);
      state.mirrors.delete(mirror.id);
      store.dropMirror(mirror.id);
    }
  } catch (error) {
    if (!signal.aborted && store.mirror(mirror.id)) store.saveError(mirror.id, messageOf(error));
  }
}

/** The mirror wanted for a folder, by what is known of it. */
function wantedMirror(state: Mirrors, store: MirrorStore, folderId: string) {
  const folder = state.known.get(folderId) ?? store.folder(folderId) ?? { id: folderId, chain: [folderId], names: [], permission: "viewer" };
  return mirrorOf(folder, (id) => state.wanted.has(id), (id) => state.known.get(id) ?? store.folder(id));
}

/** Runs a round now for the mirrors of these folders (all without), one at a time per mirror; resolves when done. */
export async function syncMirrors(config: ServerConfig, folderIds?: string[]): Promise<void> {
  const state = mirrorsOf(config);
  await state.arranging;
  const store = await mirrorStore(config);
  const ids = folderIds === undefined ? [...state.mirrors.keys()] : folderIds.flatMap((id) => wantedMirror(state, store, id)?.id ?? []);
  await Promise.all([...new Set(ids)].map((id) => enqueue(config, state, id)));
}

/**
 * The user confirmed the deletions a folder's mirror held back (many at
 * once): the next round sends them, and resolves when it has run. For the
 * app's confirmation, e.g. `POST /workspace/:id/project/folders/v2/:connectionId/allow-deletions`.
 */
export async function allowMirrorDeletions(config: ServerConfig, folderId: string): Promise<void> {
  const state = mirrorsOf(config);
  await state.arranging;
  const store = await mirrorStore(config);
  const mirror = wantedMirror(state, store, folderId);
  if (!mirror) return;
  store.allowDeletions(mirror.id);
  await enqueue(config, state, mirror.id);
}

/** Deletions made in a folder's mirror that its last round held back (many at once): they wait for `allowMirrorDeletions`. */
export function mirrorHeldDeletions(config: ServerConfig, folderId: string): number {
  const state = mirrorsOf(config);
  const folder = state.known.get(folderId) ?? { id: folderId, chain: [folderId], names: [], permission: "viewer" };
  const mirror = mirrorOf(folder, (id) => state.wanted.has(id), (id) => state.known.get(id) ?? null);
  return mirror ? state.mirrors.get(mirror.id)?.held ?? 0 : 0;
}

/** Uploads and downloads of a folder's mirror not done yet, held deletions included; 1 while it has none or has not synced once. */
export function mirrorPending(config: ServerConfig, folderId: string): number {
  const state = mirrorsOf(config);
  const folder = state.known.get(folderId) ?? { id: folderId, chain: [folderId], names: [], permission: "viewer" };
  const mirror = mirrorOf(folder, (id) => state.wanted.has(id), (id) => state.known.get(id) ?? null);
  return mirror ? state.mirrors.get(mirror.id)?.pending ?? 1 : 1;
}

/** Stops every mirror here (server shutdown): running rounds end, timers and watchers too. `setMirrorDemand` starts them again. */
export function stopMirrors(config: ServerConfig): void {
  const state = all.get(runtimeDbPath(config));
  if (!state) return;
  state.abort.abort();
  for (const mirror of state.mirrors.values()) stop(mirror);
  all.delete(runtimeDbPath(config));
}
