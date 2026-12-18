import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { hashSource, PROJECT_MAX_FILE_BYTES } from "../../eigenwelt-projects.js";
import { cloudFiles } from "../../windows-native/cloud-files.js";
import { explorerLocation } from "../../windows-native/explorer-location.js";
import { entrySchema, scratch, transient, windowsName, type Entry, type NativeSession, type Volume } from "./volume.js";

type Cloud = ReturnType<typeof cloudFiles>;
const metadata = (entry: Entry) => ({ ...entry, identity: JSON.stringify(entry) });
const key = (name: string) => name.normalize("NFC").toLowerCase();
const paths = (directory: string, account: string) => {
  const parent = join(directory, "legalstorage-explorer", account);
  return { root: join(parent, "LegalStorage"), manifest: join(parent, "index.json") };
};

/** Only metadata is projected initially. CF_FETCH_DATA is called by Windows
 * on open or pin. Transfer verified bytes in aligned, bounded chunks. */
export function hydrate(volume: Volume): Parameters<Cloud["start"]>[0] {
  return async (identity, offset, length, deliver) => {
    const file = entrySchema.parse(JSON.parse(identity));
    if (file.folder || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) ||
        length < 1 || offset + length > file.size) throw new Error("Invalid file range.");
    await volume.download(file.id, file.sha, async (path, entry) => {
      if (entry.size !== file.size) throw new Error("Size changed.");
      const source = await open(path, "r");
      try {
        for (let start = offset; start < offset + length;) {
          const chunk = Buffer.alloc(Math.min(4 * 1024 * 1024, offset + length - start));
          const { bytesRead } = await source.read(chunk, 0, chunk.length, start);
          if (bytesRead !== chunk.length) throw new Error("Incomplete download.");
          await deliver(chunk, start);
          start += bytesRead;
        }
      } finally { await source.close(); }
    });
  };
}

async function safeStat(path: string) {
  const info = await lstat(path, { bigint: true });
  if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()) || (info.isFile() && info.nlink !== 1n)
    || key(await realpath(path)) !== key(resolve(path))) throw new Error("Unsafe local entry.");
  return info;
}

