import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { access, constants, mkdir, mkdtemp, readFile, realpath, rename as renameOnDisk, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { projectReferenceDirectory } from "../back-office/project-references.js";
import { startServer } from "../server.js";
import type { ServerConfig } from "../types.js";
import * as client from "./client.js";
import * as diskDrive from "../file-storage/disk-drive.js";
import { syncMirrors } from "./mirrors.js";
import { fakeLegalStorage } from "./testing.js";

const variables = ["LEGALWORK_PLUGIN_DISCOVERY_HOME", "LEGALWORK_DATA_DIR", "LEGALWORK_TOKEN_STORE", "LEGALWORK_STORAGE_STORE", "XDG_CONFIG_HOME", "XDG_DATA_HOME"] as const;
const prior = Object.fromEntries(variables.map((name) => [name, process.env[name]]));
const dms = fakeLegalStorage();
let root = "";
let server = "";
let config: ServerConfig;
let stop: () => unknown = () => undefined;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-legal-storage-")));
  for (const name of variables) process.env[name] = join(root, name);
  if (process.platform === "darwin") {
    const mounts = join(root, "LEGALWORK_PLUGIN_DISCOVERY_HOME", "Library", "CloudStorage");
    for (const mount of ["LegalWorkDev-LegalStorage", "LegalWork-LegalStorage", "Dropbox"]) {
      await mkdir(join(mounts, mount), { recursive: true });
    }
  }
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  config = {
    host: "127.0.0.1", port: 0, configPath: join(root, "server.json"), token: "ls-client", hostToken: "ls-host",
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"], projectsDirectory: join(root, "data", "Projects"),
    workspaces: [{ id: "ws_home", name: "Home", path: home, preset: "starter", workspaceType: "local" }],
    authorizedRoots: [home], readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
  spyOn(client, "legalStorage").mockImplementation(async () => dms);
  const started = await startServer(config);
  stop = () => started.stop();
  server = `http://127.0.0.1:${started.port}`;
});

afterAll(async () => {
  await stop();
  await rm(root, { recursive: true, force: true });
  for (const name of variables) {
    if (prior[name] === undefined) delete process.env[name];
    else process.env[name] = prior[name];
  }
});

const headers = { authorization: "Bearer ls-client", "x-legalwork-host-token": "ls-host", "content-type": "application/json" };
const firm = `${server}/workspace/ws_home/storage/firm`;
const url = (path: string) => `${server}/workspace/ws_home/storage/firm${path}`;
const send = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(url(path), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};
type Entry = { path: string; name: string; kind: string; id?: string; version?: string; link?: { recordId: string; name: string } };

