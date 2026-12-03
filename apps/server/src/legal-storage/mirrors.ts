import { watch, type FSWatcher } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DmsRole } from "@legalwork/types/legal-storage";
import { z } from "zod";

import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { PROJECT_MAX_FILE_BYTES } from "../eigenwelt-projects.js";
import { ApiError } from "../errors.js";
import { safeRemotePath, syncExcluded, syncProjectFiles, type FileBase, type FileBaseStore } from "../project-file-sync.js";
import { openSqlite, runtimeDbPath, type SqliteHandle } from "../runtime-db.js";
import type { ServerConfig } from "../types.js";
import { ensureDir } from "../utils.js";
import { legalStorage, type LegalStorage } from "./client.js";
import { mirrorAdapter } from "./mirror-adapter.js";

/**
 * Legal storage folders on this computer, for the agent (docs §3, §6): each
 * folder a project here connects is mirrored at `<runtime dir>/Legal
 * storage/<folderId>/`, unless a folder above it is connected too: then it
 * is that mirror's subfolder, so nothing is synced twice. No sync engine of
 * its own: a round is `syncProjectFiles` over the folder's tree at the firm
 * (mirror-adapter.ts), one round at a time per mirror (timer, watcher and
 * explicit triggers queue behind each other). A mirror no project connects
 * any more pushes what it holds and goes, only once nothing is pending,
 * held, conflicting or skipped.
 */

const ROUND_MS = 60_000;
const WATCH_DEBOUNCE_MS = 2_000;

const SCHEMA = [
  // Each folder projects here connected, as last seen: the ids and names from the top down to it, and the caller's role there. Mirrors resolve from it offline.
  `CREATE TABLE IF NOT EXISTS legal_storage_folders (
    folder_id TEXT PRIMARY KEY NOT NULL, ids_json TEXT NOT NULL, names_json TEXT NOT NULL, permission TEXT NOT NULL
  )`,
  // The mirrors here and how their last round ended.
  `CREATE TABLE IF NOT EXISTS legal_storage_mirrors (
    folder_id TEXT PRIMARY KEY NOT NULL, synced_at INTEGER, pending INTEGER NOT NULL DEFAULT 1, settled INTEGER NOT NULL DEFAULT 0, last_error TEXT
  )`,
  // What a mirror's files and the firm last agreed on (project-file-sync.ts's base).
  `CREATE TABLE IF NOT EXISTS legal_storage_mirror_files (
    mirror_id TEXT NOT NULL, path_key TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms REAL NOT NULL,
    PRIMARY KEY (mirror_id, path_key)
  )`,
];

/** A folder's place: ids and names from the top down to it (itself last). */
type Known = { id: string; chain: string[]; names: string[]; permission: DmsRole };
type MirrorRow = { syncedAt: number | null; pending: number; settled: boolean };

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
    return row ? { syncedAt: typeof row.synced_at === "number" ? row.synced_at : null, pending: Number(row.pending), settled: row.settled === 1 } : null;
  }
  addMirror(id: string) {
    this.db.run("INSERT INTO legal_storage_mirrors (folder_id) VALUES (?) ON CONFLICT(folder_id) DO NOTHING", [id]);
  }
  saveRound(id: string, round: { pending: number; settled: boolean }) {
    this.db.run("UPDATE legal_storage_mirrors SET synced_at = ?, pending = ?, settled = ?, last_error = NULL WHERE folder_id = ?", [Date.now(), round.pending, round.settled ? 1 : 0, id]);
  }
  saveError(id: string, error: string) {
    this.db.run("UPDATE legal_storage_mirrors SET settled = 0, last_error = ? WHERE folder_id = ?", [error, id]);
  }
  dropMirror(id: string) {
    this.db.run("DELETE FROM legal_storage_mirrors WHERE folder_id = ?", [id]);
    this.db.run("DELETE FROM legal_storage_mirror_files WHERE mirror_id = ?", [id]);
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
};
/** `wanted`: the mirrors the demand needs, once arranged (`arranged`). */
type Mirrors = { demand: string[]; wanted: Set<string>; arranged: boolean; mirrors: Map<string, Mirror>; known: Map<string, Known>; arranging: Promise<void> };
const all = new Map<string, Mirrors>();
const mirrorsOf = (config: ServerConfig): Mirrors => {
  const key = runtimeDbPath(config);
  const found = all.get(key) ?? { demand: [], wanted: new Set<string>(), arranged: false, mirrors: new Map<string, Mirror>(), known: new Map<string, Known>(), arranging: Promise.resolve() };
  all.set(key, found);
  return found;
};

