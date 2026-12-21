import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { cloudLayouts, type Placeholder } from "../../windows-native/cloud-files.js";
import { fakeLegalStorage } from "../testing.js";
import { nativeVolume } from "./volume.js";
import { explorerSync, hydrate } from "./explorer.js";

test("Cloud Files layouts match the 64-bit Windows SDK, including padded unions", () => {
  const k: typeof import("koffi") = createRequire(import.meta.url)("koffi");
  const t = cloudLayouts(k);
  expect(k.pointer(t.transfer)).not.toBe(t.callback);
  expect(cloudLayouts(k).callback).toBe(t.callback);
  expect(k.sizeof(t.registration)).toBe(72);
  expect(k.sizeof(t.create)).toBe(88);
  expect(k.sizeof(t.info)).toBe(152);
  expect(k.offsetof(t.info, "identity")).toBe(88);
  expect(k.offsetof(t.info, "request")).toBe(144);
  expect(k.offsetof(t.fetch, "offset")).toBe(16);
  expect(k.sizeof(t.operation)).toBe(48);
  expect(k.sizeof(t.transfer)).toBe(40);
  expect(k.sizeof(t.acknowledgement)).toBe(16);
  expect(k.sizeof(t.placeholders)).toBe(40);
  expect(k.offsetof(t.placeholders, "entries")).toBe(24);
  expect(k.sizeof(t.callbackRecord)).toBe(16);
});

test("Explorer hydrates only the verified requested range and rejects stale identities", async () => {
  const dms = fakeLegalStorage();
  const top = dms.addFolder({ parentId: null, name: "Client" });
  dms.put(top, "Note.txt", "abcdefghij");
  const volume = nativeVolume(async () => dms, "user-me");
  const [entry] = await volume.list("d_" + top);
  const bytes: Buffer[] = [];
  const read = hydrate(volume);
  const id = JSON.stringify(entry);
  await read(id, 2, 4, async (chunk, offset) => { expect(offset).toBe(2); bytes.push(chunk); });
  expect(Buffer.concat(bytes).toString()).toBe("cdef");
  await expect(read(id, 0, 11, async () => {})).rejects.toThrow();
  dms.put(top, entry.name, "newer");
  await expect(read(id, 0, 4, async () => {})).rejects.toMatchObject({ status: 409 });
});

test("Explorer projects placeholders, publishes stable saves, and preserves local edits on conflict", async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "lw-projection-"));
  const root = join(directory, "legalstorage-explorer", "test", "LegalStorage");
  const placeholders = new Map<string, Placeholder>();
  const dms = fakeLegalStorage();
  const top = dms.addFolder({ parentId: null, name: "Client" });
  dms.put(top, "Note.txt", "initial");
  const volume = nativeVolume(async () => dms, "user-me");
  const file = join(root, "Client", "Note.txt");
  const { refresh: sync, populate, localChange } = await explorerSync(directory, "test", volume, {
    ownsRoot: async () => true,
    start: async () => {},
    stop: async () => {},
    async create(parent, name, entry) {
      const path = join(parent, name);
      if (entry.folder) await mkdir(path);
      else await writeFile(path, "");
      placeholders.set(path, { identity: entry.identity, synced: true, pinned: false });
    },
    inspect: async path => placeholders.get(path) ?? null,
    async refresh(path, entry) {
      placeholders.set(path, { identity: entry.identity, synced: true, pinned: false });
    },
    async keepOffline() {},
    async removeClean(path) { await rm(path); },
    async commit(path, entry, _existing, unchanged) {
      if (!await unchanged()) throw new Error("Unstable");
      placeholders.set(path, { identity: entry.identity, synced: true, pinned: false });
    },
  });
  try {
    await mkdir(root, { recursive: true });
    await sync();
    expect(dms.calls).toEqual(["list top"]);
    const client = placeholders.get(join(root, "Client"));
    if (!client) throw new Error("Missing folder.");
    await populate(client.identity, async entries => {
      for (const { name, metadata } of entries) {
        const path = join(root, "Client", name);
        await writeFile(path, "");
        placeholders.set(path, { identity: metadata.identity, synced: true, pinned: false });
      }
    });
    expect((await readFile(file)).length).toBe(0);
    expect(dms.calls.some(call => call.startsWith("download"))).toBe(false);
    // Word saves a replacement under the old path.
    placeholders.delete(file);
    await writeFile(file, "saved");
    localChange(join("Client", "Note.txt"));
    await sync(true);
    expect(dms.content(top, "Note.txt")).toBe("initial");
    await sync();
    expect(dms.content(top, "Note.txt")).toBe("saved");
    const local = placeholders.get(file);
    if (!local) throw new Error("Missing placeholder.");
    local.synced = false;
    await writeFile(file, "keep my edits");
    localChange(join("Client", "Note.txt"));
    dms.put(top, "Note.txt", "changed elsewhere");
    await sync();
    await expect(sync()).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("keep my edits");
    expect(dms.content(top, "Note.txt")).toBe("changed elsewhere");
    if (process.platform !== "win32") {
      const secret = join(directory, "outside.txt");
      await writeFile(secret, "private");
      await symlink(secret, join(root, "Client", "link.txt"));
      await expect(sync()).rejects.toThrow();
      expect(dms.content(top, "link.txt")).toBeNull();
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Explorer only lists opened folders and bounds idle work even with a large tree", async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "lw-demand-"));
  const root = join(directory, "legalstorage-explorer", "test", "LegalStorage");
  const placeholders = new Map<string, Placeholder>();
  const dms = fakeLegalStorage();
  const client = dms.addFolder({ parentId: null, name: "Client" });
  for (let i = 0; i < 100; i++) {
    const id = dms.addFolder({ parentId: client, name: "Folder" + i });
    dms.put(id, "untouched.txt", "online");
  }
  const volume = nativeVolume(async () => dms, "user-me");
  let filesInspected = 0;
  const cloud = {
    async ownsRoot() { return true; }, async start() {}, async stop() {}, async keepOffline() {},
    async create(parent, name, entry) {
      const path = join(parent, name);
      if (entry.folder) await mkdir(path);
      else await writeFile(path, "");
      placeholders.set(path, { identity: entry.identity, synced: true, pinned: false });
    },
    async inspect(path) {
      if (path.endsWith(".txt")) filesInspected++;
      return placeholders.get(path) ?? null;
    },
    async refresh() {}, async removeClean() {}, async commit() {},
  } satisfies Parameters<typeof explorerSync>[3];
  try {
    await mkdir(root, { recursive: true });
    const sync = await explorerSync(directory, "test", volume, cloud);
    await sync.refresh();
    expect(dms.calls).toEqual(["list top"]);
    async function open(path: string) {
      const parent = placeholders.get(path);
      if (!parent) throw new Error("Missing folder.");
      await sync.populate(parent.identity, async entries => {
        for (const { name, metadata } of entries) await cloud.create(path, name, metadata);
      });
    }
    await open(join(root, "Client"));
    expect(dms.calls.length).toBe(2);
    for (let i = 0; i < 10; i++) await open(join(root, "Client", "Folder" + i));
    expect(dms.calls.length).toBe(12);
    const opened = new Set(dms.calls);
    dms.calls.length = 0;
    for (let i = 0; i < 10; i++) await sync.refresh(true);
    expect(dms.calls.length).toBe(0);
    for (let i = 0; i < 12; i++) {
      const before = dms.calls.length;
      await sync.refresh();
      expect(dms.calls.length - before).toBeLessThanOrEqual(3);
    }
    expect(new Set(dms.calls)).toEqual(opened);
    expect(filesInspected).toBe(0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