test("the Files page's Legal storage is the firm's DMS: files, versions, trash, sharing and links", async () => {
  expect(firm).toContain("/storage/firm");
  const roots = await (await fetch(`${server}/workspace/ws_home/storage/roots`, { headers })).json();
  if (process.platform === "darwin") {
    const disks = roots.roots.filter((item: { kind: string }) => item.kind === "disk");
    expect(disks.some((disk: { service: string }) => /^LegalWork(Dev)?$/.test(disk.service))).toBe(false);
    expect(disks.some((disk: { service: string }) => disk.service === "Dropbox")).toBe(true);
  }
  expect(roots.roots.filter((item: { kind: string }) => ["firm", "projects"].includes(item.kind))).toEqual([{ id: "firm", name: "LegalStorage", kind: "firm", writable: true }]);

  expect((await send("POST", "/folders", { path: "Clients" })).status).toBe(201);
  expect((await send("POST", "/folders", { path: "Clients/Acme" })).status).toBe(201);
  const uploaded = await fetch(url(`/content?${new URLSearchParams({ path: "Clients/Acme/Letter.txt" })}`), { method: "POST", headers: { ...headers, "content-type": "text/plain" }, body: "Dear Sir" });
  expect(uploaded.status).toBe(201);
  const listed: Entry[] = (await send("GET", `/children?${new URLSearchParams({ path: "Clients/Acme" })}`)).body.entries;
  const acmeId = [...dms.folders.values()].find((folder) => folder.name === "Acme")?.id ?? "";
  expect(listed).toEqual([expect.objectContaining({ path: "Clients/Acme/Letter.txt", kind: "file", id: [...dms.files.values()][0]?.id })]);

  // Opened as a working copy, saved back as a new revision.
  const copy = (await send("POST", "/checkout", { path: "Clients/Acme/Letter.txt" })).body;
  expect(copy.version).toBe(listed[0]?.version);
  // The app opens it by its full path; the agent's tools use the one inside the project.
  expect(copy.absolutePath).toBe(await realpath(join(config.workspaces[0]!.path, copy.localPath)));
  await writeFile(join(config.workspaces[0]!.path, copy.localPath), "Dear Madam");
  const saved = await send("POST", "/from-workspace", { path: "Clients/Acme/Letter.txt", localPath: copy.localPath, version: copy.version, mode: "replace" });
  expect(saved.status).toBe(200);
  expect(dms.content(acmeId, "Letter.txt")).toBe("Dear Madam");
  expect((await send("POST", "/from-workspace", { path: "Clients/Acme/Letter.txt", localPath: copy.localPath, version: copy.version, mode: "replace" })).status).toBe(409);

  const versions = await send("GET", `/versions?${new URLSearchParams({ path: "Clients/Acme/Letter.txt" })}`);
  expect(versions.body.revisions.map((revision: { number: number }) => revision.number)).toEqual([1, 2]);
  const opened = await send("POST", "/versions/open", { path: "Clients/Acme/Letter.txt", revision: 1 });
  expect(await readFile(opened.body.localPath, "utf8")).toBe("Dear Sir");
  await expect(access(opened.body.localPath, constants.W_OK)).rejects.toThrow();
  expect((await send("POST", "/versions/restore", { path: "Clients/Acme/Letter.txt", revision: 1 })).body.revision).toMatchObject({ number: 3, restoredFrom: 1 });
  expect(dms.content(acmeId, "Letter.txt")).toBe("Dear Sir");

  // Deleted: in the firm's trash, and back.
  expect((await send("DELETE", `/file?${new URLSearchParams({ path: "Clients/Acme/Letter.txt" })}`)).status).toBe(200);
  const trash = await send("GET", "/trash");
  expect(trash.body.items).toEqual([expect.objectContaining({ kind: "file", name: "Letter.txt", path: ["Clients", "Acme"] })]);
  expect((await send("POST", "/trash/restore", { kind: "file", id: trash.body.items[0].id })).status).toBe(200);
  expect(dms.content(acmeId, "Letter.txt")).toBe("Dear Sir");

  // Shared at the firm; what the dialog shows comes back.
  expect((await send("GET", `/folder-sharing?${new URLSearchParams({ path: "Clients" })}`)).body).toMatchObject({ state: "ready", folder: { name: "Clients", access: "members" }, inherited: [] });
  const shared = await send("PUT", "/folder-sharing", { path: "Clients", access: "org", orgRole: "viewer", members: [] });
  expect(shared.body).toMatchObject({ state: "ready", folder: { access: "org", orgRole: "viewer", shared: true } });
  expect((await send("GET", `/children?${new URLSearchParams({ path: "Clients/Acme" })}`)).body.entries[0]).toMatchObject({ shared: true });
  // A manager who shares a colleague's folder away from themselves has nothing more to see of it.
  dms.addFolder({ parentId: null, name: "Ben's", ownerUserId: "user-ben", permission: "manager" });
  expect((await send("PUT", "/folder-sharing", { path: "Ben's", access: "members", orgRole: "editor", members: [{ userId: "user-ben", role: "manager" }] })).body).toEqual({ state: "not_synced" });

  // Linked to a matter at the firm, shown with its name.
  const { store, scope, actor, directoryId } = await projectReferenceDirectory(config);
  const matter = store.saveRecord(scope, actor, { objectId: "matters", revision: 0, values: { name: "Acme v. Beta" } });
  expect((await send("PUT", "/folder-link", { path: "Clients/Acme", record: { directoryId, objectId: "matters", recordId: matter.id } })).status).toBe(200);
  expect(dms.folders.get(acmeId)?.record).toEqual({ kind: "matter", id: matter.id });
  const linked: Entry = (await send("GET", `/children?${new URLSearchParams({ path: "Clients" })}`)).body.entries[0];
  expect(linked.link).toMatchObject({ recordId: matter.id, name: "Acme v. Beta" });
}, 60_000);

