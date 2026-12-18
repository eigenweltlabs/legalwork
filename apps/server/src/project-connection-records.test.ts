import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectFolder, ProjectRemoteFolder } from "@legalwork/types/workspace";

import { defaultBackOfficeModel, projectItemRecordId, withBackOfficeSharing, type BackOfficeSharing } from "./back-office/schema.js";
import { backOfficeStore } from "./back-office/store.js";
import { cancelScheduledBackOfficeSync } from "./back-office/sync.js";
import { noteConnectionChanges, unsentConnectionChanges } from "./project-connection-records.js";
import * as connections from "./project-connections.js";
import { addConnection, makeMain, removeConnection, setConnectionShared } from "./project-connections.js";
import { syncProjectItemRecords } from "./project-item-records.js";
import * as store from "./project-store.js";
import { ensureProjectId, readProjectDetails, updateProjectFolders } from "./project-store.js";
import { settleSyncWork } from "./sync-work.js";
import { PROJECT_SYNC_SCHEMA, projectSyncStore } from "./project-sync-store.js";
import { projectSyncStatus } from "./project-sync.js";
import { fakeFirm, FIRM_ORG, type Computer } from "./task-records.test-support.js";
import type { WorkspaceInfo } from "./types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

const ANNA = "user_anna", BEN = "user_ben";
const WS = "akte";
type Desk = Computer & { path: string; workspace: WorkspaceInfo };

const cloud = (name: string): ProjectRemoteFolder => ({ id: randomUUID(), connectionId: "team:sharepoint", connectionName: "SharePoint", connectionFingerprint: "a".repeat(64), folder: { path: `Akten/${name}`, name } });
const legal = (name: string, shared = true): ProjectFolder => ({ id: randomUUID(), kind: "legal-storage", name, folderId: randomUUID(), shared });

/**
 * A firm with Anna's project `Akte` and computers that have it as a layout 2
 * project, its own folder first. `sync` is a record round and a pass, twice.
 */
async function connectionsFirm(sharing?: BackOfficeSharing) {
  const made = await fakeFirm();
  cleanups.push(made.close);
  const project = randomUUID();
  made.firm.write(project, "projects", { name: "Akte" }, { ownerId: ANNA, ...(sharing ? withBackOfficeSharing({ access: "org", members: [] }, sharing) : {}) });
  const linked = (db: Database, role: "owner" | "member") => {
    for (const statement of PROJECT_SYNC_SCHEMA) db.exec(statement);
    db.run("INSERT INTO project_links (workspace_id, project_id, org_id, origin, role, settings_json, confirmed, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 'active', 0, 0)",
      [WS, project, FIRM_ORG, role === "owner" ? "local" : "remote", role, JSON.stringify({ access: "org", memberIds: [], scope: { documents: false, notes: true, tasks: true, recordings: false, metadata: true, reviews: true } })]);
  };
  const computer = async (userId: string, options: { linked?: boolean; folders?: ProjectFolder[]; before?: (db: Database) => void } = {}): Promise<Desk> => {
    const desk = await made.computer(userId, userId, { before: (db) => {
      if (options.linked !== false) linked(db, userId === ANNA ? "owner" : "member");
      options.before?.(db);
    } });
    const path = join(desk.root, "Akte"), own = join(path, "files");
    await mkdir(own, { recursive: true });
    await ensureProjectId(path, project);
    await updateProjectFolders(path, () => [{ id: randomUUID(), kind: "local", name: "Akte", path: own, shared: false }, ...options.folders ?? []]);
    const workspace: WorkspaceInfo = { id: WS, name: "Akte", path, preset: "starter", workspaceType: "local" };
    desk.config.workspaces.push(workspace);
    return { ...desk, path, workspace };
  };
  const pass = async (desk: Desk) => {
    await syncProjectItemRecords(desk.config, { complete: true });
    cancelScheduledBackOfficeSync(desk.config);
  };
  const sync = async (...desks: Desk[]) => {
    for (const desk of desks) {
      for (let round = 0; round < 2; round++) {
        await made.sync(desk);
        await pass(desk);
      }
    }
  };
  const record = (folder: { id: string }) => made.firm.records.get(projectItemRecordId(project, "folder", folder.id));
  return { ...made, project, computer, pass, sync, record };
}