async function stamp(path: string) {
  const info = await safeStat(path);
  if (!info.isFile() || info.size > PROJECT_MAX_FILE_BYTES) throw new Error("Invalid document.");
  return [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

const indexSchema = z.array(z.tuple([z.string(), entrySchema]));
export async function explorerSync(directory: string, account: string, volume: Volume, cloud: Cloud) {
  const { root, manifest } = paths(directory, account);
  // Preserve the last known base even for Office's replace-by-rename saves,
  // which may replace a placeholder with an ordinary file.
  const saved = await readFile(manifest, "utf8").catch(error => {
    if (error.code === "ENOENT") return "[]";
    throw error;
  });
  const known = new Map(indexSchema.parse(JSON.parse(saved)));
  const stable = new Map<string, string>();
  let changed = false;
  function remember(path: string, entry: Entry) {
    const name = key(relative(root, path));
    if (JSON.stringify(known.get(name)) === JSON.stringify(entry)) return;
    known.set(name, entry);
    changed = true;
  }

  async function save(path: string, parent: string, name: string, base: Entry | undefined, remote: Entry | undefined, existing: boolean) {
    if (parent === "root" || transient(name) || !windowsName.safeParse(name).success) return;
    const before = await stamp(path);
    if (stable.get(path) !== before) { stable.set(path, before); return; }
    await scratch(async source => {
      await copyFile(path, source);
      if (await stamp(path) !== before) return;
      const snapshot = await hashSource(source);
      let result: Entry;
      if (remote && remote.sha === snapshot.sha256) result = remote;
      else {
        if (base && (!remote || remote.id !== base.id || remote.sha !== base.sha)) throw new Error("Conflicting local revision.");
        if (!base && remote) throw new Error("Unexpected local replacement.");
        result = await volume.save(parent, name, source, base);
      }
      remember(path, result);
      await cloud.commit(path, metadata(result), existing, async () => await stamp(path) === before);
      stable.delete(path);
    });
  }

  // Only release entries we previously projected and that the filter still
  // marks clean. An unknown child (including a link) keeps its parent intact.
  async function retire(path: string, previous: Entry) {
    const info = await safeStat(path);
    const ref = key(relative(root, path));
    const marker = await cloud.inspect(path);
    if (!marker?.synced || known.get(ref)?.id !== previous.id || previous.folder !== info.isDirectory()) return;
    if (entrySchema.parse(JSON.parse(marker.identity)).id !== previous.id) return;
    if (previous.folder) {
      for (const name of await readdir(path)) {
        const child = join(path, name);
        const childEntry = known.get(key(relative(root, child)));
        if (childEntry?.parent === previous.id) await retire(child, childEntry);
      }
      if ((await readdir(path)).length) return;
    }
    await cloud.removeClean(path, marker.identity);
    known.delete(ref);
    stable.delete(path);
    changed = true;
  }

  async function refresh() {
    const visited = new Set<string>();
    let incomplete = false;
    async function folder(path: string, parent: string, writable: boolean) {
      if (visited.has(parent) || !(await safeStat(path)).isDirectory()) throw new Error("Invalid folder.");
      visited.add(parent);
      const entries = await volume.list(parent);
      const remote = new Map(entries.map(entry => [key(entry.name), entry]));
      const local = new Map((await readdir(path)).map(name => [key(name), name]));
      for (const segment of new Set([...remote.keys(), ...local.keys()])) {
        const entry = remote.get(segment);
        const here = local.get(segment);
        const name = here ?? entry?.name;
        if (!name || !windowsName.safeParse(name).success || transient(name)) continue;
        const child = join(path, name);
        const prior = known.get(key(relative(root, child)));
        try {
          if (!here && entry) {
            await cloud.create(path, name, metadata(entry));
            remember(child, entry);
            if (entry.folder) await folder(child, entry.id, entry.writable);
            continue;
          }
          const info = await safeStat(child);
          const placeholder = await cloud.inspect(child);
          const base = placeholder ? entrySchema.parse(JSON.parse(placeholder.identity)) : prior;
          if (!entry && placeholder?.synced && base && base.parent === parent && key(base.name) === segment) {
            await retire(child, base);
            continue;
          }
          if (info.isDirectory()) {
            const target = entry ?? (writable && !base ? await volume.save(parent, name) : undefined);
            if (!target?.folder || (base && base.id !== target.id)) throw new Error("Conflicting folder.");
            if (!placeholder) await cloud.commit(child, metadata(target), false, async () => true);
            remember(child, target);
            await folder(child, target.id, target.writable);
          } else if (placeholder?.synced && entry && !entry.folder && entry.id === base?.id) {
            if (base.sha !== entry.sha || base.writable !== entry.writable) {
              await cloud.refresh(child, metadata(entry), placeholder.pinned);
            }
            if (placeholder.pinned && entry.size > 0) await cloud.keepOffline(child);
            remember(child, entry);
          } else if (!placeholder?.synced && writable && !entry?.folder) {
            await save(child, parent, name, base, entry, !!placeholder);
          } else throw new Error("Conflicting file.");
        } catch { incomplete = true; }
      }
    }
    try { await folder(root, "root", true); }
    finally {
      if (changed) {
        await writeFile(manifest + ".new", JSON.stringify([...known]), { mode: 0o600 });
        await rename(manifest + ".new", manifest);
        changed = false;
      }
    }
    if (incomplete) throw new Error("Some LegalStorage changes are still pending.");
  }
  return refresh;
}

export async function removeExplorer(directory: string, account: string) {
  const { root } = paths(await realpath(directory), account);
  explorerLocation(account, null, "");
  await cloudFiles(root, account).stop(true);
}

export async function startExplorer(directory: string, account: string, volume: Volume, resources: string): Promise<NativeSession> {
  // Windows may supply an 8.3 profile path. Expand the trusted profile once,
  // then reject links and junctions below it, including the sync root itself.
  const profile = await realpath(directory);
  const { root } = paths(profile, account);
  await mkdir(root, { recursive: true });
  await safeStat(root);
  const cloud = cloudFiles(root, account);
  const refresh = await explorerSync(profile, account, volume, cloud);
  if (!await cloud.ownsRoot() && (await readdir(root)).length && !(await readdir(dirname(root))).includes("index.json")) {
    throw new Error("Cannot adopt an existing local folder.");
  }
  await cloud.start(hydrate(volume));
  try {
    const icon = join(resources, "icons", "legal-storage.ico");
    explorerLocation(account, root, existsSync(icon) ? icon : process.execPath);
    // A single locked or conflicting item must not tear down the callback
    // connection or reset the stability check for all the other documents.
    await refresh().catch(() => console.warn("[legalstorage] Explorer changes pending."));
  } catch (error) {
    await cloud.stop(false);
    throw error;
  }
  return {
    refresh,
    async stop(remove) {
      if (remove) explorerLocation(account, null, "");
      await cloud.stop(remove);
    },
  };
}