test("a folder's activity: its managers see who did what, each item by its path there, a page at a time", async () => {
  const matters = dms.addFolder({ parentId: null, name: "Matters" });
  const court = dms.addFolder({ parentId: matters, name: "Court" });
  const claim = dms.put(court, "Claim.docx", "Claim");
  const entry = (id: string, action: string, target: { folderId: string; fileId?: string; revision?: number }, details: Record<string, unknown> = {}) =>
    dms.audits.push({ id, at: `2026-12-0${id}T10:00:00Z`, userId: "user-me", action, folderId: target.folderId, fileId: target.fileId ?? null, revision: target.revision ?? null, details });
  entry("1", "folder.create", { folderId: court }, { name: "Court" });
  entry("2", "file.upload", { folderId: court, fileId: claim.id, revision: 1 }, { name: "Claim.docx" });
  entry("3", "file.download", { folderId: court, fileId: claim.id, revision: 1 });

  const first = await send("GET", `/activity?${new URLSearchParams({ path: "Matters" })}`);
  expect(first.status).toBe(200);
  expect(first.body.entries.map((item: { action: string; item: string | null }) => [item.action, item.item])).toEqual([["file.download", "Court/Claim.docx"], ["file.upload", "Court/Claim.docx"]]);
  const next = await send("GET", `/activity?${new URLSearchParams({ path: "Matters", cursor: first.body.nextCursor })}`);
  expect(next.body).toMatchObject({ entries: [{ action: "folder.create", item: "Court" }], nextCursor: null });

  // Not a manager: told so.
  dms.addFolder({ parentId: null, name: "Shared with me", ownerUserId: "user-ben", permission: "editor" });
  const refused = await send("GET", `/activity?${new URLSearchParams({ path: "Shared with me" })}`);
  expect(refused.status).toBe(403);
  expect(refused.body).toMatchObject({ code: "legal_storage_activity_managers" });
});

