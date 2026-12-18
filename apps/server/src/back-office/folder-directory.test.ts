import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as locations from "../folder-location.js";
import * as clouds from "../cloud-folder.js";
import { captureDrive, markRecordDrive, resolveDrive } from "../file-storage/record-drives.js";
import { FOLDER_MARKER, folderMarker, writeRecordMarker } from "../shared-folders.js";
import { openSqlite } from "../runtime-db.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { BackOfficeStore } from "./store.js";
import { FolderDirectory, moveDeviceFolders } from "./folder-directory.js";
import { defaultBackOfficeModel } from "./schema.js";
const owner = { userId: "anna", model: true, edit: true, finance: true };
const stores: BackOfficeStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
async function setup() {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  store.receive(
    "firm",
    { protocol: 1, model: defaultBackOfficeModel(), records: [], views: [], cursor: 1, accepted: [], conflicts: [] },
    owner,
  );
  const parent = store.saveRecord("firm", owner, { objectId: "matters", revision: 0, values: { name: "Example" } });
  const dir = new FolderDirectory(store, "firm", owner);
  const other = new FolderDirectory(store, "firm", { ...owner, userId: "ben", admin: true });
  return { store, dir, other, parent, field: dir.field(parent) };
}
const locator = () => ({ kind: "legal-storage" as const, folderId: crypto.randomUUID() });
test("private links disappear in both directions, including for other admins", async () => {
  const { dir, other, parent, field } = await setup();
  const target = locator();
  const link = dir.attach(parent, field, target, "private");
  expect(dir.list(parent.id)).toHaveLength(1);
  expect(other.list(parent.id)).toHaveLength(0);
  expect(other.reverse(target)).toHaveLength(0);
  dir.change(parent.id, link.id, "inherited", link.revision);
  expect(other.reverse(target)[0]?.parent.id).toBe(parent.id);
  const shared = dir.list(parent.id)[0].link;
  expect(() => other.change(parent.id, shared.id, "private", shared.revision)).toThrow();
  dir.change(parent.id, shared.id, "private", shared.revision);
  expect(other.list(parent.id)).toHaveLength(0);
});
test("stable links, duplicate suppression, primary changes and unlinking", async () => {
  const { dir, parent, field } = await setup();
  const target = locator();
  const one = dir.attach(parent, field, target, "inherited");
  expect(dir.attach(parent, field, target, "inherited").id).toBe(one.id);
  const two = dir.attach(parent, field, locator(), "inherited");
  dir.change(parent.id, two.id, "primary", two.revision);
  const [main] = dir.list(parent.id);
  expect(main.link.id).toBe(two.id);
  dir.change(parent.id, two.id, "remove", main.link.revision);
  expect(dir.list(parent.id).map((r) => r.link.values.primary)).toEqual([true]);
  expect(() => dir.change(parent.id, one.id, "remove", one.revision)).toThrow();
});
test("a local path stays on its device and can never be shared", async () => {
  const { dir, parent, field, store } = await setup();
  const device = dir.bind("/private/example");
  expect(() => dir.attach(parent, field, device, "inherited")).toThrow();
  dir.attach(parent, field, device, "private");
  expect(JSON.stringify(store.pending("firm", 100))).not.toContain("/private/example");
  expect(device.kind === "device" && dir.path(device)).toBe("/private/example");
});

