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
  const sync = await explorerSync(directory, "test", volume, {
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
    expect((await readFile(file)).length).toBe(0);
    expect(dms.calls.some(call => call.startsWith("download"))).toBe(false);
    // Word saves a replacement under the old path.
    placeholders.delete(file);
    await writeFile(file, "saved");
    await sync();
    expect(dms.content(top, "Note.txt")).toBe("initial");
    await sync();
    expect(dms.content(top, "Note.txt")).toBe("saved");
    const local = placeholders.get(file);
    if (!local) throw new Error("Missing placeholder.");
    local.synced = false;
    await writeFile(file, "keep my edits");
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
