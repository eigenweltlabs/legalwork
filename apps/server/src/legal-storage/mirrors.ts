import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DmsRole } from "@legalwork/types/legal-storage";
import { z } from "zod";

import { ApiError } from "../errors.js";
import { fileKey, safeRemotePath } from "../project-file-sync.js";
import { runtimeDbPath } from "../runtime-db.js";
import type { ServerConfig } from "../types.js";
import { legalStorage, type LegalStorage } from "./client.js";
import { mirrorAdapter } from "./mirror-adapter.js";
import { allowDeletions, mirrorCounts, mirrorSet, mirrorStore, rearrange, stopAllMirrors, syncMirrorIds, type MirrorKind, type MirrorStore } from "./mirror-engine.js";

export { onMirrorReady } from "./mirror-engine.js";

/**
 * Legal storage folders on this computer, for the agent (docs §3, §6): each
 * folder a project here connects is mirrored at `<runtime dir>/Legal
 * storage/<folderId>/` (mirror-engine.ts), unless a folder above it is
 * connected too and holds it (its path there syncs, and the mirror may push
 * what it may): then it is that mirror's subfolder, so nothing is synced
 * twice. A round's view is the folder's tree at the firm (mirror-adapter.ts).
 */

/** A folder's place: ids and names from the top down to it (itself last). */
type Known = { id: string; chain: string[]; names: string[]; permission: DmsRole };

const strings = z.array(z.string());
const roleSchema = z.enum(["viewer", "editor", "manager"]);
const json = (value: unknown) => {
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
};
const status = (error: unknown) => error instanceof ApiError ? error.status : 0;

function storedFolder(store: MirrorStore, id: string): Known | null {
  const row = store.db.get("SELECT * FROM legal_storage_folders WHERE folder_id = ?", [id]);
  const chain = strings.safeParse(json(row?.ids_json)), names = strings.safeParse(json(row?.names_json)), permission = roleSchema.safeParse(row?.permission);
  return chain.success && names.success && permission.success ? { id, chain: chain.data, names: names.data, permission: permission.data } : null;
}

/** Folders as this server last learned them, by runtime DB. */
const knownByServer = new Map<string, Map<string, Known>>();
const knownOf = (config: ServerConfig) => {
  const found = knownByServer.get(runtimeDbPath(config)) ?? new Map<string, Known>();
  knownByServer.set(runtimeDbPath(config), found);
  return found;
};
/** The folders the last arrangement reached, by runtime DB (`resolveMirror` learns folders too, outside it). */
const reachedByServer = new Map<string, Set<string>>();