const foldersOf = async (desk: Desk) => (await readProjectDetails(desk.path)).folders ?? [];
const names = async (desk: Desk) => (await foldersOf(desk)).map((folder) => folder.name);
const workspaceOf = (desk: Desk) => desk.config.workspaces.find((entry) => entry.id === WS) ?? desk.workspace;
const outbox = async (desk: Desk) => (await backOfficeStore(desk.config)).pending(FIRM_ORG, 0);

describe("folder connections as records", () => {
  test("personal storage stays with its owner and cannot be shared manually", async () => {
    const { computer, sync, record } = await connectionsFirm();
    const anna = await computer(ANNA), ben = await computer(BEN);
    const personal = { ...cloud("Private"), connectionId: "sharepoint" };
    await addConnection(anna.config, workspaceOf(anna), { kind: "cloud", connectionId: personal.connectionId, path: personal.folder.path }, async () => personal);
    await expect(setConnectionShared(anna.config, workspaceOf(anna), personal.id, true)).rejects.toThrow("team connection");
    await sync(anna, ben);
    expect(record(personal)?.values.shared).toBe(false);
    expect(await names(ben)).toEqual(["Akte"]);
  });

  test("a connection changed here goes into its record; shared, it reaches a colleague; not shared, only the owner's other computer", async () => {
    const { firm, project, computer, sync, record } = await connectionsFirm();
    const anna = await computer(ANNA), annas = await computer(ANNA), ben = await computer(BEN);
    const acme = cloud("Acme");
    const papers = join(anna.root, "Unterlagen");
    await mkdir(papers);
    await addConnection(anna.config, workspaceOf(anna), { kind: "cloud", connectionId: "team:sharepoint", path: "Akten/Acme" }, async () => acme);
    await addConnection(anna.config, workspaceOf(anna), { kind: "local", path: papers });
    await sync(anna, ben, annas);
    expect(record(acme)?.values).toMatchObject({ name: "Acme", project, kind: "Cloud storage", position: 1, shared: true, connectionId: acme.id });
    expect(JSON.parse(String(record(acme)?.values.remote))).toEqual(acme);
    // A folder only on Anna's computer is no record, and her own folder stays hers.
    expect([...firm.records.values()].filter((entry) => entry.objectId === "folderConnections")).toHaveLength(1);
    expect(await names(ben)).toEqual(["Akte", "Acme"]);
    expect((await foldersOf(ben))[1]).toEqual({ id: acme.id, kind: "cloud", name: "Acme", remote: acme, shared: true });

    // Not shared, it is Anna's alone: it leaves Ben's project and stays on her other computer.
    await setConnectionShared(anna.config, workspaceOf(anna), acme.id, false);
    await sync(anna, ben, annas);
    expect(record(acme)?.values.shared).toBe(false);
    expect(record(acme)?.sharing?.follows).toBe(false);
    expect(await names(ben)).toEqual(["Akte"]);
    expect((await foldersOf(annas)).find((folder) => folder.id === acme.id)).toMatchObject({ name: "Acme", shared: false });
    expect(await outbox(anna)).toEqual([]);
  });

  test("each connection goes into its record on its own: one added on another computer arrives while this one changes its own list", async () => {
    const { computer, sync, record } = await connectionsFirm();
    const anna = await computer(ANNA), annas = await computer(ANNA);
    await sync(anna, annas);
    const here = cloud("Hier"), there = cloud("Dort");
    await addConnection(annas.config, workspaceOf(annas), { kind: "cloud", connectionId: "team:sharepoint", path: there.folder.path }, async () => there);
    await addConnection(anna.config, workspaceOf(anna), { kind: "cloud", connectionId: "team:sharepoint", path: here.folder.path }, async () => here);
    await sync(annas, anna, annas);
    expect([record(here)?.values.name, record(there)?.values.name]).toEqual(["Hier", "Dort"]);
    expect(await names(anna)).toEqual(["Akte", "Hier", "Dort"]);
    expect(await names(annas)).toEqual(["Akte", "Dort", "Hier"]);
  });

  test("the records' order where it moved, each folder's place here kept, this computer's own folders kept, an archived one taken off", async () => {
    const { computer, sync } = await connectionsFirm();
    const first = cloud("Erste"), second = cloud("Zweite");
    const anna = await computer(ANNA);
    for (const remote of [first, second]) await addConnection(anna.config, workspaceOf(anna), { kind: "cloud", connectionId: "team:sharepoint", path: remote.folder.path }, async () => remote);
    const ben = await computer(BEN);
    await sync(anna, ben);
    expect(await names(ben)).toEqual(["Akte", "Erste", "Zweite"]);
    // Where Ben has the first folder stays his.
    await updateProjectFolders(ben.path, (folders) => folders.map((folder) => folder.id === first.id ? { ...folder, path: join(ben.root, "Erste") } : folder));

    await makeMain(anna.config, workspaceOf(anna), second.id);
    await sync(anna, ben);
    expect(await names(anna)).toEqual(["Zweite", "Akte", "Erste"]);
    // Ben's own folder keeps its place; the connections with records take theirs by position.
    expect(await names(ben)).toEqual(["Akte", "Zweite", "Erste"]);
    expect((await foldersOf(ben)).find((folder) => folder.id === first.id)?.path).toBe(join(ben.root, "Erste"));

    await removeConnection(anna.config, workspaceOf(anna), first.id);
    await sync(anna, ben);
    expect(await names(ben)).toEqual(["Akte", "Zweite"]);
  });

  test("a Legal storage folder the firm says this member cannot open is kept here, not shared, and nothing goes again", async () => {
    const { firm, computer, sync, record, project } = await connectionsFirm();
    const closed = legal("Geheim");
    firm.closedFolders.add(closed.folderId ?? "");
    const anna = await computer(ANNA, { folders: [closed] });
    await noteConnectionChanges(anna.config, project, [closed.id]);
    await sync(anna, anna);
    expect(record(closed)).toBeUndefined();
    expect((await foldersOf(anna)).find((folder) => folder.id === closed.id)).toMatchObject({ name: "Geheim", shared: false });
    expect(await outbox(anna)).toEqual([]);

    // A change of one the firm has, refused so: it stays here as Anna's own.
    const open = legal("Offen");
    await updateProjectFolders(anna.path, (folders) => [...folders, open]);
    await noteConnectionChanges(anna.config, project, [open.id]);
    await sync(anna);
    expect(record(open)?.values.shared).toBe(true);
    firm.closedFolders.add(open.folderId ?? "");
    await makeMain(anna.config, workspaceOf(anna), open.id);
    await sync(anna, anna);
    expect((await readProjectDetails(anna.path)).removedSharedFolders).toEqual([open.id]);
    expect((await foldersOf(anna))[0]).toMatchObject({ id: open.id, shared: false });
    expect(record(open)?.values).toMatchObject({ shared: true, position: 2 });
    expect(await outbox(anna)).toEqual([]);
  });

  test("a viewer's new connection is refused and kept as their own; another refusal says why on the project and leaves the firm's connection as it is", async () => {
    const { firm, computer, sync, record } = await connectionsFirm({ entries: [{ kind: "user", id: BEN, role: "view" }], follows: false });
    const ben = await computer(BEN);
    const mine = cloud("Meins");
    await addConnection(ben.config, workspaceOf(ben), { kind: "cloud", connectionId: "team:sharepoint", path: mine.folder.path }, async () => mine);
    await sync(ben, ben);
    expect(record(mine)).toBeUndefined();
    expect((await foldersOf(ben)).find((folder) => folder.id === mine.id)).toMatchObject({ shared: false });
    expect(await outbox(ben)).toEqual([]);

    const anna = await computer(ANNA);
    const acme = cloud("Acme");
    await addConnection(anna.config, workspaceOf(anna), { kind: "cloud", connectionId: "team:sharepoint", path: acme.folder.path }, async () => acme);
    await sync(anna);
    firm.connectionRefusal = "Folder connections must belong to this firm.";
    await setConnectionShared(anna.config, workspaceOf(anna), acme.id, false);
    await sync(anna, anna);
    expect(record(acme)?.values.shared).toBe(true);
    expect((await foldersOf(anna)).find((folder) => folder.id === acme.id)?.shared).toBe(true);
    expect((await projectSyncStore(anna.config)).linkByWorkspace(WS)?.lastError).toBe("Folder connections must belong to this firm.");
    expect(await outbox(anna)).toEqual([]);
  });

  test("a firm whose server has no folder connections yet: changes wait here and the project says so; updated, they go", async () => {
    const { firm, computer, sync, record } = await connectionsFirm();
    firm.model = defaultBackOfficeModel(12);
    const anna = await computer(ANNA);
    const acme = cloud("Acme");
    await addConnection(anna.config, workspaceOf(anna), { kind: "cloud", connectionId: "team:sharepoint", path: acme.folder.path }, async () => acme);
    await sync(anna);
    expect(record(acme)).toBeUndefined();
    expect(unsentConnectionChanges((await backOfficeStore(anna.config)).db, (await readProjectDetails(anna.path)).projectId ?? "")).toBe(1);
    expect(await projectSyncStatus(anna.config, workspaceOf(anna))).toMatchObject({ notesPaused: "server_update", notesBlockedBy: null });

    firm.model = defaultBackOfficeModel();
    await sync(anna, anna);
    expect(record(acme)?.values).toMatchObject({ name: "Acme", shared: true });
    expect(await projectSyncStatus(anna.config, workspaceOf(anna))).toMatchObject({ notesPaused: null });
  });
});

