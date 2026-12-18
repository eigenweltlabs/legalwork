import { expect, test } from "bun:test";
import { projectLinkFields } from "./project-schema.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { BackOfficeModelSchema, BackOfficeRecordSchema } from "./back-office/schema.js";
import { startServer } from "./server.js";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { nativePluginTools } from "./opencode-plugins/native-plugin-test-support.js";
import ProjectTools from "./opencode-plugins/legalwork-project-tools.js";
import { matterProjectId } from "./back-office/matter-projects.js";
import { taskStore } from "./task-store.js";
import { calendarStore } from "./calendar/store.js";

const stateSchema = z.object({ directoryId: z.string(), model: BackOfficeModelSchema });
const linkedSchema = z.object({ projects: z.array(z.object({ id: z.string(), name: z.string(), workspaceId: z.string().nullable() })) });

test("a matter lists its projects, a project's record is only edited in Back Office, and the agent reads the project's record and matters", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-project-records-e2e-"));
  const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE, LEGALWORK_SERVER_URL: process.env.LEGALWORK_SERVER_URL, LEGALWORK_SERVER_TOKEN: process.env.LEGALWORK_SERVER_TOKEN };
  process.env.LEGALWORK_DATA_DIR = join(root, "data"); process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  const config = backOfficeTestConfig(root, { token: "owner", projectsDirectory: join(root, "projects"), corsOrigins: ["*"], authorizedRoots: [root] });
  const server = await startServer(config), url = `http://127.0.0.1:${server.port}`;
  const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => fetch(`${url}${path}`, { method, headers: { authorization: "Bearer owner", "x-legalwork-host-token": "host", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = async (response: Response) => { expect(response.status, await response.clone().text()).toBeLessThan(300); return response.json(); };
  const save = async (body: Record<string, unknown>) => BackOfficeRecordSchema.parse(z.object({ record: z.unknown() }).parse(await json(await request("/back-office/records", body))).record);
  process.env.LEGALWORK_SERVER_URL = url; process.env.LEGALWORK_SERVER_TOKEN = "owner";
  let plugin: Awaited<ReturnType<typeof nativePluginTools>> | undefined;
  try {
    const client = await save({ objectId: "clients", revision: 0, values: { name: "Acme AG" } });
    const matter = await save({ objectId: "matters", revision: 0, values: { name: "Acme ./. Beta", fileNumber: "12/2026", clients: [client.id] } });
    const { directoryId } = stateSchema.parse(await json(await request("/back-office")));
    const created = z.object({ activeId: z.string() }).parse(await json(await request("/workspaces/projects", { name: "Kündigung", projectFields: projectLinkFields() })));
    const path = `/workspace/${created.activeId}/project`;
    const details = z.object({ revision: z.number(), projectId: z.string() }).parse(await json(await request(path)));
    await json(await request(`${path}/metadata`, { revision: details.revision, values: { matter: { directoryId, recordIds: [matter.id] } } }, "PATCH"));

    // Project folder connections have their own write path. Preview also works before connecting storage.
    const folders = (body: Record<string, unknown>) => request(`/workspace/${created.activeId}/storage/folder-fields`, {
      directoryId, expectedUserId: "local", recordId: details.projectId, fieldId: "folders", ...body,
    });
    const originalFolders = await json(await folders({ action: "list" }));
    expect(await json(await folders({ action: "preview" }))).toMatchObject({
      preview: { status: "unavailable", locations: [{ storageId: "firm", path: "Kündigung" }] },
    });
    expect(await (await folders({ action: "provision", expectedPlan: "0".repeat(64) })).json()).toMatchObject({ code: "legal_storage_unavailable" });
    expect(await json(await folders({ action: "list" }))).toEqual(originalFolders);

    // The matter's record page lists the project, with the project on this computer.
    expect(linkedSchema.parse(await json(await request(`/back-office/linked-projects/${matter.id}`))).projects)
      .toEqual([{ id: details.projectId, name: "Kündigung", workspaceId: created.activeId }]);
    expect(linkedSchema.parse(await json(await request(`/back-office/linked-projects/${client.id}`))).projects).toEqual([]);
    expect(linkedSchema.parse(await json(await request(`/back-office/linked-projects/${details.projectId}`))).projects.map(project => project.workspaceId)).toEqual([created.activeId]);

    // In Back Office a project's record is edited, never created, archived or restored on its own.
    const record = BackOfficeRecordSchema.parse(z.object({ records: z.array(z.unknown()) }).parse(await json(await request("/back-office/query", { objectId: "projects" }))).records[0]);
    for (const body of [
      { objectId: "projects", revision: 0, values: { name: "Without a project" } },
      { id: crypto.randomUUID(), create: true, objectId: "projects", revision: 0, values: { name: "Without a project" } },
      { id: record.id, objectId: "projects", revision: record.revision, values: {}, archived: true },
    ]) expect(z.object({ code: z.string() }).parse(await (await request("/back-office/records", body)).json()).code, JSON.stringify(body)).toBe("back_office_project_record");
    expect((await request("/back-office/records/batch", { directoryId, records: [{ id: crypto.randomUUID(), objectId: "projects", values: { name: "Imported" } }] })).status).toBe(400);
    const renamed = await save({ id: record.id, objectId: "projects", revision: record.revision, values: { name: "Kündigung Müller" } });
    expect(renamed.values.name).toBe("Kündigung Müller");

    // A field the firm adds to the projects type is the record's; the agent sees it with the record and its matters.
    const state = stateSchema.parse(await json(await request("/back-office")));
    const model = { ...state.model, objects: state.model.objects.map(object => object.id === "projects"
      ? { ...object, fields: [...object.fields, { id: "caseNumber", label: "Court case number", type: "text" }] } : object) };
    await json(await request("/back-office/model", { revision: state.model.revision, model }, "PUT"));
    await save({ id: record.id, objectId: "projects", revision: renamed.revision, values: { caseNumber: "3 O 12/26" } });
    const workspace = config.workspaces.find(workspace => workspace.id === created.activeId);
    if (!workspace) throw new Error("The project is registered.");
    plugin = await nativePluginTools(ProjectTools, { directory: workspace.path });
    const setup = z.object({ record: z.object({ url: z.string() }).passthrough() }).parse(JSON.parse(await plugin.tool.legalwork_project_get_details.execute({})));
    expect(setup.record).toMatchObject({ id: details.projectId, objectId: "projects", values: { matters: [matter.id], caseNumber: "3 O 12/26" } });
    const context = z.object({ project: BackOfficeRecordSchema.nullable(), matters: z.array(BackOfficeRecordSchema), clients: z.array(BackOfficeRecordSchema) })
      .parse(JSON.parse(await plugin.tool.legalwork_project_back_office_context.execute({})));
    expect(context.project?.id).toBe(details.projectId);
    expect(context.matters.map(row => row.id)).toEqual([matter.id]);
    expect(context.clients.map(row => row.id)).toEqual([client.id]);

    // A new project takes values for fields of the type: its record holds them.
    const filled = z.object({ activeId: z.string() }).parse(await json(await request("/workspaces/projects", { name: "Mahnung",
      projectFields: [{ id: "caseNumber", label: "Court case number", labelSource: "custom", type: "text", value: "5 C 3/27" }] })));
    const filledDetails = z.object({ projectId: z.string() }).parse(await json(await request(`/workspace/${filled.activeId}/project`)));
    const projects = async () => z.object({ records: z.array(BackOfficeRecordSchema) }).parse(await json(await request("/back-office/query", { objectId: "projects" }))).records;
    expect((await projects()).find(row => row.id === filledDetails.projectId)?.values).toEqual({ name: "Mahnung", caseNumber: "5 C 3/27" });
    // A detail the type has no field for is refused: it would live only in project.json, where nothing shows it.
    const refused = await request("/workspaces/projects", { name: "Mahnung 2",
      projectFields: [{ id: "dunning_level", label: "Dunning level", labelSource: "custom", type: "number", value: 2 }] });
    expect(refused.status).toBe(400);
    expect(z.object({ code: z.string() }).parse(await refused.json()).code).toBe("project_field_outside_type");
    expect((await projects()).some(row => row.values.name === "Mahnung 2")).toBe(false);
  } finally {
    await plugin?.close(); await server.stop();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("a new matter can open its automatic project without loading its tasks or deadlines", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-matter-projects-e2e-"));
  const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE };
  process.env.LEGALWORK_DATA_DIR = join(root, "data"); process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  const config = backOfficeTestConfig(root, { token: "owner", projectsDirectory: join(root, "projects"), corsOrigins: ["*"], authorizedRoots: [root] });
  const server = await startServer(config), url = `http://127.0.0.1:${server.port}`;
  const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => fetch(`${url}${path}`, { method, headers: { authorization: "Bearer owner", "x-legalwork-host-token": "host", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = async (response: Response) => { expect(response.status, await response.clone().text()).toBeLessThan(300); return response.json(); };
  const save = async (body: Record<string, unknown>) => BackOfficeRecordSchema.parse(z.object({ record: z.unknown() }).parse(await json(await request("/back-office/records", body))).record);
  const projects = async () => z.object({ records: z.array(BackOfficeRecordSchema) }).parse(await json(await request("/back-office/query", { objectId: "projects" }))).records;
  const linked = z.strictObject({ projects: z.array(z.object({ id: z.string(), name: z.string(), workspaceId: z.string().nullable(), canOpen: z.boolean() })) });
  try {
    // Off: a matter gets no project.
    const before = await save({ objectId: "matters", revision: 0, values: { name: "Ohne Projekt" } });
    expect(await projects()).toEqual([]);
    const rule = z.object({ revision: z.number(), createProjects: z.boolean(), canChange: z.boolean() });
    const off = rule.parse(await json(await request("/back-office/objects/matters/access-rule")));
    expect(off).toMatchObject({ createProjects: false, canChange: true });
    expect(rule.parse(await json(await request("/back-office/objects/matters/access-rule", { revision: off.revision, createProjects: true }, "PUT"))).createProjects).toBe(true);
    expect(await projects()).toEqual([]);

    // On: each new matter, saved alone or imported in one request, gets one, however often it is saved; it takes the matter's new name.
    const matter = await save({ objectId: "matters", revision: 0, values: { name: "Acme ./. Beta" } });
    await save({ id: matter.id, objectId: "matters", revision: matter.revision, values: { name: "Acme ./. Beta GmbH" } });
    const { directoryId } = z.object({ directoryId: z.string() }).parse(await json(await request("/back-office")));
    const imported = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    await json(await request("/back-office/records/batch", { directoryId, records: imported.map((id, index) => ({ id, objectId: "matters", values: { name: `Import ${index}` } })) }));
    const made = await projects();
    expect(made.map(row => row.id).sort()).toEqual([matter.id, ...imported].map(matterProjectId).sort());
    expect(made.find(row => row.id === matterProjectId(matter.id))).toMatchObject({
      values: { name: "Acme ./. Beta GmbH", matters: [matter.id], projectType: "Legal Matter" }, sharing: { entries: [], follows: true } });
    expect(linked.parse(await json(await request(`/back-office/linked-projects/${before.id}`))).projects).toEqual([]);

    // Creating a matter in New project reuses its automatic project, even without any selected folders.
    const fromDialog = imported[0];
    const created = z.object({ activeId: z.string() }).parse(await json(await request("/workspaces/local", {
      name: "Custom project name", folderMode: "default", useMatterProject: true,
      matters: { directoryId, recordIds: [fromDialog] },
    })));
    expect((await projects()).filter(row => Array.isArray(row.values.matters) && row.values.matters.some(id => id === fromDialog))).toMatchObject([{
      id: matterProjectId(fromDialog), values: { name: "Custom project name", matters: [fromDialog] }, sharing: { follows: true },
    }]);
    expect(linked.parse(await json(await request(`/back-office/linked-projects/${fromDialog}`))).projects)
      .toEqual([{ id: matterProjectId(fromDialog), name: "Custom project name", workspaceId: created.activeId, canOpen: false }]);

    const query = new URLSearchParams({ directoryId, objectId: "matters", recordId: fromDialog });
    expect(await json(await request(`/workspace/${created.activeId}/storage/record-folders?${query}`))).toEqual({ folders: [] });

    // The matter lists it, not on this computer, to open.
    const projectId = matterProjectId(matter.id);
    expect(linked.parse(await json(await request(`/back-office/linked-projects/${matter.id}`)))).toEqual({
      projects: [{ id: projectId, name: "Acme ./. Beta GmbH", workspaceId: null, canOpen: true }] });
    // Open project: its own folder here, with the record's id, name and matter; without an account, here only.
    const opened = z.object({ activeId: z.string() }).parse(await json(await request("/workspaces/open-project", { projectId, templateLanguage: "en" })));
    const details = z.object({ projectId: z.string(), fields: z.array(z.object({ type: z.string(), value: z.unknown() })) })
      .parse(await json(await request(`/workspace/${opened.activeId}/project`)));
    expect(details.projectId).toBe(projectId);
    expect(details.fields.find(field => field.type === "backoffice")?.value).toEqual({ directoryId, recordIds: [matter.id] });
    expect(config.workspaces.find(workspace => workspace.id === opened.activeId)?.name).toBe("Acme ./. Beta GmbH");
    expect((await projects()).filter(row => row.id === projectId)).toHaveLength(1);
    expect(z.object({ code: z.string() }).parse(await (await request("/workspaces/open-project", { projectId })).json()).code).toBe("project_already_here");
    expect((await request("/workspaces/open-project", { projectId: crypto.randomUUID() })).status).toBe(404);
    // On this computer now: the matter's next name stays the matter's.
    const renamed = await save({ id: matter.id, objectId: "matters", revision: matter.revision + 1, values: { name: "Acme ./. Beta AG" } });
    expect(renamed.values.name).toBe("Acme ./. Beta AG");
    expect((await projects()).find(row => row.id === projectId)?.values.name).toBe("Acme ./. Beta GmbH");

    // The matter returns only project links, even when the project has both kinds of work.
    (await taskStore(config)).createTask({ projectId: opened.activeId, title: "Klage prüfen", dueDate: "2099-01-02" }, { userId: null, name: null, email: null });
    (await calendarStore(config)).create(opened.activeId, { title: "Berufungsfrist", kind: "deadline", start: "2099-01-01" });
    expect(linked.parse(await json(await request(`/back-office/linked-projects/${matter.id}`)))).toEqual({
      projects: [{ id: projectId, name: "Acme ./. Beta GmbH", workspaceId: opened.activeId, canOpen: false }],
    });
  } finally {
    await server.stop();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