test("a file opened in its own app is its folder's synced file here: saving it there makes a new version", async () => {
  expect((await send("POST", "/folders", { path: "Opened" })).status).toBe(201);
  expect((await send("POST", "/folders", { path: "Opened/Beta" })).status).toBe(201);
  await fetch(url(`/content?${new URLSearchParams({ path: "Opened/Beta/Brief.txt" })}`), { method: "POST", headers: { ...headers, "content-type": "text/plain" }, body: "Draft one" });
  const betaId = [...dms.folders.values()].find((folder) => folder.name === "Beta")?.id ?? "";
  const opened = await send("POST", "/open-local", { path: "Opened/Beta/Brief.txt" });
  expect(opened).toMatchObject({ status: 200, body: { readOnly: false } });
  expect(await readFile(opened.body.localPath, "utf8")).toBe("Draft one");

  await writeFile(opened.body.localPath, "Draft two");
  // Saved and settled (the sync leaves a file being written alone for a moment).
  await utimes(opened.body.localPath, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  await syncMirrors(config, [betaId]);
  expect(dms.content(betaId, "Brief.txt")).toBe("Draft two");
  const versions = await send("GET", `/versions?${new URLSearchParams({ path: "Opened/Beta/Brief.txt" })}`);
  expect(versions.body.revisions.map((revision: { number: number }) => revision.number)).toEqual([1, 2]);
  // Opened again: the same file, with what was saved.
  expect((await send("POST", "/open-local", { path: "Opened/Beta/Brief.txt" })).body.localPath).toBe(opened.body.localPath);
  expect((await send("POST", "/open-local", { path: "Opened/Beta/Missing.txt" })).status).toBe(404);
});

test("a record's folders: in Legal storage for the firm's records, on drives here as this computer linked or listed them", async () => {
  const { store, scope, actor, directoryId: here } = await projectReferenceDirectory(config);
  const matter = store.saveRecord(scope, actor, { objectId: "matters", revision: 0, values: { name: "Gamma v. Delta" } });
  // Signed in to the firm: its records are the ones Legal storage folders name.
  const directory = await diskDrive.recordDirectory(config);
  const signedIn = spyOn(diskDrive, "recordDirectory").mockImplementation(async () => directory && { ...directory, directoryId: "org_firm" });
  const directoryId = "org_firm";
  const record = { directoryId, objectId: "matters", recordId: matter.id };
  const folders = async (of: Record<string, string> = record) =>
    (await (await fetch(`${server}/workspace/ws_home/storage/record-folders?${new URLSearchParams(of)}`, { headers })).json()).folders;

  // Legal storage: what the caller may open; a folder they see by name only, or no longer there, is not.
  expect((await send("POST", "/folders", { path: "Gamma" })).status).toBe(201);
  expect((await send("PUT", "/folder-link", { path: "Gamma", record })).status).toBe(200);
  const gamma = [...dms.folders.values()].find((folder) => folder.name === "Gamma")?.id ?? "";
  const above = dms.addFolder({ parentId: null, name: "Ben's matters", ownerUserId: "user-ben", permission: "limited" });
  const viewed = dms.addFolder({ parentId: above, name: "Court", ownerUserId: "user-ben", permission: "viewer" });
  const hidden = dms.addFolder({ parentId: above, name: "Hidden", ownerUserId: "user-ben", permission: "limited" });
  const gone = dms.addFolder({ parentId: null, name: "Gone" });
  for (const id of [viewed, hidden, gone, above]) Object.assign(dms.folders.get(id) ?? {}, { record: { kind: "matter", id: matter.id } });
  Object.assign(dms.folders.get(gone) ?? {}, { deleted: true });
  expect(await folders()).toEqual([
    { kind: "legal-storage", folderId: gamma, name: "Gamma", path: "Gamma", records: { matter: { ...record, name: "Gamma v. Delta" } } },
    { kind: "legal-storage", folderId: viewed, name: "Court", path: "Ben's matters/Court", readOnly: true, records: { matter: { ...record, name: "Gamma v. Delta" } } },
  ]);
  // A record of this computer's own directory, or another than the firm's: Legal storage is not asked.
  const asked = dms.calls.length;
  expect(await folders({ ...record, directoryId: here })).toEqual([]);
  expect(await folders({ ...record, directoryId: "org_other" })).toEqual([]);
  expect(dms.calls.slice(asked).some((call) => call.startsWith("record"))).toBe(false);
  // A firm that does not answer (or does not know the question): no folders of it, no failure.
  const refused = spyOn(dms, "recordFolders").mockImplementation(async () => { throw new Error("unreachable"); });
  expect(await folders()).toEqual([]);
  refused.mockRestore();

  // A drive here: a folder linked on it is found; one linked by hand is found once it was listed.
  const drive = join(root, "drive");
  await mkdir(join(drive, "Mandat"), { recursive: true });
  await mkdir(join(drive, "Akten", "Gamma"), { recursive: true });
  const saved = await fetch(`${server}/workspace/ws_home/storage`, { method: "POST", headers, body: JSON.stringify({ name: "Akten", config: { kind: "drive", place: { kind: "local", path: drive } } }) });
  expect(saved.status).toBe(201);
  const connection = (await saved.json()).connection.id;
  const onDrive = (path: string, method = "GET", body?: unknown) => fetch(`${server}/workspace/ws_home/storage/${encodeURIComponent(connection)}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  expect((await onDrive("/folder-link", "PUT", { path: "Mandat", record })).status).toBe(200);
  await writeFile(join(drive, "Akten", "Gamma", ".legalwork-folder.json"), JSON.stringify({ version: 1, record }));
  const local = (await folders()).filter((folder: { kind: string }) => folder.kind === "local");
  expect(local).toEqual([{ kind: "local", path: join(drive, "Mandat"), name: "Mandat" }]);
  expect((await onDrive(`/children?${new URLSearchParams({ path: "Akten" })}`)).status).toBe(200);
  expect((await folders()).filter((folder: { kind: string }) => folder.kind === "local").map((folder: { name: string }) => folder.name)).toEqual(["Gamma", "Mandat"]);
  // A link taken away there is no longer found, and leaves the index: written again by hand, it waits for the next listing.
  await rm(join(drive, "Mandat", ".legalwork-folder.json"));
  expect((await folders()).filter((folder: { kind: string }) => folder.kind === "local").map((folder: { name: string }) => folder.name)).toEqual(["Gamma"]);
  await writeFile(join(drive, "Mandat", ".legalwork-folder.json"), JSON.stringify({ version: 1, record }));
  expect((await folders()).filter((folder: { kind: string }) => folder.kind === "local").map((folder: { name: string }) => folder.name)).toEqual(["Gamma"]);
  expect((await folders({ directoryId, objectId: "projects", recordId: matter.id }))).toBeUndefined();
  signedIn.mockRestore();
});

test("Back Office files a matter, reuses both folders, and Files exposes only active links",async()=>{
  const {store,scope,actor,directoryId}=await projectReferenceDirectory(config);
  const company=store.saveRecord(scope,actor,{objectId:"clients",revision:0,values:{name:"Filing demo"}});
  const matter=store.saveRecord(scope,actor,{objectId:"matters",revision:0,values:{name:"Mediation",clients:[company.id]}});
  const fields = async (input:Record<string,unknown>)=>{
    const response=await fetch(`${server}/workspace/ws_home/storage/folder-fields`,{method:"POST",headers,body:JSON.stringify({
      directoryId,recordId:matter.id,fieldId:"folders",expectedUserId:actor.userId,...input
    })});
    return {status:response.status,body:await response.json()};
  };
  const unassigned=store.saveRecord(scope,actor,{objectId:"matters",revision:0,values:{name:"No client"}});
  expect(await fields({action:"preview",recordId:unassigned.id})).toMatchObject({
    status:409,body:{code:"folder_client_required",message:"Select a filing client for this matter."},
  });
  const {preview}= (await fields({action:"preview"})).body;
  expect(preview).toMatchObject({status:"new",pendingParents:["Filing demo"]});
  expect(preview.locations).toEqual([{storageId:"firm",path:"Filing demo"},{storageId:"firm",path:"Filing demo/Mediation"}]);
  expect((await fields({action:"list"})).body.entries).toEqual([]);
  expect((await fields({action:"provision",expectedPlan:"0".repeat(64)})).body.code).toBe("folder_plan_changed");
  const filed=await fields({action:"provision",expectedPlan:preview.token});
  expect(filed.body).toMatchObject({entries:[{primary:true,visibility:"inherited",location:{storageId:"firm",path:"Filing demo/Mediation"}}]});
  const entry=filed.body.entries[0];
  expect((await fields({action:"provision"})).body.entries).toEqual([entry]);
  const listing=async()=> (await send("GET","/children?"+new URLSearchParams({path:"Filing demo"}))).body;
  expect((await listing()).entries[0].tags).toEqual([{name:"Mediation",objectId:"matters",recordId:matter.id,private:false}]);
  expect((await listing()).folder.tags[0].recordId).toBe(company.id);
  expect((await listing()).folder.tags[0].private).toBe(false);
  const changed=await fields({action:"change",change:"private",linkId:entry.linkId,revision:entry.revision});
  expect(changed.body.entries[0].folder.private).toBe(true);
  expect((await listing()).entries[0].tags[0].private).toBe(true);
  expect((await fields({action:"provision"})).body.entries).toEqual(changed.body.entries);
  expect((await fields({action:"attach",selection:entry.location})).body.entries).toEqual(changed.body.entries);
  const shared=await fields({action:"change",change:"inherited",linkId:entry.linkId,revision:changed.body.entries[0].revision});
  expect(shared.body.entries[0].visibility).toBe("inherited");
  expect((await listing()).entries[0].tags[0].private).toBe(false);
  const removed=await fields({action:"change",change:"remove",linkId:entry.linkId,revision:shared.body.entries[0].revision});
  expect(removed.body.entries).toEqual([]);
  expect((await listing()).entries[0].tags).toBeUndefined();
  expect((await listing()).entries[0].name).toBe("Mediation");
  const found=(await fields({action:"preview"})).body.preview;
  expect(found).toMatchObject({status:"folder",pendingParents:[],locations:[entry.location]});
  expect((await fields({action:"provision",expectedPlan:found.token})).status).toBe(409);
  expect((await fields({action:"list"})).body.entries).toEqual([]);
  const attached=await fields({action:"attach",selection:entry.location});
  expect(attached.body.entries[0].visibility).toBe("inherited");
  expect((await fields({action:"attach",selection:{storageId:"firm",path:"../Mediation"}})).status).toBe(400);
  expect((await fields({action:"provision",directoryId:"local:changed"})).status).toBe(409);

  // The client path is only a suggestion. An existing unlinked parent can contain an
  // existing matter folder or a new one, without implicitly linking that parent.
  const otherClient=store.saveRecord(scope,actor,{objectId:"clients",revision:0,values:{name:"Other client"}});
  const otherMatter=store.saveRecord(scope,actor,{objectId:"matters",revision:0,values:{name:"Existing",clients:[otherClient.id]}});
  const recordId=otherMatter.id;
  const before=(await fields({action:"preview",recordId})).body.preview;
  expect((await send("POST","/folders",{path:"Other client"})).status).toBe(201);
  expect((await fields({action:"provision",recordId,expectedPlan:before.token})).body.code).toBe("folder_plan_changed");
  expect((await send("POST","/folders",{path:"Other client/Existing"})).status).toBe(201);
  const sibling=store.saveRecord(scope,actor,{objectId:"matters",revision:0,values:{name:"Automatic",clients:[otherClient.id]}});
  const auto=await fields({action:"provision",recordId:sibling.id});
  expect(auto.body.entries[0].location).toEqual({storageId:"firm",path:"Other client/Automatic"});
  expect((await fields({action:"list",recordId:otherClient.id})).body.entries).toEqual([]);
  const matched=(await fields({action:"preview",recordId})).body.preview;
  expect(matched).toMatchObject({status:"folder",targetIndex:1,pendingParents:[],
    existingClient:{recordId:otherClient.id,fieldId:"folders",name:"Other client",location:{storageId:"firm",path:"Other client"}},
  });
  const renamed={storageId:"firm",path:"Other client/Changed name"};
  const changedName=(await fields({action:"preview",recordId,destination:renamed})).body.preview;
  expect(changedName.status).toBe("new");
  const made=await fields({action:"provision",recordId,destination:renamed,expectedPlan:changedName.token});
  expect(made.body.entries[0].location).toEqual(renamed);
  expect((await fields({action:"list",recordId:otherClient.id})).body.entries).toEqual([]);
},30000);

test("Files shows an unsynced project on the folder row and in its header and removes the tag on unlink", async () => {
  const folderId = dms.addFolder({parentId:null, name:"Project root"});
  dms.addFolder({parentId:null,name:"Additional"});
  const create = await fetch(server+"/workspaces/local",{method:"POST",headers,body:JSON.stringify({
    name:"Local project",preset:"starter",folders:[{kind:"legal-storage",folderId}],
  })});
  expect(create.ok).toBe(true);
  const {store,scope,actor,directoryId}=await projectReferenceDirectory(config);
  const project = store.records(scope,actor,"projects").find(record => record.values.name==="Local project");
  expect(project).toBeDefined();
  const badge = { objectId:"projects",recordId:project!.id,name:"Local project" };
  const page = async (path:string) => (await send("GET","/children?"+new URLSearchParams({path}))).body;
  expect((await page("Project root")).folder.tags).toMatchObject([badge]);
  const change = async (input:object) => (await fetch(server+"/workspace/ws_home/storage/folder-fields",{method:"POST",headers,
    body:JSON.stringify({directoryId,expectedUserId:actor.userId,recordId:project!.id,fieldId:"folders",...input})})).json();
  const result = await change({action:"attach",selection:{storageId:"firm",path:"Additional"}});
  const extra = result.entries.find((item:{location?:{path:string}})=>item.location?.path==="Additional");
  expect(extra).toBeDefined();
  const row = async () => (await page("")).entries.find((entry:Entry)=>entry.name==="Additional");
  expect((await row()).tags).toMatchObject([badge]);
  expect((await page("Additional")).folder.tags).toMatchObject([badge]);
  await change({action:"change",change:"remove",linkId:extra.linkId,revision:extra.revision});
  expect((await row()).tags).toBeUndefined();
},30000);

test("a connected local drive uses its configured base, stays private and never writes record markers",async()=>{
  const {store,scope,actor,directoryId}=await projectReferenceDirectory(config);
  const drive=join(root,"filing-test");
  await mkdir(join(drive,"Work"),{recursive:true});
  const base=`${server}/workspace/ws_home/storage`;
  const response=await fetch(base,{method:"POST",headers,body:JSON.stringify({name:"Filing drive",config:{kind:"drive",place:{kind:"local",path:drive}}})});
  expect(response.status).toBe(201);
  const storageId=(await response.json()).connection.id;
  const model=store.model(scope);
  const {folderFields}=await import("../back-office/schema.js");
  store.saveModel(scope,actor,{...model,objects:model.objects.map(o=>o.id!=="matters"?o:{...o,
    folderFields:folderFields(o).map(field=>({...field,storageId,root:"Work"}))})},model.revision);
  const clientId = crypto.randomUUID(), recordId = crypto.randomUUID();
  const draft = { action: "preview", directoryId, recordId, clientId, fieldId: "folders", expectedUserId: actor.userId,
    draftMatter: { name: "Tax", client: { id: clientId, name: "North" } } };
  const draftPreview = (body: object) => fetch(base + "/folder-fields", { method: "POST", headers, body: JSON.stringify(body) });
  expect((await draftPreview({ ...draft, expectedUserId: "different-user" })).status).toBe(409);
  // A write must resolve a persisted record, even if the request contains draft data.
  expect((await draftPreview({ ...draft, action: "provision" })).status).toBe(404);
  const proposed = await draftPreview(draft);
  expect(proposed.status).toBe(200);
  const suggestion = (await proposed.json()).preview;
  expect(suggestion.locations[suggestion.targetIndex]).toEqual({ storageId, path: "Work/North/Tax" });
  expect(store.raw(scope, recordId)).toBeFalsy();
  expect(store.raw(scope, clientId)).toBeFalsy();
  await expect(access(join(drive, "Work", "North"))).rejects.toThrow();
  const client=store.saveRecord(scope,actor,{id:clientId,create:true,objectId:"clients",revision:0,values:{name:"North"}});
  const matter=store.saveRecord(scope,actor,{id:recordId,create:true,objectId:"matters",revision:0,values:{name:"Tax",clients:[client.id]}});
  const call=async(expectedUserId:string,action="provision",expectedPlan?:string)=>fetch(base+"/folder-fields",{method:"POST",headers,body:JSON.stringify({action,expectedPlan,
    directoryId,expectedUserId,recordId:matter.id,fieldId:"folders"})});
  expect((await call("different-user")).status).toBe(409);
  const {preview}=await (await call(actor.userId,"preview")).json();
  expect(preview.token).toBe(suggestion.token);
  expect(preview.locations).toEqual([{storageId,path:"Work/North"},{storageId,path:"Work/North/Tax"}]);
  await expect(access(join(drive,"Work","North"))).rejects.toThrow();
  const one=await (await call(actor.userId,"provision",preview.token)).json();
  expect(one).toMatchObject({entries:[{visibility:"private",deviceOnly:true,location:{storageId,path:"Work/North/Tax"}}]});
  expect(await (await call(actor.userId)).json()).toEqual(one);
  const folder=join(drive,"Work","North","Tax");
  await access(folder);
  const alternateClient=store.saveRecord(scope,actor,{objectId:"clients",revision:0,values:{name:"Alternate client"}});
  const alternateMatter=store.saveRecord(scope,actor,{objectId:"matters",revision:0,values:{name:"Elsewhere",clients:[alternateClient.id]}});
  const pick=async (path:string, expectedPlan?:string) => {
    const response=await fetch(base+"/folder-fields",{method:"POST",headers,body:JSON.stringify({
      action:expectedPlan?"provision":"preview",directoryId,expectedUserId:actor.userId,recordId:alternateMatter.id,
      fieldId:"folders",destination:{storageId,path},expectedPlan,
    })});
    return {status:response.status,body:await response.json()};
  };
  await writeFile(join(drive,"Work","Taken"),"preserve");
  expect((await pick("Work/Taken")).body.preview.status).toBe("file");
  expect((await pick("Work/North/Tax")).body.preview.status).toBe("folder");
  const moved=(await pick("Work/Chosen")).body.preview;
  expect(moved.locations).toEqual([{storageId,path:"Work/Chosen"}]);
  expect((await pick("Work/Changed",moved.token)).status).toBe(409);
  expect((await pick("Work/Chosen",moved.token)).body.entries[0]).toMatchObject({
    visibility:"private",location:{storageId,path:"Work/Chosen"},
  });
  await access(join(drive,"Work","Chosen"));
  await expect(access(join(drive,"Work","Alternate client"))).rejects.toThrow();
  expect(await readFile(join(drive,"Work","Taken"),"utf8")).toBe("preserve");
  await expect(access(join(folder,".legalwork-folder.json"))).rejects.toThrow();
  expect(JSON.stringify(store.records(scope,actor,"folders"))).not.toContain(drive);
  const children=await (await fetch(base+"/"+encodeURIComponent(storageId)+"/children?path=Work%2FNorth",{headers})).json();
  expect(children.entries[0].tags).toEqual([{name:"Tax",objectId:"matters",recordId:matter.id,private:true}]);
  const storage = base+"/"+encodeURIComponent(storageId);
  const rename = await fetch(storage+"/rename",{method:"POST",headers,body:JSON.stringify({kind:"folder",path:"Work/North",name:"Moved"})});
  expect(rename.status).toBe(200);
  await mkdir(join(drive,"Work","North","Tax"), {recursive:true});
  const after = await (await call(actor.userId,"list")).json();
  expect(after.entries[0]).toMatchObject({linkId:one.entries[0].linkId,location:{storageId,path:"Work/Moved/Tax"}});
  const tags = async (parent:string) => (await (await fetch(storage+"/children?path="+encodeURIComponent(parent),{headers})).json()).entries[0].tags;
  expect(await tags("Work/North")).toBeUndefined();
  expect(await tags("Work/Moved")).toEqual(children.entries[0].tags);

  // A move outside Files needs an explicit choice of the same physical folder.
  await renameOnDisk(join(drive,"Work","Moved","Tax"),join(drive,"Work","Moved","Original"));
  await mkdir(join(drive,"Work","Moved","Tax"));
  expect((await (await call(actor.userId,"list")).json()).entries[0].folder).toBeUndefined();
  const reconnect = (path: string) => fetch(base+"/folder-fields",{method:"POST",headers,body:JSON.stringify({
    action:"reconnect",directoryId,expectedUserId:actor.userId,recordId:matter.id,fieldId:"folders",
    linkId:one.entries[0].linkId,revision:one.entries[0].revision,selection:{storageId,path},
  })});
  expect((await reconnect("Work/Moved/Tax")).status).toBe(409);
  expect((await (await reconnect("Work/Moved/Original")).json()).entries[0]).toMatchObject({
    linkId:one.entries[0].linkId,visibility:"private",location:{storageId,path:"Work/Moved/Original"},
  });
},30000);