async function learn(config: ServerConfig, storage: LegalStorage, id: string): Promise<Known> {
  const info = await storage.folder(id);
  const chain = info.path.at(-1)?.id === id ? info.path : [...info.path, { id, name: info.folder.name, limited: false }];
  const known = { id, chain: chain.map((crumb) => crumb.id), names: chain.map((crumb) => crumb.name), permission: info.folder.permission };
  (await mirrorStore(config)).db.run(`INSERT INTO legal_storage_folders (folder_id, ids_json, names_json, permission) VALUES (?, ?, ?, ?)
    ON CONFLICT(folder_id) DO UPDATE SET ids_json = excluded.ids_json, names_json = excluded.names_json, permission = excluded.permission`,
  [known.id, JSON.stringify(known.chain), JSON.stringify(known.names), known.permission]);
  knownOf(config).set(id, known);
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
function mirrorOf(folder: Known, isMirror: (id: string) => boolean, knownFor: (id: string) => Known | null) {
  const index = folder.chain.findIndex((id, at) => isMirror(id) && holds(folder, at, knownFor(id)));
  return index === -1 ? null : { id: folder.chain[index], index };
}

/** Where this computer's mirrors are: one folder per mirror, named by the folder's id. */
export function mirrorRoot(config: ServerConfig): string {
  return join(dirname(runtimeDbPath(config)), "Legal storage");
}

const legalStorageKind: MirrorKind = {
  name: "legal-storage",
  root: mirrorRoot,
  stateDir: (config, id) => join(dirname(runtimeDbPath(config)), "legal-storage-sync", id),
  async open(config, id, wanted, run) {
    const storage = await legalStorage(config);
    if (!storage) throw new ApiError(409, "legal_storage_unavailable", "This computer is not signed in to a firm with LegalStorage.");
    const known = await learn(config, storage, id);
    const tree = await storage.tree(id);
    const store = await mirrorStore(config);
    // The folders of mirrors nested in this one (under a hidden name, or pushing where this one may not) are theirs.
    const nested = [...wanted].flatMap((other) => {
      const folder = other === id ? null : knownOf(config).get(other) ?? storedFolder(store, other);
      const at = folder?.chain.indexOf(id) ?? -1;
      return folder && at >= 0 ? [`${fileKey(folder.names.slice(at + 1).join("/"))}/`] : [];
    });
    const readOnly = known.permission === "viewer";
    return run({
      remote: mirrorAdapter(storage, id, tree, { readOnly }), readOnly, fileCount: tree.files.length, hasContent: tree.files.length > 0 || tree.folders.length > 0,
      name: known.names.at(-1) ?? id, includes: (path) => !nested.some((prefix) => fileKey(path).startsWith(prefix)),
    });
  },
};

export async function resolveMirror(config: ServerConfig, folderId: string, options: { offline?: boolean } = {}): Promise<{ state: "ready" | "syncing"; localPath: string; readOnly: boolean; error?: string } | { state: "no-access" | "offline" | "missing" }> {
  const store = await mirrorStore(config);
  let known: Known | null;
  try {
    // `offline`: as this computer last knew the folder, without asking the firm.
    const storage = options.offline ? null : await legalStorage(config);
    known = storage ? await learn(config, storage, folderId) : storedFolder(store, folderId);
  } catch (error) {
    // The firm answers 404 for a folder this user may not see, so it is not told apart from one that is gone.
    if (status(error) === 403 || status(error) === 404) return { state: "no-access" };
    known = storedFolder(store, folderId);
  }
  if (!known) return { state: "offline" };
  // Not mirrored yet: it will be a mirror of its own.
  const set = mirrorSet(legalStorageKind, config);
  const mirror = mirrorOf(known, (id) => set.arranged ? set.wanted.has(id) : store.mirror(id) !== null, (id) => knownOf(config).get(id) ?? storedFolder(store, id))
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
 * the background; `syncMirrors` waits for it. False when nothing changed.
 */
export function setMirrorDemand(config: ServerConfig, folderIds: string[]): boolean {
  const set = mirrorSet(legalStorageKind, config);
  const ids = [...new Set(folderIds)].sort();
  const demand = JSON.stringify(ids);
  // Unchanged, and every folder in reach when last arranged: nothing to arrange. One out of reach then (no access yet) is tried again.
  const reached = reachedByServer.get(runtimeDbPath(config));
  if (demand === set.demand && ids.every((id) => reached?.has(id))) return false;
  rearrange(legalStorageKind, config, demand, async () => {
    const store = await mirrorStore(config);
    // Nothing connected needs the firm here: mirrors left over push in their own rounds.
    const storage = ids.length ? await legalStorage(config).catch(() => null) : null;
    const known = new Map<string, Known>();
    for (const id of ids) {
      // Out of reach now, a folder is where it was last seen; one this user lost has no mirror.
      const folder = storage ? await learn(config, storage, id).catch((error: unknown) => status(error) === 403 || status(error) === 404 ? null : storedFolder(store, id)) : storedFolder(store, id);
      if (folder) known.set(id, folder);
    }
    for (const [id, folder] of known) knownOf(config).set(id, folder);
    reachedByServer.set(runtimeDbPath(config), new Set(known.keys()));
    // A mirror for each connected folder that no other connected folder holds.
    return new Set([...known.values()].filter((folder) => !folder.chain.slice(0, -1).some((id, at) => known.has(id) && holds(folder, at, known.get(id) ?? null))).map((folder) => folder.id));
  });
  return true;
}

/** How long a folder a file was opened from stays synced here after the last time. */
const OPENED_FOR = 14 * 24 * 60 * 60_000;

/** Folders files were opened from in their own app lately (Files): synced here like projects' folders. */
export async function openedFolders(config: ServerConfig): Promise<string[]> {
  const store = await mirrorStore(config);
  store.db.run("DELETE FROM legal_storage_opened WHERE opened_at < ?", [Date.now() - OPENED_FOR]);
  return store.db.all("SELECT folder_id FROM legal_storage_opened").map((row) => String(row.folder_id));
}

/** A file of this folder was opened in its own app now. */
export async function noteOpenedFolder(config: ServerConfig, folderId: string): Promise<void> {
  (await mirrorStore(config)).db.run(`INSERT INTO legal_storage_opened (folder_id, opened_at) VALUES (?, ?)
    ON CONFLICT(folder_id) DO UPDATE SET opened_at = excluded.opened_at`, [folderId, Date.now()]);
}

/** The mirror wanted for a folder, by what is known of it. */
async function wantedMirror(config: ServerConfig, folderId: string) {
  const set = mirrorSet(legalStorageKind, config);
  await set.arranging;
  const store = await mirrorStore(config);
  const folder = knownOf(config).get(folderId) ?? storedFolder(store, folderId) ?? { id: folderId, chain: [folderId], names: [], permission: "viewer" };
  return mirrorOf(folder, (id) => set.wanted.has(id), (id) => knownOf(config).get(id) ?? storedFolder(store, id));
}

/** Runs a round now for the mirrors of these folders (all without), one at a time per mirror; resolves when done. */
export async function syncMirrors(config: ServerConfig, folderIds?: string[]): Promise<void> {
  const ids = folderIds === undefined ? undefined : (await Promise.all(folderIds.map((id) => wantedMirror(config, id)))).flatMap((mirror) => mirror ? [mirror.id] : []);
  await syncMirrorIds(legalStorageKind, config, ids);
}

/**
 * The user confirmed the deletions a folder's mirror held back (many at
 * once): the next round sends them, and resolves when it has run. For the
 * app's confirmation, e.g. `POST /workspace/:id/project/folders/v2/:connectionId/allow-deletions`.
 */
export async function allowMirrorDeletions(config: ServerConfig, folderId: string): Promise<void> {
  const mirror = await wantedMirror(config, folderId);
  if (mirror) await allowDeletions(legalStorageKind, config, mirror.id);
}

/** The counts of the mirror a folder is in, as last known here (no waiting). */
function countsOf(config: ServerConfig, folderId: string) {
  const set = mirrorSet(legalStorageKind, config);
  const folder = knownOf(config).get(folderId) ?? { id: folderId, chain: [folderId], names: [], permission: "viewer" };
  const mirror = mirrorOf(folder, (id) => set.wanted.has(id), (id) => knownOf(config).get(id) ?? null);
  return mirror ? mirrorCounts(legalStorageKind, config, mirror.id) : null;
}

/** Deletions made in a folder's mirror that its last round held back (many at once): they wait for `allowMirrorDeletions`. */
export function mirrorHeldDeletions(config: ServerConfig, folderId: string): number {
  return countsOf(config, folderId)?.held ?? 0;
}

/** Uploads and downloads of a folder's mirror not done yet, held deletions included; 1 while it has none or has not synced once. */
export function mirrorPending(config: ServerConfig, folderId: string): number {
  return countsOf(config, folderId)?.pending ?? 1;
}

/** Stops every mirror here, Legal storage's and cloud folders' (server shutdown): running rounds end, timers and watchers too. Asking again starts them. */
export function stopMirrors(config: ServerConfig): void {
  stopAllMirrors(config);
}
