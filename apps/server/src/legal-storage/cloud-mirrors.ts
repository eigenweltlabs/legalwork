import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { StorageEntry, StorageInput } from "@legalwork/types/file-storage";

import { hashSource } from "../eigenwelt-projects.js";
import { ApiError } from "../errors.js";
import { conflict, entry, type StorageAdapter } from "../file-storage/common.js";
import { withStorage } from "../file-storage/service.js";
import { fileKey, MAX_LOCAL_FILES, safeRemotePath } from "../project-file-sync.js";
import { runtimeDbPath } from "../runtime-db.js";
import type { ServerConfig } from "../types.js";
import { allowDeletions, messageOf, mirrorCounts, mirrorSet, mirrorStore, rearrange, syncMirrorIds, type MirrorKind, type MirrorStore, type RoundRemote } from "./mirror-engine.js";

/**
 * Folders of connected storage (SharePoint, OneDrive, Google Drive, WebDAV,
 * SMB, S3…) mirrored on this computer like Legal storage's
 * (mirror-engine.ts): the agent works on a copy at `<runtime dir>/Cloud
 * folders/<hash of connection and path>/`, kept in step both ways. A folder
 * inside another connected folder of the same connection is that mirror's
 * subfolder.
 *
 * Sync names a file's version by its sha256; providers name theirs by eTag,
 * or time and size. So each file's sha256 is learned when this computer
 * downloads or writes it, and kept by how the provider lists it
 * (`cloud_mirror_versions`): listed unchanged, it is that sha256; listed
 * otherwise, a value no sha256 equals, so it comes down (and is taken that
 * round). A write names the provider's own version from that download. A
 * provider that cannot write on a condition (WebDAV without strong eTags,
 * say) is written after checking the file is still what was last agreed:
 * between that check and the write, the last writer wins.
 */
export type CloudFolderRef = { connectionId: string; path: string };
/** How this server reaches a connection's storage (routes/file-storage.ts registers it). */
export type CloudConnections = (connectionId: string) => Promise<StorageInput & { name: string; readOnly: boolean }>;

const openers = new Map<string, CloudConnections>();
export function registerCloudConnections(config: ServerConfig, open: CloudConnections): void {
  openers.set(runtimeDbPath(config), open);
}
const openConnection = (config: ServerConfig, connectionId: string) => {
  const open = openers.get(runtimeDbPath(config));
  if (!open) throw new ApiError(503, "cloud_connections_unavailable", "Connected storage is not available on this server.");
  return open(connectionId);
};

const clean = (path: string) => path.split("/").filter(Boolean).join("/").normalize("NFC");
const refOf = (ref: CloudFolderRef): CloudFolderRef => ({ connectionId: ref.connectionId, path: clean(ref.path) });
/** A mirror's id and folder name: stable for the connection and path. */
const idOf = (ref: CloudFolderRef) => createHash("sha256").update(`${ref.connectionId}\n${ref.path}`).digest("hex").slice(0, 16);
const inside = (path: string, root: string) => root === "" ? path : path.slice(root.length + 1);
const parentOf = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
/** Whether a folder lies in another of the same connection, by a path that syncs there. */
const holds = (holder: CloudFolderRef, ref: CloudFolderRef) => holder.connectionId === ref.connectionId
  && (holder.path === ref.path || ((holder.path === "" || fileKey(ref.path).startsWith(`${fileKey(holder.path)}/`)) && safeRemotePath(inside(ref.path, holder.path))));

function storedRef(store: MirrorStore, id: string): CloudFolderRef | null {
  const row = store.db.get("SELECT connection_id, path FROM cloud_mirror_refs WHERE mirror_id = ?", [id]);
  return row ? { connectionId: String(row.connection_id), path: String(row.path) } : null;
}
const saveRef = (store: MirrorStore, id: string, ref: CloudFolderRef) =>
  store.db.run("INSERT INTO cloud_mirror_refs (mirror_id, connection_id, path) VALUES (?, ?, ?) ON CONFLICT(mirror_id) DO UPDATE SET connection_id = excluded.connection_id, path = excluded.path", [id, ref.connectionId, ref.path]);

type Learned = { listed: string | null; sha256: string; version: string; checked: string | null };
function versions(store: MirrorStore, connectionId: string) {
  return {
    get(path: string): Learned | null {
      const row = store.db.get("SELECT * FROM cloud_mirror_versions WHERE connection_id = ? AND path_key = ?", [connectionId, path]);
      return row ? { listed: typeof row.listed === "string" ? row.listed : null, sha256: String(row.sha256), version: String(row.version), checked: typeof row.checked === "string" ? row.checked : null } : null;
    },
    put(path: string, learned: Learned) {
      store.db.run(`INSERT INTO cloud_mirror_versions (connection_id, path_key, listed, sha256, version, checked) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(connection_id, path_key) DO UPDATE SET listed = excluded.listed, sha256 = excluded.sha256, version = excluded.version, checked = excluded.checked`,
      [connectionId, path, learned.listed, learned.sha256, learned.version, learned.checked]);
    },
    drop(path: string) {
      store.db.run("DELETE FROM cloud_mirror_versions WHERE connection_id = ? AND path_key = ?", [connectionId, path]);
    },
  };
}

