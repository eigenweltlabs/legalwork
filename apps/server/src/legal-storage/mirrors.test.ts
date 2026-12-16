import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ServerConfig } from "../types.js";
import * as client from "./client.js";
import { allowMirrorDeletions, mirrorPending, mirrorRoot, resolveMirror, setMirrorDemand, stopMirrors, syncMirrors } from "./mirrors.js";
import { fakeLegalStorage, type FakeLegalStorage } from "./testing.js";

let root = "";
let config: ServerConfig;
let dms: FakeLegalStorage;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-mirrors-")));
  config = {
    host: "127.0.0.1", port: 0, configPath: join(root, "server.json"), token: "t", hostToken: "h", approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"],
    workspaces: [], authorizedRoots: [], readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
  dms = fakeLegalStorage();
  spyOn(client, "legalStorage").mockImplementation(async () => dms);
});

afterEach(async () => {
  stopMirrors(config);
  await rm(root, { recursive: true, force: true });
});

/** A file written a while ago: settled, so sync takes it. */
async function write(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  const past = new Date(Date.now() - 60_000);
  await utimes(path, past, past);
}
const exists = (path: string) => stat(path).then(() => true, () => false);
const localPath = async (folderId: string) => {
  const resolved = await resolveMirror(config, folderId);
  if (!("localPath" in resolved)) throw new Error(`No mirror: ${resolved.state}`);
  return resolved.localPath;
};
const mirrored = async (ids: string[]) => {
  setMirrorDemand(config, ids);
  await syncMirrors(config);
};

test("a mirror downloads the folder, uploads what changes here, and settles changes on both sides", async () => {
  const acme = dms.addFolder({ parentId: null, name: "Acme" });
  const court = dms.addFolder({ parentId: acme, name: "Court" });
  dms.addFolder({ parentId: acme, name: "Empty" });
  dms.put(acme, "Letter.txt", "Dear Sir");
  dms.put(court, "Claim.txt", "Claim");

  expect(await resolveMirror(config, acme)).toMatchObject({ state: "syncing", localPath: join(mirrorRoot(config), acme), readOnly: false });
  await mirrored([acme]);
  const here = await localPath(acme);
  expect(await resolveMirror(config, acme)).toMatchObject({ state: "ready", localPath: here });
  expect(await readFile(join(here, "Letter.txt"), "utf8")).toBe("Dear Sir");
  expect(await readFile(join(here, "Court", "Claim.txt"), "utf8")).toBe("Claim");
  expect(await exists(join(here, "Empty"))).toBe(true);
  expect(mirrorPending(config, acme)).toBe(0);

  // Here: an edit, and a new file in a new folder. The firm gets a revision and the folder.
  await write(join(here, "Letter.txt"), "Dear Madam");
  await write(join(here, "Evidence", "Photo.txt"), "Photo");
  await syncMirrors(config, [acme]);
  expect(dms.content(acme, "Letter.txt")).toBe("Dear Madam");
  const evidence = [...dms.folders.values()].find((folder) => folder.name === "Evidence");
  expect(evidence?.parentId).toBe(acme);
  expect(evidence && dms.content(evidence.id, "Photo.txt")).toBe("Photo");

  // Both changed: the firm's keeps the name, ours is kept beside it and goes up too.
  dms.put(acme, "Letter.txt", "Firm's text");
  await write(join(here, "Letter.txt"), "Our text");
  await syncMirrors(config, [acme]);
  expect(await readFile(join(here, "Letter.txt"), "utf8")).toBe("Firm's text");
  const copy = (await readdir(here)).find((name) => name.startsWith("Letter (") && name.endsWith(".txt"));
  expect(copy && await readFile(join(here, copy), "utf8")).toBe("Our text");
  expect(copy && dms.content(acme, copy)).toBe("Our text");

  // Deleted here: to the firm's trash. Deleted at the firm: gone here.
  await rm(join(here, "Evidence", "Photo.txt"));
  const claim = [...dms.files.values()].find((file) => file.name === "Claim.txt");
  await dms.deleteFile(claim?.id ?? "", undefined);
  await syncMirrors(config, [acme]);
  expect((await dms.trash()).map((item) => item.name).sort()).toEqual(["Claim.txt", "Photo.txt"]);
  expect(await exists(join(here, "Court", "Claim.txt"))).toBe(false);
});

const mirrors = async () => (await readdir(mirrorRoot(config))).filter((name) => !name.startsWith(".")).sort();
const retired = async () => readdir(join(mirrorRoot(config), ".retired")).catch(() => []);

