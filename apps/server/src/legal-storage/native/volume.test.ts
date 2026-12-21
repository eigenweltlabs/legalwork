import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { fakeLegalStorage } from "../testing.js";
import { legalStorageAdapter } from "../adapter.js";
import { nativeVolume, scratch, windowsName } from "./volume.js";

test("the complete Finder hierarchy matches global Files > LegalStorage at every level", async () => {
  const dms = fakeLegalStorage();
  const client = dms.addFolder({ name: "Mandate", parentId: null });
  const shared = dms.addFolder({ name: "Mandate", parentId: null, ownerUserId: "other", permission: "viewer" });
  const ancestor = dms.addFolder({ name: "Kanzlei", parentId: null, permission: "limited" });
  const matter = dms.addFolder({ name: "Müller & Söhne", parentId: ancestor, permission: "editor" });
  dms.addFolder({ name: "Privat", parentId: ancestor, permission: "none" });
  dms.addFolder({ name: "CON", parentId: client });
  dms.put(matter, "Vertrag.pdf", "example");
  dms.put(shared, "Anlage.docx", "example");
  const global = legalStorageAdapter(dms, { userId: "user-me", records: async () => null });
  const volume = nativeVolume(async () => dms, "user-me");
  async function compare(path: string, parent: string) {
    const page = await global.list(path);
    const entries = await volume.list(parent);
    expect(entries.map(e => e.name).sort()).toEqual(page.entries.map(e => e.name).sort());
    for (const entry of entries) {
      expect(entry.parent).toBe(parent);
      expect(page.entries.find(e => e.name === entry.name)?.id).toBe(entry.id.slice(2));
      expect(await volume.item(entry.id)).toEqual(entry);
      if (entry.folder) await compare(path ? path + "/" + entry.name : entry.name, entry.id);
    }
  }
  await compare("", "root");
  expect(dms.calls.some(call => call.startsWith("download"))).toBe(false);
  expect((await volume.list("d_" + shared))[0].writable).toBe(false);
  expect((await volume.item("d_" + ancestor)).writable).toBe(false);
});

test("downloads verify bytes and edits require a matching identity, parent, name and version", async () => {
  const dms = fakeLegalStorage();
  const volume = nativeVolume(async () => dms, "user-me");
  const folder = await volume.save("root", "Matter");
  await scratch(async path => {
    await writeFile(path, "initial");
    const file = await volume.save(folder.id, "note.txt", path);
    expect(await volume.download(file.id, file.sha, source => readFile(source, "utf8"))).toBe("initial");
    await writeFile(path, "edited");
    const saved = await volume.save(folder.id, file.name, path, file);
    expect(saved.sha).not.toBe(file.sha);
    dms.put(folder.id.slice(2), file.name, "newer");
    await expect(volume.save(folder.id, file.name, path, saved)).rejects.toMatchObject({ status: 409 });
    await expect(volume.trash(file.id, saved.sha)).rejects.toMatchObject({ status: 409 });
    expect(dms.content(folder.id.slice(2), file.name)).toBe("newer");
    const current = await volume.item(file.id);
    dms.download = async () => ({ size: current.size, sha256: "wrong" });
    await expect(volume.download(file.id, current.sha, async () => "unsafe")).rejects.toMatchObject({ status: 409 });
    await volume.trash(file.id, current.sha);
    expect(dms.content(folder.id.slice(2), file.name)).toBeNull();
    expect(dms.calls).toContain("delete " + file.id.slice(2));
  });
});

test("reject path traversal, deletes of folders, viewer writes and account changes", async () => {
  const dms = fakeLegalStorage();
  const folder = dms.addFolder({ parentId: null, name: "Read-only", permission: "viewer" });
  let active = true;
  const volume = nativeVolume(async () => { if (!active) throw new Error("signed out"); return dms; }, "user-me");
  await expect(volume.save("d_" + folder, "subfolder")).rejects.toMatchObject({ status: 403 });
  await expect(volume.trash("d_" + folder, "")).rejects.toMatchObject({ status: 403 });
  for (const name of ["..", "a/b", "a\\b", ".", "\0"]) await expect(volume.save("root", name)).rejects.toThrow();
  for (const name of ["con.txt", "a:b", "a.", "a "]) expect(windowsName.safeParse(name).success).toBe(false);
  active = false;
  await expect(volume.list("root")).rejects.toThrow("signed out");
});
