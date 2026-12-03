import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ServerConfig } from "../types.js";
import * as client from "./client.js";
import { mirrorPending, mirrorRoot, resolveMirror, setMirrorDemand, stopMirrors, syncMirrors } from "./mirrors.js";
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

test("a folder inside a mirrored folder is that mirror's subfolder; a viewer's mirror is read-only and keeps going on refusals", async () => {
  const acme = dms.addFolder({ parentId: null, name: "Acme" });
  const court = dms.addFolder({ parentId: acme, name: "Court" });
  const shared = dms.addFolder({ parentId: null, name: "Shared", ownerUserId: "user-ben", permission: "viewer" });
  dms.put(court, "Claim.txt", "Claim");
  dms.put(shared, "Memo.txt", "Memo");

  await mirrored([court, acme, shared]);
  expect((await readdir(mirrorRoot(config))).sort()).toEqual([acme, shared].sort());
  expect(await localPath(court)).toBe(join(mirrorRoot(config), acme, "Court"));
  expect(await readFile(join(await localPath(court), "Claim.txt"), "utf8")).toBe("Claim");

  expect(await resolveMirror(config, shared)).toMatchObject({ state: "ready", readOnly: true });
  await write(join(await localPath(shared), "Memo.txt"), "Changed here");
  await write(join(await localPath(shared), "Mine.txt"), "Mine");
  await syncMirrors(config, [shared]);
  // Refused at the firm (403): the files wait here; the round goes on.
  expect(dms.content(shared, "Memo.txt")).toBe("Memo");
  expect(mirrorPending(config, shared)).toBe(2);
});

test("linking a folder above a mirror: the mirror pushes what it holds, then goes", async () => {
  const acme = dms.addFolder({ parentId: null, name: "Acme" });
  const court = dms.addFolder({ parentId: acme, name: "Court" });
  dms.put(court, "Claim.txt", "Claim");

  await mirrored([court]);
  const before = await localPath(court);
  expect(before).toBe(join(mirrorRoot(config), court));
  await write(join(before, "Reply.txt"), "Reply");

  await mirrored([court, acme]);
  await syncMirrors(config);
  expect(dms.content(court, "Reply.txt")).toBe("Reply");
  expect(await exists(before)).toBe(false);
  const after = await localPath(court);
  expect(after).toBe(join(mirrorRoot(config), acme, "Court"));
  expect((await readdir(after)).sort()).toEqual(["Claim.txt", "Reply.txt"]);

  // No project connects it any more: it goes too, once nothing waits.
  await mirrored([]);
  expect(await readdir(mirrorRoot(config))).toEqual([]);
});

test("a mirror with something not at the firm yet stays", async () => {
  const acme = dms.addFolder({ parentId: null, name: "Acme" });
  await mirrored([acme]);
  // Too new to send: still being written.
  await writeFile(join(await localPath(acme), "Draft.txt"), "Draft");
  await mirrored([]);
  expect(await readdir(join(mirrorRoot(config), acme))).toEqual(["Draft.txt"]);
});