describe("folder connections: the move from the old project sync", () => {
  test("the firm's records and project.json meet by connection without a second copy; an unsent old change and a connection never shared go up; the old op blocks nothing", async () => {
    const { firm, project, computer, sync, record } = await connectionsFirm();
    const kept = legal("Akte 1"), renamed = legal("Akte 2 neu"), own = legal("Nur meins", false);
    // As the firm moved its project_folders rows: shared, owned by the project's owner.
    for (const [folder, name, position] of [[kept, "Akte 1", 1], [renamed, "Akte 2", 2]] as const)
      firm.write(projectItemRecordId(project, "folder", folder.id), "folderConnections", { name, project, kind: "Legal storage", position, legalStorageFolder: folder.folderId ?? "", shared: true, connectionId: folder.id }, { ownerId: ANNA });
    const anna = await computer(ANNA, { folders: [kept, renamed, own], before: (db) => db.run("INSERT INTO project_outbox (project_id, op_json, created_at) VALUES (?, ?, 0)", [project, JSON.stringify({ kind: "connection", id: renamed.id })]) });
    // An earlier version's op is no op of this one: the project's own writes go on.
    expect((await projectSyncStore(anna.config)).outbox()).toEqual([]);
    await sync(anna, anna);
    const connections = [...firm.records.values()].filter((entry) => entry.objectId === "folderConnections");
    expect(connections).toHaveLength(3);
    expect(record(kept)?.revision).toBe(1);
    expect(record(renamed)?.values.name).toBe("Akte 2 neu");
    expect(record(own)?.values).toMatchObject({ name: "Nur meins", shared: false });
    expect(record(own)?.ownerId).toBe(ANNA);
    expect(await names(anna)).toEqual(["Akte", "Akte 1", "Akte 2 neu", "Nur meins"]);
    expect((await backOfficeStore(anna.config)).db.get("SELECT COUNT(*) AS count FROM project_outbox")?.count).toBe(0);
  });

  test("a project the old sync never linked: its connections go up at the first whole read", async () => {
    const { computer, sync, record } = await connectionsFirm();
    const acme = legal("Acme");
    const anna = await computer(ANNA, { linked: false, folders: [acme] });
    await sync(anna);
    expect(record(acme)?.values).toMatchObject({ name: "Acme", kind: "Legal storage", legalStorageFolder: acme.folderId, position: 1, shared: true });
  });

  test("a change made while a pass writes the connection's record is not lost", async () => {
    const { computer, sync, record } = await connectionsFirm();
    const anna = await computer(ANNA);
    await sync(anna);
    // The pass the connection starts is held after it read the folders, before it writes the record.
    const read = connections.layoutTwo;
    let reached = () => {}, release = () => {};
    const held = new Promise<void>(resolve => { reached = resolve; }), go = new Promise<void>(resolve => { release = resolve; });
    let hold = true;
    const spy = spyOn(connections, "layoutTwo").mockImplementation(async (workspace) => {
      const details = await read(workspace);
      if (hold && new Error().stack?.includes("syncProjectConnections")) {
        hold = false;
        reached();
        await go;
      }
      return details;
    });
    cleanups.push(async () => { spy.mockRestore(); });
    const privat = cloud("Privat");
    await addConnection(anna.config, workspaceOf(anna), { kind: "cloud", connectionId: "team:sharepoint", path: "Akten/Privat" }, async () => privat);
    await held;
    await setConnectionShared(anna.config, workspaceOf(anna), privat.id, false);
    release();
    await syncProjectItemRecords(anna.config);
    await sync(anna);
    expect(record(privat)?.values.shared).toBe(false);
    expect((await foldersOf(anna)).find((folder) => folder.id === privat.id)?.shared).toBe(false);
  });

  test("a pass that reads a change's note before the change is in project.json does not forget it: made private, it is private at the firm", async () => {
    const { computer, sync, record } = await connectionsFirm();
    const anna = await computer(ANNA), ben = await computer(BEN);
    await sync(anna);
    const privat = cloud("Privat");
    await addConnection(anna.config, workspaceOf(anna), { kind: "cloud", connectionId: "team:sharepoint", path: "Akten/Privat" }, async () => privat);
    await settleSyncWork(anna.config);
    // Made private: noted, and before project.json says so, a pass runs (the one the connection started, say).
    const write = store.updateProjectFolders;
    let between = true;
    const spy = spyOn(store, "updateProjectFolders").mockImplementation(async (root, update) => {
      if (between) {
        between = false;
        await syncProjectItemRecords(anna.config, { workspaceId: WS });
      }
      return write(root, update);
    });
    cleanups.push(async () => { spy.mockRestore(); });
    await setConnectionShared(anna.config, workspaceOf(anna), privat.id, false);
    spy.mockRestore();
    expect(between).toBe(false);
    await sync(anna, ben);
    expect([record(privat)?.values.shared, record(privat)?.sharing?.follows]).toEqual([false, false]);
    expect((await foldersOf(ben)).some((folder) => folder.id === privat.id)).toBe(false);
  });

  test("made shared again while a pass reads it, it is shared at the firm", async () => {
    const { computer, sync, record } = await connectionsFirm();
    const anna = await computer(ANNA), ben = await computer(BEN);
    await sync(anna);
    const privat = cloud("Privat");
    await addConnection(anna.config, workspaceOf(anna), { kind: "cloud", connectionId: "team:sharepoint", path: "Akten/Privat" }, async () => privat);
    await setConnectionShared(anna.config, workspaceOf(anna), privat.id, false);
    await settleSyncWork(anna.config);
    await sync(anna);
    expect(record(privat)?.values.shared).toBe(false);
    const write = store.updateProjectFolders;
    let between = true;
    const spy = spyOn(store, "updateProjectFolders").mockImplementation(async (root, update) => {
      if (between) {
        between = false;
        await syncProjectItemRecords(anna.config, { workspaceId: WS });
      }
      return write(root, update);
    });
    cleanups.push(async () => { spy.mockRestore(); });
    await setConnectionShared(anna.config, workspaceOf(anna), privat.id, true);
    spy.mockRestore();
    expect(between).toBe(false);
    await sync(anna, ben);
    expect([record(privat)?.values.shared, record(privat)?.sharing?.follows]).toEqual([true, true]);
    expect((await foldersOf(ben)).some((folder) => folder.id === privat.id)).toBe(true);
  });
});

