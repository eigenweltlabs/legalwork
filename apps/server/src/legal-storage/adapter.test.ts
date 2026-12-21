import { afterAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BackOfficeRecordSchema } from "@legalwork/types/back-office";

import { findEntry } from "../file-storage/common.js";
import { legalStorageAdapter } from "./adapter.js";
import { fakeLegalStorage } from "./testing.js";

const temp = await mkdtemp(join(tmpdir(), "legalwork-legal-storage-adapter-"));
afterAll(() => rm(temp, { recursive: true, force: true }));
const matterId = "7b0c1f62-1111-4c3e-9a55-0f5cbbd1a001";
const matter = BackOfficeRecordSchema.parse({
  id: matterId, objectId: "matters", values: { name: "Acme v. Beta" }, revision: 1, schemaRevision: 1, ownerId: "user-me",
  createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z", archivedAt: null,
});

function setup() {
  const dms = fakeLegalStorage();
  const adapter = legalStorageAdapter(dms, { userId: "user-me", records: async () => ({ directoryId: "dir-1", records: new Map([[matterId, matter]]) }) });
  return { dms, adapter };
}

test("top folders of the same name: the caller's own keeps it, the others are told apart by id", async () => {
  const { dms, adapter } = setup();
  const mine = dms.addFolder({ parentId: null, name: "Clients" });
  const theirs = dms.addFolder({ parentId: null, name: "Clients", ownerUserId: "user-ben", permission: "editor", shared: true });
  const above = dms.addFolder({ parentId: null, name: "Archive", ownerUserId: "user-ben", permission: "limited" });
  const sharedId = dms.addFolder({ parentId: above, name: "Shared with me", ownerUserId: "user-ben", permission: "viewer", shared: true });

  const top = await adapter.list("");
  expect(top.entries.map((entry) => [entry.path, entry.id, entry.limited ?? false, entry.shared ?? false])).toEqual([
    ["Archive", above, true, false],
    ["Clients", mine, false, false],
    [`Clients (${theirs.slice(0, 8)})`, theirs, false, true],
  ]);
  expect(top.entries.map((entry) => entry.permission)).toEqual(["limited", "manager", "editor"]);
  expect((await adapter.list("Archive")).folder).toEqual({ limited: true, permission: "limited" });
  const shared = await adapter.list("Archive/Shared with me");
  expect(shared.folder).toEqual({ folderId: sharedId, permission: "viewer", shared: true });
  expect((await adapter.folderAt(`Clients (${theirs.slice(0, 8)})`)).id).toBe(theirs);
});

test("files: write a new revision on the version read, upload into folders it makes, conflicts and trash", async () => {
  const { dms, adapter } = setup();
  const clients = dms.addFolder({ parentId: null, name: "Clients" });
  const acme = dms.addFolder({ parentId: clients, name: "Acme" });
  dms.put(acme, "Letter.txt", "Dear Sir");

  const [letter] = (await adapter.list("Clients/Acme")).entries;
  expect(letter).toMatchObject({ path: "Clients/Acme/Letter.txt", kind: "file", size: 8, permission: "manager" });
  expect(letter?.id).toBe([...dms.files.values()][0]?.id);
  expect((await adapter.read("Clients/Acme/Letter.txt")).data.toString()).toBe("Dear Sir");

  await adapter.write("Clients/Acme/Letter.txt", Buffer.from("Dear Madam"), "text/plain", { version: letter?.version });
  expect(dms.content(acme, "Letter.txt")).toBe("Dear Madam");
  expect([...dms.files.values()][0]?.revisions).toHaveLength(2);
  // A save on a version someone has replaced since is refused; so is a new file of a name that is there.
  await expect(adapter.write("Clients/Acme/Letter.txt", Buffer.from("Stale"), "text/plain", { version: letter?.version })).rejects.toMatchObject({ status: 409 });
  await expect(adapter.write("Clients/Acme/Letter.txt", Buffer.from("New"), "text/plain", { createOnly: true })).rejects.toMatchObject({ status: 409 });

  const source = join(temp, "claim.txt");
  await writeFile(source, "Claim");
  await adapter.upload("Clients/Acme/Court/Claim.txt", source, "text/plain", { createOnly: true });
  expect((await adapter.list("Clients/Acme")).entries.map((entry) => entry.name)).toEqual(["Court", "Letter.txt"]);
  const target = join(temp, "copy.txt");
  const downloaded = await adapter.download("Clients/Acme/Court/Claim.txt", target);
  expect(await readFile(target, "utf8")).toBe("Claim");
  expect(downloaded.sha256).toBe(downloaded.version);
  // Files go into folders: none at the top.
  await expect(adapter.upload("Loose.txt", source, "text/plain", { createOnly: true })).rejects.toMatchObject({ status: 400 });

  await adapter.rename?.("Clients/Acme/Court/Claim.txt", "Clients/Acme/Claim.txt", "file");
  await adapter.rename?.("Clients/Acme/Court", "Clients/Court", "folder");
  expect((await adapter.list("Clients")).entries.map((entry) => entry.path)).toEqual(["Clients/Acme", "Clients/Court"]);
  expect(await findEntry(adapter, "Clients/Acme/Claim.txt", "file")).toMatchObject({ kind: "file" });

  await adapter.deleteFile?.("Clients/Acme/Claim.txt");
  await adapter.deleteFolder?.("Clients/Court", true);
  expect((await dms.trash()).map((item) => [item.kind, item.name])).toEqual([["folder", "Court"], ["file", "Claim.txt"]]);
  await expect(adapter.mkdir("Clients/Acme")).rejects.toMatchObject({ status: 409 });
});

