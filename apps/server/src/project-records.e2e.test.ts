import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { BackOfficeModelSchema, BackOfficeRecordSchema } from "./back-office/schema.js";
import { startServer } from "./server.js";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { nativePluginTools } from "./opencode-plugins/native-plugin-test-support.js";
import ProjectTools from "./opencode-plugins/legalwork-project-tools.js";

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
    const created = z.object({ activeId: z.string() }).parse(await json(await request("/workspaces/projects", { name: "Kündigung", templateId: "legal_matter" })));
    const path = `/workspace/${created.activeId}/project`;
    const details = z.object({ revision: z.number(), projectId: z.string() }).parse(await json(await request(path)));
    await json(await request(`${path}/metadata`, { revision: details.revision, values: { matter: { directoryId, recordIds: [matter.id] } } }, "PATCH"));

    // The matter's record page lists the project, with the project on this computer.
    expect(linkedSchema.parse(await json(await request(`/back-office/linked-projects/${matter.id}`))).projects)
      .toEqual([{ id: details.projectId, name: "Kündigung", workspaceId: created.activeId }]);
    expect(linkedSchema.parse(await json(await request(`/back-office/linked-projects/${client.id}`))).projects).toEqual([]);
    expect(linkedSchema.parse(await json(await request(`/back-office/linked-projects/${details.projectId}`))).projects.map(project => project.workspaceId)).toEqual([created.activeId]);

    // In Back Office a project's record is edited, never created, archived or restored on its own.
    const record = BackOfficeRecordSchema.parse(z.object({ records: z.array(z.unknown()) }).parse(await json(await request("/back-office/records/projects"))).records[0]);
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

    // Fields filled in when creating (projectFields) keep the chosen template's project type.
    const filled = z.object({ activeId: z.string() }).parse(await json(await request("/workspaces/projects", { name: "Mahnung", templateId: "legal_matter", projectFields: [] })));
    const filledId = z.object({ projectId: z.string() }).parse(await json(await request(`/workspace/${filled.activeId}/project`))).projectId;
    const projects = z.object({ records: z.array(BackOfficeRecordSchema) }).parse(await json(await request("/back-office/records/projects"))).records;
    expect(projects.find(row => row.id === filledId)?.values.projectType).toBe("Legal Matter");
  } finally {
    await plugin?.close(); await server.stop();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