/** How the provider lists a file: its eTag where it lists one, else time and size. */
const listedAs = (file: StorageEntry) => file.version ?? `${file.modifiedAt ?? ""}|${file.size ?? ""}`;
const readOnly = () => new ApiError(403, "cloud_folder_read_only", "This connection is read-only. Change its access in Integrations to write files.");
const unconditional = (error: unknown) => error instanceof ApiError && error.code === "storage_version_unavailable";

/** Folders listed at once in a walk: a large tree waits on far fewer round trips. */
const LIST_AT_ONCE = 6;

/** Everything under a folder, by walking its listing a level at a time: files and folders by their path in it. */
async function walk(adapter: StorageAdapter, root: string): Promise<{ files: (StorageEntry & { at: string })[]; folders: string[] }> {
  const files: (StorageEntry & { at: string })[] = [];
  const folders: string[] = [];
  const list = async (folder: string): Promise<string[]> => {
    const inner: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await adapter.list(folder, cursor);
      for (const item of page.entries) {
        const at = inside(item.path, root);
        if (item.kind === "folder") {
          folders.push(at);
          inner.push(item.path);
        } else files.push({ ...item, at });
      }
      cursor = page.nextCursor;
    } while (cursor && files.length <= MAX_LOCAL_FILES);
    return inner;
  };
  for (let level = [root]; level.length > 0 && files.length <= MAX_LOCAL_FILES;) {
    const next: string[] = [];
    for (let at = 0; at < level.length && files.length <= MAX_LOCAL_FILES; at += LIST_AT_ONCE)
      next.push(...(await Promise.all(level.slice(at, at + LIST_AT_ONCE).map(list))).flat());
    level = next;
  }
  return { files, folders };
}