test("a folder inside a mirrored folder is that mirror's subfolder, unless its path there does not sync", async () => {
  const acme = dms.addFolder({ parentId: null, name: "Acme" });
  const court = dms.addFolder({ parentId: acme, name: "Court" });
  const archive = dms.addFolder({ parentId: acme, name: ".Archive" });
  dms.put(court, "Claim.txt", "Claim");
  dms.put(archive, "Old.txt", "Old");

  await mirrored([court, acme, archive]);
  expect(await mirrors()).toEqual([acme, archive].sort());
  expect(await localPath(court)).toBe(join(mirrorRoot(config), acme, "Court"));
  expect(await readFile(join(await localPath(court), "Claim.txt"), "utf8")).toBe("Claim");
  // A hidden folder never syncs inside its parent's mirror: it is a mirror of its own.
  expect(await localPath(archive)).toBe(join(mirrorRoot(config), archive));
  expect(await readFile(join(await localPath(archive), "Old.txt"), "utf8")).toBe("Old");
  expect(await exists(join(mirrorRoot(config), acme, ".Archive"))).toBe(false);
});

test("a viewer's mirror is read-only: nothing goes up, an edit is kept beside the firm's version, a deletion comes back", async () => {
  const shared = dms.addFolder({ parentId: null, name: "Shared", ownerUserId: "user-ben", permission: "viewer" });
  dms.put(shared, "Memo.txt", "Memo");
  dms.put(shared, "Note.txt", "Note");
  await mirrored([shared]);
  const here = await localPath(shared);
  expect(await resolveMirror(config, shared)).toMatchObject({ state: "ready", readOnly: true });

  await write(join(here, "Memo.txt"), "Changed here");
  await rm(join(here, "Note.txt"));
  await write(join(here, "Mine.txt"), "Mine");
  dms.calls.length = 0;
  await syncMirrors(config, [shared]);
  expect(dms.calls.filter((call) => call.startsWith("upload") || call.startsWith("delete"))).toEqual([]);
  expect(await readFile(join(here, "Memo.txt"), "utf8")).toBe("Memo");
  const copy = (await readdir(here)).find((name) => name.startsWith("Memo ("));
  expect(copy && await readFile(join(here, copy), "utf8")).toBe("Changed here");
  expect(await readFile(join(here, "Note.txt"), "utf8")).toBe("Note");
  // What is only here waits here.
  expect(mirrorPending(config, shared)).toBe(1);
  await syncMirrors(config, [shared]);
  expect(dms.calls.filter((call) => call.startsWith("upload"))).toEqual([]);
});

test("linking a folder above a mirror: the mirror pushes what it holds, then moves aside, hidden files and all", async () => {
  const acme = dms.addFolder({ parentId: null, name: "Acme" });
  const court = dms.addFolder({ parentId: acme, name: "Court" });
  dms.put(court, "Claim.txt", "Claim");

  await mirrored([court]);
  const before = await localPath(court);
  expect(before).toBe(join(mirrorRoot(config), court));
  await write(join(before, "Reply.txt"), "Reply");
  await write(join(before, ".Private", "Notes.txt"), "Never synced");
  await write(join(before, "~$Reply.docx"), "Office lock");

  await mirrored([court, acme]);
  await syncMirrors(config);
  expect(dms.content(court, "Reply.txt")).toBe("Reply");
  expect(await exists(before)).toBe(false);
  const [aside] = await retired();
  expect(aside?.endsWith(`-${court}`)).toBe(true);
  expect(await readFile(join(mirrorRoot(config), ".retired", aside ?? "", ".Private", "Notes.txt"), "utf8")).toBe("Never synced");
  const after = await localPath(court);
  expect(after).toBe(join(mirrorRoot(config), acme, "Court"));
  expect((await readdir(after)).sort()).toEqual(["Claim.txt", "Reply.txt"]);

  // No project connects it any more: it goes too, once nothing waits.
  await mirrored([]);
  expect(await mirrors()).toEqual([]);
  expect(await retired()).toHaveLength(2);
});

test("a mirror with something not at the firm yet stays", async () => {
  const acme = dms.addFolder({ parentId: null, name: "Acme" });
  await mirrored([acme]);
  // Too new to send: still being written.
  await writeFile(join(await localPath(acme), "Draft.txt"), "Draft");
  await mirrored([]);
  expect(await readdir(join(mirrorRoot(config), acme))).toEqual(["Draft.txt"]);
});

