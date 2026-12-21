import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { matterProjectId } from "./back-office/matter-projects.js";
import { BackOfficeFieldSchema, BackOfficeModelSchema, BackOfficeRecordSchema } from "./back-office/schema.js";
import { projectFieldsSchema } from "./project-schema.js";
import { startServer } from "./server.js";

const records = z.array(BackOfficeRecordSchema);
const context = z.object({ directoryId: z.string(), clients: records, matters: records });
const details = z.object({ fields: projectFieldsSchema });
const payload = (client: string | null, matter: string | null) => ({
  name: "Riverside", preset: "starter", folderMode: "default", templateLanguage: "de", firstProjectRecords: { client, matter },
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "lw-first-project-links-"));
  const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE };
  process.env.LEGALWORK_DATA_DIR = join(root, "data");
  process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  const projectsDirectory = join(root, "projects");
  const config = backOfficeTestConfig(root, { projectsDirectory, authorizedRoots: [root] });
  const server = await startServer(config);
  const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
    fetch(`http://127.0.0.1:${server.port}${path}`, {
      method, headers: { authorization: "Bearer fixture", "x-legalwork-host-token": "host", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const create = async (client: string | null, matter: string | null) => {
    const response = await request("/workspaces/local", payload(client, matter));
    const data = await response.json();
    expect(response.status).toBe(201);
    const id = z.object({ activeId: z.string() }).parse(data).activeId;
    const project = details.parse(await (await request(`/workspace/${id}/project`)).json());
    const links = context.parse(await (await request(`/workspace/${id}/back-office/context`)).json());
    return { id, ...project, ...links };
  };
  const recordsOf = async (objectId: string) => z.object({ records }).parse(await (await request("/back-office/query", { objectId })).json()).records;
  const directory = async () => ({
    ...z.object({ model: BackOfficeModelSchema }).parse(await (await request("/back-office")).json()),
    records: [...await recordsOf("clients"), ...await recordsOf("matters")],
  });
  return { request, create, directory, recordsOf, projectsDirectory, close: async () => {
    await server.stop();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  } };
}

test("onboarding links both live Back Office records and keeps matters scoped to their client", async () => {
  const { create, request, directory, close, projectsDirectory } = await fixture();
  try {
    const first = await create("Northbank Studio", "Lease renewal");
    expect(first.clients).toHaveLength(1);
    expect(first.matters).toHaveLength(1);
    const client = first.clients[0], matter = first.matters[0];
    expect(client.values).toEqual({ name: "Northbank Studio" });
    expect(matter.values).toEqual({ name: "Lease renewal", clients: [client.id] });
    expect(first.fields).toHaveLength(2);
    expect(first.fields.filter(field => field.type === "backoffice" && field.quickAction).map(field => field.id)).toEqual(["matter"]);
    for (const record of [client, matter]) {
      expect(first.fields).toContainEqual(expect.objectContaining({
        type: "backoffice", objectId: record.objectId,
        value: { directoryId: first.directoryId, recordIds: [record.id] },
      }));
    }
    expect(JSON.stringify(first.fields)).not.toContain("Northbank Studio");
    expect(JSON.stringify(first.fields)).not.toContain("Lease renewal");
    const again = await create(" NORTHBANK  Studio ", "lease renewal");
    expect(again.fields).toEqual(first.fields);
    expect((await directory()).records).toHaveLength(2);
    const other = await create("Willow", "Lease renewal");
    expect(other.matters[0].id).not.toBe(matter.id);
    expect(other.matters[0].values.clients).toEqual([other.clients[0].id]);
    expect((await create("Willow", "Lease renewal")).fields).toEqual(other.fields);
    const folders = await readdir(projectsDirectory);
    const ambiguous = await request("/workspaces/local", payload(null, "Lease renewal"));
    expect(ambiguous.status).toBe(409);
    expect(await ambiguous.json()).toMatchObject({ code: "first_project_ambiguous" });
    expect(await readdir(projectsDirectory)).toEqual(folders);
    expect((await directory()).records).toHaveLength(4);
    // Renaming in Back Office immediately changes what both projects resolve.
    expect((await request("/back-office/records", {
      id: client.id, revision: client.revision, objectId: "clients", values: { name: "Northbank Ltd" },
    })).status).toBe(200);
    for (const id of [first.id, again.id]) {
      const current = context.parse(await (await request(`/workspace/${id}/back-office/context`)).json());
      expect(current.clients[0].values.name).toBe("Northbank Ltd");
    }
  } finally { await close(); }
}, 30000);

test("onboarding uses a new matter's automatic project only when it creates that matter", async () => {
  const { request, create, recordsOf, close } = await fixture();
  try {
    const path = "/back-office/objects/matters/access-rule";
    const { revision } = z.object({ revision: z.number() }).parse(await (await request(path)).json());
    expect((await request(path, { revision, createProjects: true }, "PUT")).status).toBe(200);
    const first = await create("Northbank Studio", "Lease renewal");
    const matter = first.matters[0];
    expect(await recordsOf("projects")).toMatchObject([{
      id: matterProjectId(matter.id), values: { name: "Riverside", matters: [matter.id] },
    }]);
    const next = await create("Northbank Studio", "Lease renewal");
    expect(next.matters[0].id).toBe(matter.id);
    expect(await recordsOf("projects")).toHaveLength(2);
  } finally { await close(); }
}, 30000);

test("optional names create only the selected records and a project alone creates none", async () => {
  const { create, directory, request, close } = await fixture();
  try {
    expect((await create(null, null)).fields).toEqual([]);
    expect((await directory()).records).toEqual([]);
    const client = await create("Willow", null);
    expect(client.clients.map(row => row.values.name)).toEqual(["Willow"]);
    expect(client.matters).toEqual([]);
    const matter = await create(null, "Standalone");
    expect(matter.matters.map(row => row.values.name)).toEqual(["Standalone"]);
    expect(matter.clients).toEqual([]);
    expect((await directory()).records).toHaveLength(2);
    const input = payload("Extra", "New");
    expect((await request("/workspaces/projects", input)).status).toBe(400);
    expect((await request("/workspaces/local", { ...input, projectFields: [] })).status).toBe(400);
    expect((await request("/workspaces/local", { ...input, firstProjectRecords: { ...input.firstProjectRecords, prompt: "Extra" } })).status).toBe(400);
    expect((await directory()).records).toHaveLength(2);
  } finally { await close(); }
}, 30000);

test("a required matter field rolls back client creation and releases the new folder", async () => {
  const { request, directory, projectsDirectory, close } = await fixture();
  try {
    const { model } = await directory();
    const matters = model.objects.find(object => object.id === "matters");
    if (!matters) throw new Error("Missing matter object");
    matters.fields.push(BackOfficeFieldSchema.parse({ id: "region", label: "Region", type: "text", required: true }));
    expect((await request("/back-office/model", { model, revision: model.revision }, "PUT")).status).toBe(200);
    const before = await readdir(projectsDirectory).catch(() => []);
    const failed = await request("/workspaces/local", payload("Rollback", "Lease renewal"));
    expect(failed.status).toBe(400);
    expect(await failed.json()).toMatchObject({ code: "back_office_value" });
    expect((await directory()).records).toEqual([]);
    expect(await readdir(projectsDirectory)).toEqual(before);
  } finally { await close(); }
}, 30000);