/** Where this computer's mirrors are: one folder per mirror, named by the folder's id. */
export function mirrorRoot(config: ServerConfig): string {
  return join(dirname(runtimeDbPath(config)), "Legal storage");
}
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

/** The mirror a folder is in: the outermost mirror among it and the folders above it. */
const mirrorOf = (known: Known, isMirror: (id: string) => boolean) => {
  const index = known.chain.findIndex(isMirror);
  return index === -1 ? null : { id: known.chain[index], index };
};

export async function resolveMirror(config: ServerConfig, folderId: string): Promise<{ state: "ready" | "syncing"; localPath: string; readOnly: boolean } | { state: "no-access" | "offline" | "missing" }> {
  const store = await mirrorStore(config);
  let known: Known | null;
  try {
    const storage = await legalStorage(config);
    known = storage ? await learn(config, storage, folderId) : store.folder(folderId);
  } catch (error) {
    if (status(error) === 403) return { state: "no-access" };
    if (status(error) === 404) return { state: "missing" };
    known = store.folder(folderId);
  }
  if (!known) return { state: "offline" };
  // Not mirrored yet: it will be a mirror of its own.
  const state = mirrorsOf(config);
  const mirror = mirrorOf(known, (id) => state.arranged ? state.wanted.has(id) : store.mirror(id) !== null) ?? { id: folderId, index: known.chain.length - 1 };
  const localPath = join(mirrorRoot(config), mirror.id, ...known.names.slice(mirror.index + 1));
  const synced = (store.mirror(mirror.id)?.syncedAt ?? null) !== null;
  if (synced) await mkdir(localPath, { recursive: true });
  return { state: synced ? "ready" : "syncing", localPath, readOnly: known.permission === "viewer" };
}

/**
 * The Legal storage folders projects on this computer connect, all of them:
 * their mirrors start or keep running, the others push and go. Arranged in
 * the background; `syncMirrors` waits for it.
 */
export function setMirrorDemand(config: ServerConfig, folderIds: string[]): void {
  const state = mirrorsOf(config);
  state.demand = [...new Set(folderIds)];
  state.arranging = state.arranging.then(() => arrange(config, state)).catch((error: unknown) => {
    console.warn("[legal-storage] Mirrors could not be arranged.", messageOf(error));
  });
}

async function arrange(config: ServerConfig, state: Mirrors): Promise<void> {
  const store = await mirrorStore(config);
  const storage = await legalStorage(config).catch(() => null);
  const known = new Map<string, Known>();
  for (const id of state.demand) {
    // Out of reach now, a folder is where it was last seen; one this user lost has no mirror.
    const folder = storage ? await learn(config, storage, id).catch((error: unknown) => status(error) === 403 || status(error) === 404 ? null : store.folder(id)) : store.folder(id);
    if (folder) known.set(id, folder);
  }
  for (const [id, folder] of known) state.known.set(id, folder);
  // A mirror for each connected folder that no other connected folder holds.
  state.wanted = new Set([...known.values()].filter((folder) => !folder.chain.slice(0, -1).some((id) => known.has(id))).map((folder) => folder.id));
  state.arranged = true;
  for (const id of state.wanted) store.addMirror(id);
  for (const id of store.mirrorIds()) {
    start(config, state, id, store);
    // Wanted no more: a round pushes what it holds, then it goes.
    if (!state.wanted.has(id)) void enqueue(config, state, id);
  }
}