test("a mirror folder gone here comes down again; one here without a record is moved aside, not sent up", async () => {
  const acme = dms.addFolder({ parentId: null, name: "Acme" });
  dms.put(acme, "Letter.txt", "Dear Sir");
  await mirrored([acme]);
  const here = await localPath(acme);

  await rm(here, { recursive: true });
  await syncMirrors(config, [acme]);
  expect(await readFile(join(here, "Letter.txt"), "utf8")).toBe("Dear Sir");
  expect(await dms.trash()).toEqual([]);

  // As after a lost runtime.sqlite: stale files here, nothing agreed.
  stopMirrors(config);
  await rm(join(root, "runtime.sqlite"), { force: true });
  await write(join(here, "Letter.txt"), "Stale");
  await write(join(here, "Deleted at the firm.txt"), "Old");
  // A fresh store for the same profile (the old one is open in this process).
  config = { ...config, configPath: join(root, "again", "server.json") };
  await mkdir(join(root, "again"), { recursive: true });
  await mkdir(mirrorRoot(config), { recursive: true });
  await rename(here, join(mirrorRoot(config), acme));
  await mirrored([acme]);
  const again = await localPath(acme);
  expect(await readdir(again)).toEqual(["Letter.txt"]);
  expect(await readFile(join(again, "Letter.txt"), "utf8")).toBe("Dear Sir");
  expect(dms.content(acme, "Deleted at the firm.txt")).toBeNull();
  const [aside] = await retired();
  expect(await readFile(join(mirrorRoot(config), ".retired", aside ?? "", "Letter.txt"), "utf8")).toBe("Stale");

  // Files put into a new, empty folder's mirror (Copy into Legal storage) go up.
  const copied = dms.addFolder({ parentId: null, name: "Copied" });
  await write(join(mirrorRoot(config), copied, "Brief.txt"), "Brief");
  await mirrored([acme, copied]);
  expect(dms.content(copied, "Brief.txt")).toBe("Brief");
});

test("folders: new ones go across, deleted ones go to the trash once empty there, and many deletions wait for a yes", async () => {
  const acme = dms.addFolder({ parentId: null, name: "Acme" });
  const old = dms.addFolder({ parentId: acme, name: "Old" });
  const bulk = dms.addFolder({ parentId: acme, name: "Bulk" });
  const gone = dms.addFolder({ parentId: acme, name: "Gone at the firm" });
  for (let index = 0; index < 12; index++) dms.put(bulk, `File ${index}.txt`, `File ${index}`);
  await mirrored([acme]);
  const here = await localPath(acme);
  expect(await exists(join(here, "Old"))).toBe(true);

  await rm(join(here, "Old"), { recursive: true });
  await mkdir(join(here, "New"));
  await dms.deleteFolder(gone);
  await syncMirrors(config, [acme]);
  expect(dms.folders.get(old)?.deleted).toBe(true);
  expect([...dms.folders.values()].some((folder) => folder.name === "New" && folder.parentId === acme && !folder.deleted)).toBe(true);
  expect(await exists(join(here, "Gone at the firm"))).toBe(false);
  await syncMirrors(config, [acme]);
  // Deleted here, it is not made again.
  expect(await exists(join(here, "Old"))).toBe(false);

  // A folder of 12 files deleted here: held back, then sent once confirmed.
  await rm(join(here, "Bulk"), { recursive: true });
  await syncMirrors(config, [acme]);
  expect(dms.content(bulk, "File 0.txt")).toBe("File 0");
  expect(dms.folders.get(bulk)?.deleted).toBe(false);
  expect(mirrorPending(config, acme)).toBe(12);
  await allowMirrorDeletions(config, acme);
  expect(dms.content(bulk, "File 0.txt")).toBeNull();
  expect(dms.folders.get(bulk)?.deleted).toBe(true);
  expect(mirrorPending(config, acme)).toBe(0);
});

test("a folder too large to mirror says so; stopped mirrors start again", async () => {
  const acme = dms.addFolder({ parentId: null, name: "Acme" });
  const tree = spyOn(dms, "tree").mockResolvedValue({ folders: [], files: Array.from({ length: 50_001 }, (_, index) => ({ id: `f${index}`, path: `${index}.txt`, revision: 1, sha256: "0".repeat(64), size: 1, updatedAt: "" })) });
  await mirrored([acme]);
  expect(await resolveMirror(config, acme)).toMatchObject({ state: "syncing", error: expect.stringContaining("50,000") });
  tree.mockRestore();

  dms.put(acme, "Letter.txt", "Dear Sir");
  stopMirrors(config);
  await mirrored([acme]);
  expect(await readFile(join(await localPath(acme), "Letter.txt"), "utf8")).toBe("Dear Sir");
});

test("a folder shared with this user later is mirrored once it can be opened, without the demand changing", async () => {
  const brief = dms.addFolder({ parentId: null, name: "Brief", ownerUserId: "user-other", permission: "none" });
  dms.put(brief, "Klage.txt", "Klage");
  await mirrored([brief]);
  expect(await resolveMirror(config, brief)).toEqual({ state: "no-access" });
  const folder = dms.folders.get(brief);
  if (!folder) throw new Error("No folder");
  folder.permission = "editor";
  // The project's folder list asks for its state before the next sync round.
  expect(await resolveMirror(config, brief)).toMatchObject({ state: "syncing" });
  await mirrored([brief]);
  expect(await readFile(join(await localPath(brief), "Klage.txt"), "utf8")).toBe("Klage");
});