test("a folder's client or matter shows as its link", async () => {
  const { dms, adapter } = setup();
  const top = dms.addFolder({ parentId: null, name: "Matters" });
  const acme = dms.addFolder({ parentId: top, name: "Acme" });
  await dms.patchFolder(acme, { record: { kind: "matter", id: matterId } });
  expect((await adapter.list("Matters")).entries[0]).toMatchObject({ link: { directoryId: "dir-1", objectId: "matters", recordId: matterId, name: "Acme v. Beta" }, details: { matter: "Acme v. Beta" } });
  expect((await adapter.list("Matters/Acme")).folder).toMatchObject({ link: { recordId: matterId }, records: { matter: { recordId: matterId, name: "Acme v. Beta" } } });
  // A folder inside it brings the matter to a project made there.
  dms.addFolder({ parentId: acme, name: "Claims" });
  expect((await adapter.list("Matters/Acme/Claims")).folder).toMatchObject({ records: { matter: { objectId: "matters", recordId: matterId, name: "Acme v. Beta" } } });
});

test("a deep path costs the top and the folder once it is known, and is found again after a rename", async () => {
  const { dms, adapter } = setup();
  const a = dms.addFolder({ parentId: null, name: "A" });
  const b = dms.addFolder({ parentId: a, name: "B" });
  const c = dms.addFolder({ parentId: b, name: "C" });
  expect((await adapter.folderAt("A/B/C")).id).toBe(c);
  dms.calls.length = 0;
  expect((await adapter.folderAt("A/B/C")).id).toBe(c);
  expect(dms.calls).toEqual(["list top", `list ${c}`]);
  await dms.patchFolder(b, { name: "Renamed" });
  await expect(adapter.folderAt("A/B/C")).rejects.toMatchObject({ status: 404 });
  expect((await adapter.folderAt("A/Renamed/C")).id).toBe(c);
});

test("writes never make top folders, check the version before making anything, and no new top folder takes a visible name", async () => {
  const { dms, adapter } = setup();
  dms.addFolder({ parentId: null, name: "Clients" });
  dms.addFolder({ parentId: null, name: "Matters", ownerUserId: "user-ben", permission: "editor" });
  const source = join(temp, "seven.txt");
  await writeFile(source, "Seven");
  const names = () => [...dms.folders.values()].map((folder) => folder.name).sort();

  // A path whose top leads nowhere is refused, not made anew.
  await expect(adapter.upload("Gone/Sub/a.txt", source, "text/plain", { createOnly: true })).rejects.toMatchObject({ status: 404 });
  // A save names the revision it replaces: where that file is not, refused before any folder is made.
  await expect(adapter.upload("Clients/New/a.txt", source, "text/plain", { version: "0".repeat(64) })).rejects.toMatchObject({ status: 409 });
  expect(names()).toEqual(["Clients", "Matters"]);
  // Below the top, a new file's folders are made on the way.
  await adapter.upload("Clients/New/a.txt", source, "text/plain", { createOnly: true });
  expect(names()).toEqual(["Clients", "Matters", "New"]);
  // A colleague's top folder keeps its path: no new top folder takes its name.
  await expect(adapter.mkdir("matters")).rejects.toMatchObject({ status: 409 });
  await expect(adapter.rename?.("Clients/New", "Matters", "folder")).rejects.toMatchObject({ status: 409 });
  expect((await adapter.list("")).entries.map((entry) => entry.path)).toEqual(["Clients", "Matters"]);
});

test("at the top, only a folder's managers move it there and only its owner renames it", async () => {
  const { dms, adapter } = setup();
  const theirs = dms.addFolder({ parentId: null, name: "Matters", ownerUserId: "user-ben", permission: "editor" });
  dms.addFolder({ parentId: theirs, name: "Acme", ownerUserId: "user-ben", permission: "editor" });
  await expect(adapter.rename?.("Matters", "Cases", "folder")).rejects.toMatchObject({ status: 403, code: "legal_storage_top_rename" });
  await expect(adapter.rename?.("Matters/Acme", "Acme", "folder")).rejects.toMatchObject({ status: 403, code: "legal_storage_top_move" });
});