test("renaming a local parent keeps its child links and replacing a path cannot hijack them", async () => {
  const { dir, parent, field, store } = await setup();
  const root = await mkdtemp(join(tmpdir(), "record-identity-"));
  const old = join(root, "Before"), next = join(root, "After");
  try {
    await mkdir(join(old, "Case"), { recursive: true });
    const target = await captureDrive(dir, join(old, "Case"), { storageId: "cabinet", path: "Before/Case" });
    if (target.kind !== "device") throw Error("Expected a private local folder");
    const link = dir.attach(parent, field, target, "private");
    await rename(old, next);
    await moveDeviceFolders(store, old, next);
    await mkdir(join(old, "Case"), { recursive: true });
    expect(await dir.verifiedPath(target)).toBe(join(next, "Case"));
    expect(dir.location(target)).toEqual({ storageId: "cabinet", path: "After/Case" });
    expect(dir.attach(parent, field, await captureDrive(dir, join(next, "Case")), "private").id).toBe(link.id);
    expect(await captureDrive(dir, join(old, "Case"))).not.toEqual(target);
    await rename(join(next, "Case"), join(next, "Moved outside Files"));
    await mkdir(join(next, "Case"));
    expect(await dir.verifiedPath(target)).toBeUndefined();
    expect(JSON.stringify(store.pending("firm", 100))).not.toContain(root);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a network folder follows a record across different mount points without publishing a device path", async () => {
  const { dir, other, parent, field, store } = await setup();
  const root = await mkdtemp(join(tmpdir(), "record-mount-"));
  const share = { server: "files.test", share: "Team", path: "" };
  const path = join(root, "Anna", "Cases");
  const elsewhere = join(root, "Ben", "Cases");
  const spies = [
    spyOn(locations, "folderLocation").mockImplementation(async path => ({ kind: "network" as const, ...share, path: path.endsWith("Legacy") ? "Legacy" : "Cases", volume: "Anna" })),
    spyOn(locations, "networkMounts").mockResolvedValue([{ root: join(root, "Ben"), volume: "Ben", share }]),
    spyOn(clouds, "cloudRoots").mockResolvedValue([]),
  ];
  try {
    await mkdir(elsewhere, { recursive: true });
    const target = await captureDrive(dir, path);
    const link = dir.attach(parent, field, target, dir.visibility(parent, target));
    expect(link.values.visibility).toBe("inherited");
    expect(JSON.stringify(store.pending("firm", 100))).not.toContain(root);
    expect((await resolveDrive(dir, target))?.path).toBe(path);
    const [remote] = other.onPage("disk:team", ["device:" + elsewhere]);
    expect(remote.parent.id).toBe(parent.id);
    expect((await resolveDrive(other, remote.locator))?.path).toBe(elsewhere);
    expect(dir.attach(parent, field, await captureDrive(dir, path), "inherited").id).toBe(link.id);

    const legacy = dir.bind(join(root, "Legacy"));
    const old = dir.attach(parent, field, legacy, "private");
    const updated = await captureDrive(dir, join(root, "Legacy"));
    expect(dir.attach(parent, field, updated, "inherited").id).toBe(old.id);
    expect(dir.list(parent.id).find(item => item.link.id === old.id)?.link.values.visibility).toBe("private");
  } finally {
    for (const spy of spies) spy.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test("a sync folder needs a matching marker on another account and preserves existing storage badges", async () => {
  const { dir, other, parent, field } = await setup();
  const root = await mkdtemp(join(tmpdir(), "record-sync-"));
  const path = join(root, "Cases");
  const service = "Nextcloud";
  const spies = [
    spyOn(locations, "folderLocation").mockResolvedValue({ kind: "cloud", service, path: "Cases" }),
    spyOn(locations, "networkMounts").mockResolvedValue([]),
    spyOn(clouds, "cloudRoots").mockResolvedValue([{ service, root }]),
  ];
  try {
    await mkdir(path);
    const target = await captureDrive(dir, path);
    if (target.kind !== "storage" || !target.id) throw new Error("Missing portable reference");
    const link = dir.attach(parent, field, target, "private");
    expect(other.list(parent.id)).toHaveLength(0);
    expect(await folderMarker(path)).toEqual([]);
    dir.change(parent.id, link.id, "inherited", link.revision);
    const remote = other.list(parent.id)[0].locator;
    expect(await resolveDrive(other, remote)).toBeUndefined();
    const record = { directoryId: "firm", objectId: "clients" as const, recordId: crypto.randomUUID() };
    await writeRecordMarker(path, record);
    await markRecordDrive(dir, target);
    const marker = await readFile(join(path, FOLDER_MARKER), "utf8");
    expect(JSON.parse(marker).record).toEqual(record);
    expect(marker).not.toContain(parent.id);
    expect(marker).not.toContain(root);
    await writeRecordMarker(path, null);
    expect(await folderMarker(path)).toEqual([target.id]);
    expect((await resolveDrive(other, remote))?.path).toBe(path);
  } finally {
    for (const spy of spies) spy.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

import { folderName, previewDraftMatter, provision, type FilingStorage } from "./folder-provision.js";
import { BackOfficeObjectSchema, FolderFieldSchema, type FolderLocator } from "./schema.js";
function provider() {
  const calls: string[] = [];
  const paths = new Map<string, { storageId: string; path: string }>();
  const storage: FilingStorage = {
    async locate(item) {
      return paths.get(JSON.stringify(item));
    },
    async create(base, name) {
      const path = [base.path, name].filter(Boolean).join("/");
      calls.push(base.storageId + "/" + path);
      const ref: FolderLocator = base.storageId === "firm" ? locator() : { kind: "storage", storageId: "team:" + base.storageId, fingerprint: "d".repeat(64), path };
      paths.set(JSON.stringify(ref), { storageId: base.storageId, path });
      return { storageId: base.storageId, path, locator: ref };
    },
  };
  return { storage, calls, paths };
}
for (const [layout, expected] of [
  ["client-matter", ["cases/Root/ABC", "cases/Root/ABC/2026 42 - Lease"]],
  ["matter-client", ["cases/Root/2026 42 - Lease", "cases/Root/2026 42 - Lease/ABC"]],
  ["project-client-matter", ["cases/Root/Team", "cases/Root/Team/ABC", "cases/Root/Team/ABC/2026 42 - Lease"]],
  ["separate", ["firm/ABC", "cases/Root/2026 42 - Lease"]],
] as const)
  test("filing hierarchy, retries and reuse: " + layout, async () => {
    const { store, dir, field } = await setup();
    const client = store.saveRecord("firm", owner, { objectId: "clients", revision: 0, values: { name: "ABC" } });
    const matter = store.saveRecord("firm", owner, {
      objectId: "matters",
      revision: 0,
      values: { name: "Lease", fileNumber: "2026/42", clients: [client.id] },
    });
    const { storage, calls } = provider();
    const spec = { ...field, storageId: "cases", root: "Root", layout };
    const plan = await provision(dir, storage, matter, spec, { action: "preview", projectName: "Team" });
    expect(plan?.locations.map(place => place.storageId + "/" + place.path)).toEqual([...expected]);
    expect(plan?.locations[plan.targetIndex]?.path.split("/").at(-1)).toBe("2026 42 - Lease");
    expect(calls).toEqual([]);
    expect(dir.list(client.id)).toHaveLength(0);
    expect(dir.list(matter.id)).toHaveLength(0);
    await expect(provision(dir, storage, matter, { ...spec, root: "Changed" },
      { projectName: "Team", expectedPlan: plan?.token })).rejects.toThrow("location changed");
    expect(calls).toEqual([]);
    await provision(dir, storage, matter, spec, { projectName: "Team", expectedPlan: plan?.token });
    await provision(dir, storage, matter, spec, { projectName: "Team" });
    expect(calls).toEqual([...expected]);
    expect(dir.list(matter.id)).toHaveLength(1);
    expect(dir.list(client.id)).toHaveLength(1);
    expect(dir.list(client.id)[0].link.values.visibility).toBe("inherited");
    expect(dir.list(matter.id)[0].link.values.visibility).toBe("inherited");
    expect(folderName("{client.name} - {name}", matter, client)).toBe("ABC - Lease");
  });
test("a private matter reuses an existing shared client folder without changing its visibility", async () => {
  const { store, dir, field } = await setup();
  const client = store.saveRecord("firm", owner, { objectId: "clients", revision: 0, values: { name: "ABC" } });
  const matter = store.saveRecord("firm", owner, { objectId: "matters", revision: 0, values: { name: "Appeal", clients: [client.id] } });
  const { storage, calls } = provider();
  await provision(dir, storage, client, dir.field(client), { visibility: "inherited" });
  const plan = await provision(dir, storage, matter, field, { action: "preview", visibility: "private" });
  expect(plan?.locations).toEqual([{ storageId: "firm", path: "ABC/Appeal" }]);
  expect(calls).toEqual(["firm/ABC"]);
  await provision(dir, storage, matter, field, { visibility: "private" });
  expect(calls).toEqual(["firm/ABC", "firm/ABC/Appeal"]);
  expect(dir.list(client.id).map(item => item.link.values.visibility)).toEqual(["inherited"]);
  expect(dir.list(matter.id).map(item => item.link.values.visibility)).toEqual(["private"]);
});

test("automatic filing reuses a private client and keeps the nested matter private", async () => {
  const { store, dir, field } = await setup();
  const client = store.saveRecord("firm", owner, { objectId: "clients", revision: 0, values: { name: "ABC" } });
  const matter = store.saveRecord("firm", owner, { objectId: "matters", revision: 0, values: { name: "Appeal", clients: [client.id] } });
  const { storage, calls } = provider();
  await provision(dir, storage, client, dir.field(client), { visibility: "private" });
  await provision(dir, storage, matter, field, {});
  await provision(dir, storage, matter, field, {});
  expect(calls).toEqual(["firm/ABC", "firm/ABC/Appeal"]);
  expect(dir.list(client.id)[0].link.values.visibility).toBe("private");
  expect(dir.list(matter.id)[0].link.values.visibility).toBe("private");
});

test("only organization connections can publish a DMS link", async () => {
  const { dir, parent, field } = await setup();
  const personal: FolderLocator = { kind: "storage", storageId: "sharepoint", fingerprint: "a".repeat(64), path: "Cases" };
  expect(dir.visibility(parent, personal)).toBe("private");
  expect(dir.visibility(parent, { ...personal, storageId: "team:" + crypto.randomUUID() })).toBe("inherited");
  const link = dir.attach(parent, field, personal, "private");
  expect(() => dir.change(parent.id, link.id, "inherited", link.revision)).toThrow();
});

test("private client placement cannot be used for a shared matter and ambiguous clients need a choice", async () => {
  const { store, dir, field } = await setup();
  const clients = ["One", "Two"].map((name) => store.saveRecord("firm", owner, { objectId: "clients", revision: 0, values: { name } }));
  const matter = store.saveRecord("firm", owner, {
    objectId: "matters",
    revision: 0,
    values: { name: "Case", clients: clients.map((c) => c.id) },
  });
  dir.attach(clients[0], dir.field(clients[0]), locator(), "private");
  const { storage, calls } = provider();
  await expect(provision(dir, storage, matter, field, {})).rejects.toThrow("filing client");
  expect(calls).toEqual([]);
  await provision(dir, storage, matter, field, { clientId: clients[0].id, visibility: "inherited" });
  expect(calls).toEqual(["firm/One", "firm/One/Case"]);
});
test("custom records and two independent folder fields keep their own cardinality", async () => {
  const { store } = await setup();
  const model = store.model("local");
  const object = BackOfficeObjectSchema.parse({
    id: "offices",
    label: "Office",
    plural: "Offices",
    fields: [{ id: "name", label: "Name", type: "text", required: true }],
    folderFields: [
      FolderFieldSchema.parse({ id: "cases", label: "Cases", multiple: false }),
      FolderFieldSchema.parse({ id: "bills", label: "Bills" }),
    ],
  });
  store.saveModel("local", owner, { ...model, objects: [...model.objects, object] }, model.revision);
  const office = store.saveRecord("local", owner, { objectId: "offices", revision: 0, values: { name: "Vienna" } });
  const dir = new FolderDirectory(store, "local", owner);
  const target = locator();
  dir.attach(office, dir.field(office, "cases"), target, "inherited");
  expect(() => dir.attach(office, dir.field(office, "cases"), locator(), "inherited")).toThrow("Remove");
  dir.attach(office, dir.field(office, "bills"), target, "inherited");
  expect(dir.reverse(target)).toHaveLength(2);
  expect(dir.list(office.id, "bills")).toHaveLength(1);
});
test("same folder, two private owners, no accidental sharing", async () => {
  const { dir, other, field, parent } = await setup();
  const target = locator();
  dir.attach(parent, field, target, "private");
  other.attach(parent, field, target, "private");
  expect(dir.reverse(target).map((item) => item.link.ownerId)).toEqual(["anna"]);
  expect(other.reverse(target).map((item) => item.link.ownerId)).toEqual(["ben"]);
});

test("a viewer may save a private reference but cannot publish it or change a shared one", async () => {
  const { store, dir, other, field } = await setup();
  const matter = store.saveRecord(
    "firm",
    owner,
    { objectId: "matters", revision: 0, values: { name: "View only" } },
    undefined,
    undefined,
    { sharing: { entries: [{ kind: "user", id: "ben", role: "view" }], follows: false } },
  );
  const inherited = dir.attach(matter, field, locator(), "inherited");
  expect(other.canShare(matter)).toBe(false);
  expect(other.visibility(matter, locator())).toBe("private");
  const own = other.attach(matter, field, locator(), "private");
  expect(() => other.change(matter.id, own.id, "inherited", own.revision)).toThrow("view-only");
  expect(() => other.change(matter.id, inherited.id, "remove", inherited.revision)).toThrow("view-only");
  expect(dir.list(matter.id).map((item) => item.link.id)).toEqual([inherited.id]);
});

test("draft filing previews use the saved layout and leave no folders or records", async () => {
  const { dir, store } = await setup();
  const { storage, calls } = provider();
  const recordId = crypto.randomUUID(), clientId = crypto.randomUUID();
  const plan = await previewDraftMatter(dir, storage, {
    action: "preview", directoryId: "firm", expectedUserId: owner.userId,
    recordId, clientId, draftMatter: { name: "Lease", client: { id: clientId, name: "ABC" } },
  });
  expect(plan.locations[plan.targetIndex]?.path).toBe("ABC/Lease");
  expect(calls).toEqual([]);
  expect(store.raw("firm", recordId)).toBeFalsy();
  expect(store.raw("firm", clientId)).toBeFalsy();
  store.saveRecord("firm", owner, { id: clientId, create: true, objectId: "clients", revision: 0, values: { name: "ABC" } });
  const matter = store.saveRecord("firm", owner, {
    id: recordId, create: true, objectId: "matters", revision: 0, values: { name: "Lease", clients: [clientId] },
  });
  await provision(dir, storage, matter, dir.field(matter), { action: "provision", expectedPlan: plan.token });
  expect(calls).toEqual(["firm/ABC", "firm/ABC/Lease"]);
  const second = await previewDraftMatter(dir, storage, {
    action: "preview", directoryId: "firm", expectedUserId: owner.userId, recordId: crypto.randomUUID(),
    clientId, draftMatter: { name: "Appeal" },
  });
  expect(second.locations).toMatchObject([{ storageId: "firm", path: "ABC/Appeal" }]);
  expect(calls).toHaveLength(2);
  await expect(previewDraftMatter(dir, storage, {
    action: "preview", directoryId: "firm", expectedUserId: owner.userId, recordId: crypto.randomUUID(),
    clientId: matter.id, draftMatter: { name: "Wrong object" },
  })).rejects.toThrow("Choose a client");
});

test("a chosen location inside new folders plans and creates each of them in order", async () => {
  const { dir, store } = await setup();
  const { storage, calls } = provider();
  const existing = new Set(["Clients"]);
  const create = storage.create;
  storage.create = async (base, name) => {
    const made = await create(base, name);
    existing.add(made.path);
    return made;
  };
  storage.lookup = async ({ path }) => {
    const parent = path.split("/").slice(0, -1).join("/");
    if (parent && !existing.has(parent)) throw new Error("Looked inside a missing folder: " + path);
    return existing.has(path) ? { kind: "folder", name: path.split("/").at(-1) ?? path, path, size: null, modifiedAt: null } : null;
  };
  const client = store.saveRecord("firm", owner, { objectId: "clients", revision: 0, values: { name: "ABC" } });
  const matter = store.saveRecord("firm", owner, { objectId: "matters", revision: 0, values: { name: "Lease", clients: [client.id] } });
  const field = dir.field(matter);
  const destination = { storageId: "firm", path: "Clients/New A/New B/Lease" };
  const plan = await provision(dir, storage, matter, field, { action: "preview", destination });
  expect(plan?.status).toBe("new");
  expect(plan?.locations.map(place => place.path)).toEqual(["Clients/New A", "Clients/New A/New B", "Clients/New A/New B/Lease"]);
  expect(plan?.locations[plan.targetIndex]?.path).toBe(destination.path);
  expect(plan?.pendingParents).toEqual(["Clients/New A", "Clients/New A/New B"]);
  await provision(dir, storage, matter, field, { action: "provision", destination, expectedPlan: plan?.token });
  expect(calls).toEqual(["firm/Clients/New A", "firm/Clients/New A/New B", "firm/Clients/New A/New B/Lease"]);
  expect(dir.list(matter.id)).toHaveLength(1);
  expect(dir.list(client.id)).toHaveLength(0);

  // Inside the client folder this filing plans, the client folder keeps its link.
  const other = store.saveRecord("firm", owner, { objectId: "clients", revision: 0, values: { name: "Forest" } });
  const appeal = store.saveRecord("firm", owner, { objectId: "matters", revision: 0, values: { name: "Appeal", clients: [other.id] } });
  const inside = { storageId: "firm", path: "Forest/2026/Appeal" };
  const nested = await provision(dir, storage, appeal, field, { action: "preview", destination: inside });
  expect(nested?.locations.map(place => place.path)).toEqual(["Forest", "Forest/2026", "Forest/2026/Appeal"]);
  expect(nested?.pendingParents).toEqual(["Forest", "Forest/2026"]);
  await provision(dir, storage, appeal, field, { action: "provision", destination: inside, expectedPlan: nested?.token });
  expect(calls.slice(3)).toEqual(["firm/Forest", "firm/Forest/2026", "firm/Forest/2026/Appeal"]);
  expect(dir.list(other.id)).toHaveLength(1);
  expect(dir.list(appeal.id)).toHaveLength(1);
});