function start(config: ServerConfig, state: Mirrors, id: string, store: MirrorStore): void {
  if (state.mirrors.has(id)) return;
  const row = store.mirror(id);
  const mirror: Mirror = {
    id, watcher: null, debounce: null, queue: Promise.resolve(), next: null,
    pending: row && row.syncedAt !== null ? row.pending : 1,
    timer: setInterval(() => void enqueue(config, state, id), ROUND_MS),
  };
  mirror.timer.unref?.();
  state.mirrors.set(id, mirror);
  void enqueue(config, state, id);
}

function enqueue(config: ServerConfig, state: Mirrors, id: string): Promise<void> {
  const mirror = state.mirrors.get(id);
  if (!mirror) return Promise.resolve();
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
}

async function round(config: ServerConfig, state: Mirrors, mirror: Mirror): Promise<void> {
  // Gone meanwhile.
  if (state.mirrors.get(mirror.id) !== mirror) return;
  const store = await mirrorStore(config);
  try {
    const storage = await legalStorage(config);
    if (!storage) throw new ApiError(409, "legal_storage_unavailable", "This computer is not signed in to a firm with Legal storage.");
    const dir = join(mirrorRoot(config), mirror.id);
    await mkdir(dir, { recursive: true });
    watchMirror(config, state, mirror, dir);
    const account = (await readEigenweltConnection(config)).account;
    const remote = mirrorAdapter(storage, mirror.id);
    const result = await syncProjectFiles({
      root: dir, stateRoot: stateDir(config, mirror.id), remote, base: store.base(mirror.id), includes: () => true, reconcile: true, allowDeletions: false,
      label: account?.userName?.trim() || account?.userEmail?.trim() || "LegalWork", maxFileBytes: PROJECT_MAX_FILE_BYTES,
    });
    // Every folder there is here too, empty ones included.
    for (const path of remote.folders()) if (safeRemotePath(path)) await mkdir(join(dir, ...path.split("/")), { recursive: true });
    mirror.pending = result.pending + result.heldDeletions;
    const settled = mirror.pending === 0 && !result.stale && result.conflicts.length === 0 && result.skipped.length === 0;
    store.saveRound(mirror.id, { pending: mirror.pending, settled });
    if (settled && !state.wanted.has(mirror.id)) {
      stop(mirror);
      state.mirrors.delete(mirror.id);
      store.dropMirror(mirror.id);
      await rm(dir, { recursive: true, force: true });
      await rm(stateDir(config, mirror.id), { recursive: true, force: true });
    }
  } catch (error) {
    store.saveError(mirror.id, messageOf(error));
  }
}

/** Runs a round now for the mirrors of these folders (all without), one at a time per mirror; resolves when done. */
export async function syncMirrors(config: ServerConfig, folderIds?: string[]): Promise<void> {
  const state = mirrorsOf(config);
  await state.arranging;
  const store = await mirrorStore(config);
  const ids = folderIds === undefined ? [...state.mirrors.keys()] : folderIds.flatMap((id) => {
    const mirror = mirrorOf(store.folder(id) ?? { id, chain: [id], names: [], permission: "viewer" }, (candidate) => state.wanted.has(candidate));
    return mirror ? [mirror.id] : [];
  });
  await Promise.all([...new Set(ids)].map((id) => enqueue(config, state, id)));
}

/** Uploads and downloads of a folder's mirror not done yet; 1 while it has none or has not synced once. */
export function mirrorPending(config: ServerConfig, folderId: string): number {
  const state = mirrorsOf(config);
  const mirror = mirrorOf(state.known.get(folderId) ?? { id: folderId, chain: [folderId], names: [], permission: "viewer" }, (id) => state.wanted.has(id));
  return mirror ? state.mirrors.get(mirror.id)?.pending ?? 1 : 1;
}

/** Stops every mirror's timer and watcher here (server shutdown); `setMirrorDemand` starts them again. */
export function stopMirrors(config: ServerConfig): void {
  const state = all.get(runtimeDbPath(config));
  for (const mirror of state?.mirrors.values() ?? []) stop(mirror);
  all.delete(runtimeDbPath(config));
}
