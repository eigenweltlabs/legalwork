import { existsSync, watch } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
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

const records = z.array(z.tuple([z.string(), entrySchema]));
const indexSchema = z.union([
  z.object({ entries: records, opened: z.array(z.string()) }),
  // Earlier versions pre-populated every directory in the index.
  records.transform(entries => ({ entries, opened: entries.flatMap(([, item]) => item.folder ? [item.id] : []) })),
]);
export async function explorerSync(directory: string, account: string, volume: Volume, cloud: Cloud) {
  const { root, manifest } = paths(directory, account);
  // Preserve the last known base even for Office's replace-by-rename saves,
  // which may replace a placeholder with an ordinary file.
  const saved = await readFile(manifest, "utf8").catch(error => {
    if (error.code === "ENOENT") return "[]";
    throw error;
  });
  const index = indexSchema.parse(JSON.parse(saved));
  const known = new Map(index.entries);
  const folders = new Map<string, Entry>();
  for (const entry of known.values()) if (entry.folder) folders.set(entry.id, entry);
  const opened = new Set(index.opened.filter(id => folders.has(id)));
  const stable = new Map<string, string>();
  const pending = new Map<string, Set<string>>();
  const checked = new Set<string>();
  let recent = index.opened.at(-1);
  let changed = false;
  function remember(path: string, entry: Entry) {
    const name = key(relative(root, path));
    if (JSON.stringify(known.get(name)) === JSON.stringify(entry)) return;
    if (entry.folder) folders.set(entry.id, entry);
    known.set(name, entry);
    changed = true;
  }

  // Construct paths from validated folder names. Never follow a path supplied
  // by a watcher, a callback or the persisted index.
  function directoryFor(id: string) {
    const segments: string[] = [];
    const seen = new Set<string>();
    while (id !== "root") {
      const entry = folders.get(id);
      if (!entry || seen.has(id)) throw new Error("Missing folder.");
      seen.add(id);
      segments.unshift(windowsName.parse(entry.name));
      id = entry.parent;
    }
    return join(root, ...segments);
  }

  let writing = Promise.resolve();
  function persist() {
    writing = writing.catch(() => {}).then(async () => {
      if (!changed) return;
      changed = false;
      try {
        await writeFile(manifest + ".new", JSON.stringify({ entries: [...known], opened: [...opened] }), { mode: 0o600 });
        await rename(manifest + ".new", manifest);
      } catch (error) { changed = true; throw error; }
    });
    return writing;
  }

  function queue(id: string, name: string) {
    if (!pending.has(id)) pending.set(id, new Set());
    pending.get(id)?.add(key(name));
  }

  function localChange(path: string | null) {
    if (!path) { checked.clear(); return; }
    const parent = dirname(path);
    const id = parent === "." ? "root" : known.get(key(parent))?.id;
    if (id && (id === "root" || opened.has(id))) queue(id, basename(path));
  }

  // Only a completed OS delete can authorize trashing a specific revision.
  // Never infer intent from a missing file or trust a saved index to delete.
  const toTrash = new Map<string, Entry>();
  function trackedFile(identity: string) {
    try {
      const file = entrySchema.parse(JSON.parse(identity));
      if (file.folder || !file.writable || !opened.has(file.parent)) return;
      const path = join(directoryFor(file.parent), windowsName.parse(file.name));
      const prior = known.get(key(relative(root, path)));
      if (prior?.id === file.id && prior.sha === file.sha && prior.writable) return file;
    } catch { return; }
  }
  const deletes: Parameters<Cloud["start"]>[2] = {
    allow: identity => Boolean(trackedFile(identity)),
    completed(identity) {
      const file = trackedFile(identity);
      if (!file) return;
      toTrash.set(file.id, file);
      queue(file.parent, file.name);
    },
  };

  // Windows waits for this callback only on first access to a directory.
  // Never enumerate its descendants or download file contents here.
  const populate: Parameters<Cloud["start"]>[1] = async (identity, deliver) => {
    const parent = entrySchema.parse(JSON.parse(identity));
    if (!parent.folder) throw new Error("Expected folder.");
    const path = directoryFor(parent.id);
    const entries = (await volume.list(parent.id)).filter(item => windowsName.safeParse(item.name).success && !transient(item.name));
    await deliver(entries.map(entry => ({ name: entry.name, metadata: metadata(entry) })));
    for (const entry of entries) remember(join(path, entry.name), entry);
    opened.add(parent.id);
    checked.add(parent.id);
    recent = parent.id;
    changed = true;
    await persist().catch(() => console.warn("[legalstorage] Explorer index write pending."));
  };

  async function save(path: string, parent: string, name: string, base: Entry | undefined, remote: Entry | undefined, existing: boolean) {
    if (parent === "root" || transient(name) || !windowsName.safeParse(name).success) return;
    const before = await stamp(path);
    if (stable.get(path) !== before) { stable.set(path, before); queue(parent, name); return; }
    await scratch(async source => {
      await copyFile(path, source);
      if (await stamp(path) !== before) { queue(parent, name); return; }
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
    if (previous.folder && opened.has(previous.id)) {
      for (const name of await readdir(path)) {
        const child = join(path, name);
        const childEntry = known.get(key(relative(root, child)));
        if (childEntry?.parent === previous.id) await retire(child, childEntry);
      }
      if ((await readdir(path)).length) return;
    }
    await cloud.removeClean(path, marker.identity);
    known.delete(ref);
    if (previous.folder) {
      folders.delete(previous.id);
      opened.delete(previous.id);
      checked.delete(previous.id);
      pending.delete(previous.id);
    }
    stable.delete(path);
    changed = true;
  }

  async function refresh(localOnly = false) {
    let incomplete = false;
    async function folder(parent: string) {
      const path = directoryFor(parent);
      const writable = parent === "root" || folders.get(parent)?.writable;
      if (!(await safeStat(path)).isDirectory()) throw new Error("Invalid folder.");
      if (parent !== "root") {
        const marker = await cloud.inspect(path);
        // Unregistering the root turns nested placeholders into ordinary
        // directories. Only their verified parent may adopt them again.
        if (!marker) {
          const entry = folders.get(parent);
          if (entry) queue(entry.parent, entry.name);
          return;
        }
        if (entrySchema.parse(JSON.parse(marker.identity)).id !== parent) throw new Error("Replaced folder.");
      }
      const entries = await volume.list(parent);
      const remote = new Map(entries.map(entry => [key(entry.name), entry]));
      const local = new Map((await readdir(path)).map(name => [key(name), name]));
      const dirty = pending.get(parent);
      pending.delete(parent);
      const first = !checked.has(parent);
      const segments = localOnly && !first && dirty ? dirty : new Set([...remote.keys(), ...local.keys()]);
      for (const segment of segments) {
        const entry = remote.get(segment);
        const here = local.get(segment);
        const name = here ?? entry?.name ?? segment;
        if (!name || !windowsName.safeParse(name).success || transient(name)) continue;
        const child = join(path, name);
        const prior = known.get(key(relative(root, child)));
        try {
          const removed = prior && toTrash.get(prior.id);
          if (removed) {
            // A replacement save, changed permissions, or newer remote
            // revision cancels the delete. Re-check the exact path too.
            if (!here && entry?.id === removed.id && entry.sha === removed.sha && entry.writable
              && entry.name === removed.name && entry.parent === removed.parent
              && await lstat(child).then(() => false, error => error.code === "ENOENT")) {
              await volume.trash(removed.id, removed.sha, removed);
              known.delete(key(relative(root, child)));
              stable.delete(child);
              changed = true;
              toTrash.delete(removed.id);
              continue;
            }
            toTrash.delete(removed.id);
          }
          if (!here && !entry) continue;
          if (!here && entry) {
            await cloud.create(path, name, metadata(entry));
            remember(child, entry);
            continue;
          }
          // No per-file I/O for unchanged placeholders on idle refreshes.
          if (!first && !dirty?.has(segment) && entry && prior?.id === entry.id && prior.sha === entry.sha && prior.writable === entry.writable) continue;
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
            if (!placeholder) {
              opened.add(target.id);
              queue(target.id, "");
            }
          } else if (placeholder?.synced && entry && !entry.folder && entry.id === base?.id) {
            if (base.sha !== entry.sha || base.writable !== entry.writable) {
              await cloud.refresh(child, metadata(entry), placeholder.pinned);
            }
            if (placeholder.pinned && entry.size > 0) await cloud.keepOffline(child);
            remember(child, entry);
          } else if (!placeholder?.synced && writable && !entry?.folder) {
            await save(child, parent, name, base, entry, !!placeholder);
          } else throw new Error("Conflicting file.");
        } catch { incomplete = true; queue(parent, name); }
      }
      checked.add(parent);
    }

    // Local file notifications take priority. Rotate through only folders
    // previously populated, with a fixed budget independent of tree depth.
    const targets = new Set<string>();
    if (!localOnly) {
      targets.add("root");
      if (recent && opened.has(recent)) targets.add(recent);
      const next = opened.values().next().value;
      if (next) { targets.add(next); opened.delete(next); opened.add(next); }
    }
    for (const id of pending.keys()) {
      if (targets.size >= 3) break;
      targets.add(id);
    }
    // Process a selected parent before its child on re-registration.
    const ordered = [...targets].sort((a, b) => a === "root" || folders.get(b)?.parent === a ? -1
      : b === "root" || folders.get(a)?.parent === b ? 1 : 0);
    for (const id of ordered) {
      if (id !== "root" && !opened.has(id)) continue;
      try { await folder(id); }
      catch { incomplete = true; }
    }
    await persist();
    if (incomplete) throw new Error("Some LegalStorage changes are still pending.");
  }
  return { refresh, populate, localChange, persist, deletes, hasDeletes: () => toTrash.size > 0 };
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
  const sync = await explorerSync(profile, account, volume, cloud);
  if (!await cloud.ownsRoot() && (await readdir(root)).length && !(await readdir(dirname(root))).includes("index.json")) {
    throw new Error("Cannot adopt an existing local folder.");
  }
  let watcher: ReturnType<typeof watch> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = Promise.resolve();
  let stopped = false;
  function refresh(localOnly = false) {
    pending = pending.catch(() => {}).then(async () => {
      if (!watcher) sync.localChange(null);
      await sync.refresh(localOnly);
    });
    return pending;
  }
  await cloud.start(hydrate(volume), sync.populate, {
    allow: sync.deletes.allow,
    completed(identity) {
      if (stopped) return;
      sync.deletes.completed(identity);
      // Give replace-by-rename saves a chance to finish. A burst of
      // confirmed deletes schedules one check of changed folders only.
      if (timer || !sync.hasDeletes()) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (sync.hasDeletes()) void refresh(true).catch(() => {});
      }, 1_500);
      timer.unref();
    },
  });
  try {
    // On Windows a single ReadDirectoryChangesW subscription covers the
    // entire root. Events queue names only and never walk the tree.
    watcher = watch(root, { recursive: true, persistent: false }, (_event, name) => sync.localChange(name));
    watcher.on("error", () => { watcher?.close(); watcher = undefined; sync.localChange(null); });
    const icon = join(resources, "icons", "legal-storage.ico");
    explorerLocation(account, root, existsSync(icon) ? icon : process.execPath);
    // A single locked or conflicting item must not tear down the callback
    // connection or reset the stability check for all the other documents.
    await refresh().catch(() => console.warn("[legalstorage] Explorer changes pending."));
  } catch (error) {
    stopped = true;
    clearTimeout(timer);
    watcher?.close();
    await cloud.stop(false);
    throw error;
  }
  return {
    refresh,
    async stop(remove) {
      stopped = true;
      clearTimeout(timer);
      watcher?.close();
      await pending.catch(() => {});
      if (!remove && sync.hasDeletes()) await refresh(true).catch(() => {});
      if (remove) explorerLocation(account, null, "");
      await cloud.stop(remove);
      await sync.persist();
    },
  };
}
