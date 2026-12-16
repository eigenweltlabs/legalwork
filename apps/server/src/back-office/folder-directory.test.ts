import { afterEach, expect, test } from "bun:test";
import { openSqlite } from "../runtime-db.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { BackOfficeStore } from "./store.js";
import { FolderDirectory } from "./folder-directory.js";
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

import { folderName, provision, type FilingStorage } from "./folder-provision.js";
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
      const ref: FolderLocator = { kind: "storage", storageId: base.storageId, fingerprint: "d".repeat(64), path };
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
    for (let i = 0; i < 2; i++)
      await provision(dir, storage, matter, { ...field, storageId: "cases", root: "Root", layout }, { projectName: "Team" });
    expect(calls).toEqual([...expected]);
    expect(dir.list(matter.id)).toHaveLength(1);
    expect(dir.list(client.id)).toHaveLength(1);
    expect(dir.list(client.id)[0].link.values.visibility).toBe("private");
    expect(dir.list(matter.id)[0].link.values.visibility).toBe("private");
    expect(folderName("{client.name} - {name}", matter, client)).toBe("ABC - Lease");
  });
test("a private matter reuses an existing shared client folder without changing its visibility", async () => {
  const { store, dir, field } = await setup();
  const client = store.saveRecord("firm", owner, { objectId: "clients", revision: 0, values: { name: "ABC" } });
  const matter = store.saveRecord("firm", owner, { objectId: "matters", revision: 0, values: { name: "Appeal", clients: [client.id] } });
  const { storage, calls } = provider();
  await provision(dir, storage, client, dir.field(client), { visibility: "inherited" });
  await provision(dir, storage, matter, field, {});
  expect(calls).toEqual(["firm/ABC", "firm/ABC/Appeal"]);
  expect(dir.list(client.id).map(item => item.link.values.visibility)).toEqual(["inherited"]);
  expect(dir.list(matter.id).map(item => item.link.values.visibility)).toEqual(["private"]);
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
  const own = other.attach(matter, field, locator(), "private");
  expect(() => other.change(matter.id, own.id, "inherited", own.revision)).toThrow("view-only");
  expect(() => other.change(matter.id, inherited.id, "remove", inherited.revision)).toThrow("view-only");
  expect(dir.list(matter.id).map((item) => item.link.id)).toEqual([inherited.id]);
});