/** A round's view of a cloud folder through its connection's adapter, versions named by sha256 (see above). */
export function cloudRemote(adapter: StorageAdapter, root: string, listing: Awaited<ReturnType<typeof walk>>, learned: ReturnType<typeof versions>, options: { readOnly: boolean }): RoundRemote {
  const full = (path: string) => root ? `${root}/${path}` : path;
  const listed = new Map(listing.files.map((file) => [fileKey(file.at), file]));
  const folderKeys = new Set(listing.folders.map(fileKey));
  const folderPaths = [...listing.folders];
  /** The version sync saw for each file this round. */
  const shown = new Map<string, string>();

  async function makeFolder(path: string): Promise<void> {
    if (!path || folderKeys.has(fileKey(path))) return;
    if (options.readOnly) throw readOnly();
    await makeFolder(parentOf(path));
    await adapter.mkdir(full(path)).catch((error: unknown) => {
      if (!(error instanceof ApiError && error.status === 409)) throw error;
    });
    folderKeys.add(fileKey(path));
    folderPaths.push(path);
  }

  /** What is there after this computer wrote it: its version for the next write, and its stat version to know the listing that shows it. */
  async function learnWritten(target: string, sha256: string) {
    const checked = (await adapter.stat(target))?.version || null;
    const back = await adapter.download(target);
    const still = (await adapter.stat(target))?.version || null;
    if (back.sha256 === sha256 && still === checked) learned.put(target, { listed: null, sha256, version: back.version, checked });
    else learned.drop(target);
  }

  /** The last agreed file's provider version, for a conditional write or delete; refused when it is not what sync means. */
  const agreed = (target: string, sha256: string | undefined) => {
    const row = learned.get(target);
    if (!row || (sha256 !== undefined && row.sha256 !== sha256)) conflict();
    return row;
  };

  return {
    folders: () => [...folderPaths],
    makeFolder,
    async listFiles() {
      const entries: StorageEntry[] = [];
      for (const file of listing.files) {
        const as = listedAs(file);
        const row = learned.get(full(file.at));
        let version = row && row.listed === as ? row.sha256 : null;
        // Written here since: the listing that shows it is learned, once the provider still has what was written.
        if (version === null && row && row.listed === null && row.checked && (row.checked === as || (await adapter.stat(full(file.at)).catch(() => null))?.version === row.checked)) {
          learned.put(full(file.at), { ...row, listed: as, checked: null });
          version = row.sha256;
        }
        const named = version ?? `listed:${as}`;
        shown.set(fileKey(file.at), named);
        entries.push({ ...entry(file.at, "file", file.size, file.modifiedAt), version: named });
      }
      return { entries };
    },
    async download(path, destination) {
      const target = full(path);
      const received = await adapter.download(target, destination);
      const file = listed.get(fileKey(path));
      learned.put(target, { listed: file ? listedAs(file) : null, sha256: received.sha256, version: received.version, checked: null });
      // The file as listed this round: sync may take it now.
      return { ...received, version: shown.get(fileKey(path)) ?? received.sha256 };
    },
    async upload(path, source, contentType, condition) {
      if (options.readOnly) throw readOnly();
      const target = full(path);
      const { sha256 } = await hashSource(source);
      await makeFolder(parentOf(path));
      if (condition.createOnly || condition.version === undefined) await adapter.upload(target, source, contentType, { createOnly: true });
      else {
        const row = agreed(target, condition.version);
        try {
          await adapter.upload(target, source, contentType, { version: row.version });
        } catch (error) {
          if (!unconditional(error)) throw error;
          // No conditional writes here: checked just before, then the last writer wins.
          if ((await adapter.download(target)).sha256 !== row.sha256) conflict();
          await adapter.upload(target, source, contentType, {});
        }
      }
      await learnWritten(target, sha256);
    },
    async deleteFile(path, condition) {
      if (options.readOnly) throw readOnly();
      if (!adapter.deleteFile) throw new ApiError(400, "storage_delete_unsupported", "This storage cannot delete files.");
      const target = full(path);
      const row = agreed(target, condition?.version);
      try {
        await adapter.deleteFile(target, { version: row.version });
      } catch (error) {
        if (!unconditional(error)) throw error;
        if ((await adapter.download(target)).sha256 !== row.sha256) conflict();
        await adapter.deleteFile(target);
      }
      learned.drop(target);
    },
    async removeFolder(path, agreedFolders) {
      if (options.readOnly) return "refused";
      if (!adapter.deleteFolder) return "refused";
      const now = await walk(adapter, full(path)).catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      });
      if (!now) return "removed";
      if (now.files.length || now.folders.some((folder) => !agreedFolders.has(fileKey(`${path}/${folder}`)))) return "kept";
      try {
        // Innermost first, each only while empty: nothing put there meanwhile goes with it.
        for (const folder of [...now.folders].sort((left, right) => right.length - left.length)) await adapter.deleteFolder(full(`${path}/${folder}`), false);
        await adapter.deleteFolder(full(path), false);
        return "removed";
      } catch (error) {
        if (error instanceof ApiError && error.status === 403) return "refused";
        if (error instanceof ApiError && error.status === 409) return "kept";
        throw error;
      }
    },
  };
}

/** The last round's failure of each mirror, by status, while it lasts: a folder gone or out of reach says so. */
const failures = new Map<string, number>();

/** Where this computer's cloud mirrors are: one folder per mirror, named by a hash of its connection and path. */
export function cloudMirrorRoot(config: ServerConfig): string {
  return join(dirname(runtimeDbPath(config)), "Cloud folders");
}

const cloudKind: MirrorKind = {
  name: "cloud",
  root: cloudMirrorRoot,
  stateDir: (config, id) => join(dirname(runtimeDbPath(config)), "cloud-folders-sync", id),
  async open(config, id, _wanted, run) {
    const store = await mirrorStore(config);
    const ref = storedRef(store, id);
    try {
      if (!ref) throw new ApiError(404, "cloud_folder_unknown", "This cloud folder is no longer known here.");
      const connection = await openConnection(config, ref.connectionId);
      const result = await withStorage(connection, async (adapter) => {
        const listing = await walk(adapter, ref.path);
        return run({
          remote: cloudRemote(adapter, ref.path, listing, versions(store, ref.connectionId), { readOnly: connection.readOnly }),
          readOnly: connection.readOnly, fileCount: listing.files.length, hasContent: listing.files.length > 0 || listing.folders.length > 0,
          name: ref.path.split("/").at(-1) || connection.name, includes: () => true,
        });
      });
      failures.delete(id);
      return result;
    } catch (error) {
      failures.set(id, error instanceof ApiError ? error.status : 0);
      throw error;
    }
  },
};

/** The mirror a folder is in: the outermost of those wanted (or, before any demand, those here) that holds it. */
async function holderOf(config: ServerConfig, ref: CloudFolderRef, wantedOnly = false): Promise<{ id: string; ref: CloudFolderRef } | null> {
  const set = mirrorSet(cloudKind, config);
  const store = await mirrorStore(config);
  const ids = set.arranged || wantedOnly ? [...set.wanted] : store.mirrorIds(cloudKind.name);
  const holders = ids.flatMap((id) => {
    const held = storedRef(store, id);
    return held && holds(held, ref) ? [{ id, ref: held }] : [];
  });
  return holders.sort((left, right) => left.ref.path.length - right.ref.path.length)[0] ?? null;
}

