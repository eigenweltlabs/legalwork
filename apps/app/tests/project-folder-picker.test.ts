import { expect, test } from "bun:test";
import { folderMatch, folderNameError } from "../src/react-app/domains/files/folder-plan";
import { createLegalworkServerClient } from "../src/app/lib/legalwork-server";
import { t } from "../src/i18n";
import { computerFolder, folderDrive, onlyHere, validFolderName } from "../src/react-app/domains/workspace/project-folder-picker";
import { folderPlace, heldDeletions, syncError } from "../src/react-app/domains/workspace/project-folder-connections";

test("a folder on this computer is named by its last part and placed in its parent", () => {
  expect(computerFolder("/Users/ben/Documents/Acme")).toEqual({ input: { kind: "local", path: "/Users/ben/Documents/Acme" }, kind: "local", name: "Acme", location: "/Users/ben/Documents" });
  expect(computerFolder("C:\\Matters\\Acme")).toMatchObject({ name: "Acme", location: "C:\\Matters" });
  expect(computerFolder("/")).toMatchObject({ name: "/", location: "/" });
});

test("a new folder takes only names every file system takes", () => {
  expect(folderNameError("Two  spaces")).toBe(t("filing.invalid_spaces"));
  expect(folderNameError("Claim.")).toBe(t("filing.invalid_period"));
  expect(folderNameError("A:B")).toBe(t("filing.invalid_characters"));
  expect(["Claim 2026", "Müller .-. Schmidt"].map(validFolderName)).toEqual([true, true]);
  expect(["", "..", "Claim.", "A:B", "Müller ./. Schmidt"].map(validFolderName)).toEqual([false, false, false, false, false]);
});

test("where a connected folder is reads from its place by kind and the folders it is in", () => {
  const folder = { id: crypto.randomUUID(), name: "Acme", shared: true, state: "ready" as const };
  expect(folderPlace({ ...folder, kind: "legal-storage", location: ["Clients", "Acme"] })).toBe("LegalStorage › Clients");
  expect(folderPlace({ ...folder, kind: "local", location: ["Documents", "Acme"] })).toBe("On this computer › Documents");
  expect(folderPlace({ ...folder, kind: "cloud", location: ["Acme"] })).toBe("Connected storage");
});

test("a folder's sync problem and the deletions it holds back read only when the server says so", () => {
  const folder = { id: crypto.randomUUID(), kind: "legal-storage" as const, name: "Acme", shared: true, state: "syncing" as const, location: ["Acme"] };
  expect([syncError(folder), heldDeletions(folder)]).toEqual([undefined, 0]);
  expect([syncError({ ...folder, error: "Upload failed" }), heldDeletions({ ...folder, heldDeletions: 3 })]).toEqual(["Upload failed", 3]);
});

test("only a folder only on this computer is copied into LegalStorage: not one in a sync app's folder or on a network drive", () => {
  const drives = [{ id: "disk:nc", name: "Nextcloud", kind: "disk" as const, writable: true, localPath: "/Users/ben/Nextcloud" }];
  expect(onlyHere(drives, { kind: "local", path: "/Users/ben/Documents/Acme" })).toBe(true);
  expect(onlyHere(drives, { kind: "local", path: "/Users/ben/Nextcloud/Acme" })).toBe(false);
  expect(onlyHere(drives, { kind: "local", path: "/Users/ben/Nextcloud-old/Acme" })).toBe(true);
  expect(onlyHere(drives, { kind: "cloud" })).toBe(false);
  expect(onlyHere(drives, { kind: "legal-storage" })).toBe(false);
});

test("a folder on a drive reads from that drive, a colleague's where this computer has it or by its service", () => {
  const nextcloud = { id: "disk:nc", name: "Nextcloud", kind: "disk" as const, writable: true, localPath: "/Users/ben/Nextcloud", service: "Nextcloud" };
  const folder = { id: crypto.randomUUID(), name: "Acme", shared: true, state: "ready" as const, location: ["Nextcloud", "Mandate", "Acme"] };
  const own = { ...folder, kind: "local" as const, path: "/Users/ben/Nextcloud/Mandate/Acme" };
  expect(folderDrive([nextcloud], own)).toBe(nextcloud);
  expect(folderPlace(own, nextcloud)).toBe("Nextcloud › Mandate");
  const remote = { id: crypto.randomUUID(), connectionId: "legalwork:shared-folder", connectionName: "Nextcloud", connectionFingerprint: "a".repeat(64), folder: { path: "Mandate/Acme", name: "Acme" } };
  expect(folderDrive([nextcloud], { ...folder, kind: "cloud", remote, localPath: "/Users/ben/Nextcloud/Mandate/Acme" })).toBe(nextcloud);
  expect(folderDrive([nextcloud], { ...folder, kind: "cloud", remote })).toBe(nextcloud);
  expect(folderDrive([nextcloud], { ...folder, kind: "cloud", remote: { ...remote, connectionId: "sharepoint", connectionName: "SharePoint" } })).toBeUndefined();
});

test("a folder in a tresor synced to a folder of its choice reads from Tresorit, by its path there", () => {
  const tresorit = { id: "disk:tr", name: "Tresorit", kind: "disk" as const, writable: true, localPath: "/Users/ben/Library/CloudStorage/Tresorit-Ben", service: "Tresorit" };
  const synced = { id: crypto.randomUUID(), name: "Acme", shared: true, state: "ready" as const, kind: "local" as const, path: "/Users/ben/Akten/Mandate/Acme", location: ["Mandate", "Acme"], service: "Tresorit" };
  expect(folderDrive([tresorit], synced)).toBe(tresorit);
  expect(folderPlace(synced, tresorit)).toBe("Tresorit › Mandate");
  expect(folderPlace(synced)).toBe("Tresorit › Mandate");
  expect(onlyHere([tresorit], synced)).toBe(false);
});

test("folder lookup checks later pages for existing folders and file collisions", async () => {
  const client = createLegalworkServerClient({ baseUrl: "http://fixture.invalid" });
  client.storageChildren = async (_workspace, _storage, path, cursor) => cursor ? { entries: [
    { name: "Echo", kind: "folder", id: "original", path: path + "/Echo", size: null, modifiedAt: null },
    { name: "Taken", kind: "file", path: path + "/Taken", size: 12, modifiedAt: null },
  ] } : { entries: [], nextCursor: "second" };
  expect(await folderMatch(client, "ws", "firm", "Cases", "echo")).toMatchObject({ id: "original", path: "Cases/Echo" });
  expect(await folderMatch(client, "ws", "firm", "Cases", "Taken")).toMatchObject({ kind: "file" });
  expect(await folderMatch(client, "ws", "firm", "Cases", "New")).toBeNull();
});