test("Back Office edits the project's live working connections and retains review connection IDs",async()=>{
  const {folderDirectory,RecordFolders}=await import("./file-storage/record-folders.js");
  const {project,computer,sync}=await connectionsFirm();
  const original=legal("Original",false);
  const anna=await computer(ANNA,{folders:[original]});
  await sync(anna);
  const {dir,directoryId}=await folderDirectory(anna.config);
  const unavailable=async():Promise<never>=>{throw new Error("Offline")};
  const service=new RecordFolders(anna.config,dir,unavailable,unavailable);
  const target={recordId:project,directoryId,expectedUserId:dir.actor.userId,fieldId:"folders"};
  const before=await service.execute({...target,action:"list"});
  const link=before.entries.find(item=>item.linkId===original.id);
  expect(link?.visibility).toBe("private");
  if (!link) throw new Error("Missing working folder");
  const after=await service.execute({...target,action:"change",linkId:original.id,change:"primary",revision:link.revision});
  expect(after.entries[0]).toMatchObject({linkId:original.id,primary:true});
  expect((await foldersOf(anna))[0].id).toBe(original.id);
  expect(dir.list(project)).toEqual([]);
  await expect(service.execute({...target,action:"change",linkId:original.id,change:"remove",revision:link.revision})).rejects.toThrow("changed");
  cancelScheduledBackOfficeSync(anna.config);
});