export async function resolveCloudMirror(config: ServerConfig, input: CloudFolderRef): Promise<{ state: "ready" | "syncing"; localPath: string; readOnly: boolean; error?: string } | { state: "no-access" | "offline" | "missing"; error?: string }> {
  const ref = refOf(input);
  let connection: Awaited<ReturnType<CloudConnections>>;
  try {
    connection = await openConnection(config, ref.connectionId);
  } catch (error) {
    return { state: "no-access", error: messageOf(error) };
  }
  const holder = await holderOf(config, ref) ?? { id: idOf(ref), ref };
  const store = await mirrorStore(config);
  const row = store.mirror(holder.id);
  const error = row?.error ? { error: row.error } : {};
  const synced = (row?.syncedAt ?? null) !== null;
  const failed = failures.get(holder.id);
  if (!synced && failed !== undefined) return { state: failed === 404 ? "missing" : failed === 403 || failed === 401 ? "no-access" : "offline", ...error };
  const localPath = join(cloudMirrorRoot(config), holder.id, ...inside(ref.path, holder.ref.path).split("/").filter(Boolean));
  if (synced) await mkdir(localPath, { recursive: true });
  return { state: synced ? "ready" : "syncing", localPath, readOnly: connection.readOnly, ...error };
}

/**
 * The cloud folders projects on this computer connect, all of them: their
 * mirrors start or keep running, the others push and go. Arranged in the
 * background; `syncCloudMirrors` waits for it. False when nothing changed.
 */
export function setCloudMirrorDemand(config: ServerConfig, input: CloudFolderRef[]): boolean {
  const refs = new Map(input.map(refOf).map((ref) => [idOf(ref), ref]));
  const demand = JSON.stringify([...refs.keys()].sort());
  if (demand === mirrorSet(cloudKind, config).demand) return false;
  rearrange(cloudKind, config, demand, async () => {
    const store = await mirrorStore(config);
    const wanted = [...refs].filter(([, ref]) => ![...refs.values()].some((other) => other !== ref && holds(other, ref)));
    for (const [id, ref] of wanted) saveRef(store, id, ref);
    wantedRefs.set(runtimeDbPath(config), new Map(wanted));
    return new Set(wanted.map(([id]) => id));
  });
  return true;
}

/** Runs a round now for the mirrors of these folders (all without), one at a time per mirror; resolves when done. */
export async function syncCloudMirrors(config: ServerConfig, refs?: CloudFolderRef[]): Promise<void> {
  await mirrorSet(cloudKind, config).arranging;
  const ids = refs === undefined ? undefined : (await Promise.all(refs.map((ref) => holderOf(config, refOf(ref), true)))).flatMap((holder) => holder ? [holder.id] : []);
  await syncMirrorIds(cloudKind, config, ids);
}

/** Uploads and downloads of a folder's mirror not done yet, held deletions included; 1 while it has none or has not synced once. */
export function cloudMirrorPending(config: ServerConfig, ref: CloudFolderRef): number {
  const id = wantedHolder(config, refOf(ref));
  return (id ? mirrorCounts(cloudKind, config, id)?.pending : undefined) ?? 1;
}

/** Deletions made in a folder's mirror that its last round held back (many at once): they wait for `allowCloudMirrorDeletions`. */
export function cloudMirrorHeldDeletions(config: ServerConfig, ref: CloudFolderRef): number {
  const id = wantedHolder(config, refOf(ref));
  return (id ? mirrorCounts(cloudKind, config, id)?.held : undefined) ?? 0;
}

/** The user confirmed the deletions a folder's mirror held back: the next round sends them; resolves when it ran. */
export async function allowCloudMirrorDeletions(config: ServerConfig, ref: CloudFolderRef): Promise<void> {
  const holder = await holderOf(config, refOf(ref), true);
  if (holder) await allowDeletions(cloudKind, config, holder.id);
}

/** The folders of the wanted mirrors, as last arranged here: the counts are read without waiting. */
const wantedRefs = new Map<string, Map<string, CloudFolderRef>>();
function wantedHolder(config: ServerConfig, ref: CloudFolderRef): string | null {
  const set = mirrorSet(cloudKind, config);
  const known = wantedRefs.get(runtimeDbPath(config));
  const holders = [...set.wanted].flatMap((id) => {
    const held = known?.get(id);
    return held && holds(held, ref) ? [{ id, path: held.path }] : [];
  });
  return holders.sort((left, right) => left.path.length - right.path.length)[0]?.id ?? null;
}
