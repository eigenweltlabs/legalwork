import { nativePluginTools } from "./opencode-plugins/native-plugin-test-support.js";
const LegalWorkProjectTools = (context = {}) => nativePluginTools(LegalWorkProjectToolsDefinition, context);
import type { ProjectField } from "@legalwork/types/workspace";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./server.js";
import type { ServerConfig } from "./types.js";
import { projectTemplateCatalogSchema } from "./project-schema.js";
import { readProjectDetails } from "./project-store.js";
import { readProjectTemplates, localizeProjectTemplates } from "./project-templates.js";
import LegalWorkProjectToolsDefinition from "./opencode-plugins/legalwork-project-tools.js";
import { z, BackOfficeRecordSchema } from "./back-office/schema.js";

test("humans and agents create projects from the same edited catalog, with custom fields or no template", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-template-api-"));
  const previous = {
    LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR,
    LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE,
    LEGALWORK_SERVER_URL: process.env.LEGALWORK_SERVER_URL,
    LEGALWORK_SERVER_TOKEN: process.env.LEGALWORK_SERVER_TOKEN,
  };
  process.env.LEGALWORK_DATA_DIR = join(root, "data");
  process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  const config: ServerConfig = {
    host: "127.0.0.1", port: 0, configPath: join(root, "server.json"),
    projectsDirectory: join(root, "projects"), token: "template-owner", hostToken: "template-host",
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"], workspaces: [],
    authorizedRoots: [root], readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli",
    logFormat: "pretty", logRequests: false,
  };
  const server = await startServer(config);
  const url = `http://127.0.0.1:${server.port}`;
  const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => fetch(`${url}${path}`, {
    method, headers: { authorization: "Bearer template-owner", "x-legalwork-host-token": "template-host", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  process.env.LEGALWORK_SERVER_URL = url;
  process.env.LEGALWORK_SERVER_TOKEN = "template-owner";
  try {
    const initial = projectTemplateCatalogSchema.parse(await (await request("/workspaces/project-templates?language=de")).json());
    expect(initial.templates.map((template) => template.name)).toEqual(["Akte", "Internes Projekt", "Vertrag & Transaktion", "Recherche & Analyse"]);
    expect(initial.templates[0].fields.map(field => field.id)).toEqual(["matter", "client"]);
    const draft = { ...initial, defaultTemplateId: "company", templates: [...initial.templates, {
      id: "company", name: "Our company workflow", fields: [
        { id: "cost", label: "Agreed price", type: "number", value: 999 },
        { id: "phase", label: "Our phase", type: "select", options: ["Draft", "Signed"], value: null },
      ],
    }] };
    const competing = await Promise.all([request("/workspaces/project-templates", draft, "PUT"), request("/workspaces/project-templates", draft, "PUT")]);
    expect(competing.map((response) => response.status).sort()).toEqual([200, 409]);
    const persisted = await readProjectTemplates(config);
    expect(persisted.revision).toBe(1);
    expect(persisted.templates.at(-1)?.fields[0].value).toBeNull();
    const plugin = await LegalWorkProjectTools();
    const catalog = projectTemplateCatalogSchema.parse(JSON.parse(await plugin.tool.legalwork_project_templates.execute({ language: "de" })));
    expect(catalog).toEqual(localizeProjectTemplates(persisted, "de"));
    const agentProject: { activeId: string } = JSON.parse(await plugin.tool.legalwork_project_create.execute({ name: "Agent custom template", templateId: "company", templateLanguage: "de" }));
    const details = async (id: string) => {
      const workspace = config.workspaces.find((entry) => entry.id === id);
      if (!workspace) throw new Error("Created project missing");
      return readProjectDetails(workspace.path);
    };
    const original = await details(agentProject.activeId);
    expect(original.fields).toEqual(catalog.templates.at(-1)!.fields);
    const humanResponse = await request("/workspaces/local", { name: "Human custom template", folderMode: "default", templateId: "company", templateLanguage: "de" });
    expect(humanResponse.status).toBe(201);
    const human: { activeId: string } = await humanResponse.json();
    const humanDetails = await details(human.activeId);
    expect(humanDetails.fields).toEqual(original.fields);
    // A new project is a record with folder connections: here, a folder in its own home, its notes beside it.
    expect(humanDetails).toMatchObject({ layout: 2, folders: [{ kind: "local", name: "Human custom template", shared: false }] });
    const papers = join(config.projectsDirectory!, "..", "Papers");
    await mkdir(papers, { recursive: true });
    const fromFolder = await request("/workspaces/local", { name: "From papers", folders: [{ kind: "local", path: papers }], initializeFromFolders: true });
    expect(fromFolder.status).toBe(201);
    const fromPapers = await details(z.object({ activeId: z.string() }).parse(await fromFolder.json()).activeId);
    expect(fromPapers).toMatchObject({ layout: 2, folders: [{ kind: "local", name: "Papers" }], remote: { initialization: "pending" } });
    const directory = z.object({ directoryId: z.string() }).parse(await (await request("/back-office?schema=1")).json());
    const matterRecords = [];
    for (const name of ["First matter", "Second matter"]) {
      const response = await request("/back-office/records", { objectId: "matters", revision: 0, values: { name, status: "Active" } });
      expect(response.status).toBe(200);
      matterRecords.push(z.object({ record: BackOfficeRecordSchema }).parse(await response.json()).record);
    }
    const matters = { directoryId: directory.directoryId, recordIds: matterRecords.map(record => record.id) };
    for (const templateId of ["legal_matter", "company", null]) {
      const response = await request("/workspaces/local", { name: "Project with matters", folderMode: "default", templateId, matters });
      expect(response.status).toBe(201);
      const created = z.object({ activeId: z.string() }).parse(await response.json());
      const fields = (await details(created.activeId)).fields;
      expect(fields.filter(field => field.type === "backoffice" && field.objectId === "matters")).toHaveLength(1);
      expect(fields.find(field => field.type === "backoffice" && field.objectId === "matters")?.value).toEqual(matters);
      if (templateId === "company") expect(fields.slice(0, original.fields.length)).toEqual(original.fields);
    }
    const linkedFields: ProjectField[] = [];
    for (const objectId of ["clients", "people", "companies"]) {
      const response = await request("/back-office/records", { objectId, revision: 0, values: { name: `Linked ${objectId}` } });
      expect(response.status).toBe(200);
      const { record } = z.object({ record: BackOfficeRecordSchema }).parse(await response.json());
      linkedFields.push({ id: objectId, label: objectId, labelSource: "custom", type: "backoffice", objectId, multiple: true,
        value: { directoryId: directory.directoryId, recordIds: [record.id] } });
    }
    const linkedResponse = await request("/workspaces/local", { name: "All optional links", folderMode: "default", projectFields: [...original.fields, ...linkedFields], matters });
    expect(linkedResponse.status).toBe(201);
    const linkedProject = z.object({ activeId: z.string() }).parse(await linkedResponse.json());
    const linkedDetails = await details(linkedProject.activeId);
    expect(linkedDetails.fields.slice(0, original.fields.length)).toEqual(original.fields);
    for (const field of linkedFields) expect(linkedDetails.fields.find(item => item.id === field.id)).toEqual(field);
    expect(linkedDetails.fields.find(field => field.type === "backoffice" && field.objectId === "matters")?.value).toEqual(matters);
    const beforeInvalidMatters = await readdir(config.projectsDirectory!);
    expect((await request("/workspaces/local", { name: "Foreign directory", folderMode: "default", matters: { ...matters, directoryId: "local:other" } })).status).toBe(409);
    expect((await request("/workspaces/local", { name: "Missing matter", folderMode: "default", matters: { ...matters, recordIds: [crypto.randomUUID()] } })).status).toBe(400);
    const existingWorkspace = config.workspaces.find(workspace => workspace.id === human.activeId)!;
    expect((await request("/workspaces/local", { name: "Existing project", folderPath: existingWorkspace.path, matters })).status).toBe(409);
    expect((await request("/workspaces/local", { name: "Existing project", folderPath: existingWorkspace.path, projectFields: linkedFields })).status).toBe(409);
    expect((await request("/workspaces/local", { name: "Foreign client", folderMode: "default", projectFields: linkedFields.map(field => field.type === "backoffice" && field.value ? { ...field, value: { ...field.value, directoryId: "local:other" } } : field) })).status).toBe(409);
    expect(await details(human.activeId)).toEqual(humanDetails);
    const record = matterRecords[1];
    expect((await request("/back-office/records", { id: record.id, objectId: record.objectId, revision: record.revision, values: {}, archived: true })).status).toBe(200);
    expect((await request("/workspaces/local", { name: "Archived matter", folderMode: "default", matters })).status).toBe(400);
    expect(await readdir(config.projectsDirectory!)).toEqual(beforeInvalidMatters);
    // Selection omitted uses the saved default; explicit null is a saved, empty schema.
    const byDefault: { activeId: string } = JSON.parse(await plugin.tool.legalwork_project_create.execute({ name: "Default" }));
    expect((await details(byDefault.activeId)).fields).toEqual(original.fields);
    const none: { activeId: string } = JSON.parse(await plugin.tool.legalwork_project_create.execute({ name: "No template", templateId: null }));
    expect(await details(none.activeId)).toMatchObject({ layout: 2, fields: [] });
    const ownFields: ProjectField[] = [
      { id: "vendor", label: "Our supplier", type: "text", value: "Example GmbH" },
      { id: "budget", label: "Approved budget", type: "number", value: 1200 },
      { id: "due", label: "Target date", type: "date", value: "2026-10-30" },
      { id: "phase", label: "Phase", type: "select", options: ["Draft", "Signed"], value: "Draft" },
      { id: "unknown", label: "Unknown fact", type: "text", value: null },
    ];
    const custom: { activeId: string } = JSON.parse(await plugin.tool.legalwork_project_create.execute({ name: "Ad hoc fields", projectFields: ownFields }));
    expect((await details(custom.activeId)).fields).toEqual(ownFields.map((field) => ({ ...field, labelSource: "custom" })));
    for (const templateId of ["legal_matter", "internal", "contracts", "research"]) {
      const created: { activeId: string } = JSON.parse(await plugin.tool.legalwork_project_create.execute({ name: templateId, templateId, templateLanguage: "de" }));
      expect((await details(created.activeId)).fields).toEqual(catalog.templates.find((entry) => entry.id === templateId)!.fields);
    }
    // Template changes affect future projects only.
    expect((await request("/workspaces/project-templates", { ...persisted, templates: persisted.templates.map((entry) => entry.id === "company" ? { ...entry, fields: [] } : entry) }, "PUT")).status).toBe(200);
    expect(await details(agentProject.activeId)).toEqual(original);
    const later: { activeId: string } = JSON.parse(await plugin.tool.legalwork_project_create.execute({ name: "Updated template", templateId: "company" }));
    expect((await details(later.activeId)).fields).toEqual([]);
    const folders = await readdir(config.projectsDirectory!);
    for (const invalid of [
      { templateId: "deleted" }, { templateId: false }, { templateId: "company", projectFields: [] },
      { templateLanguage: "xx" }, { projectFields: [{ id: "bad", label: "Bad", type: "number", value: "wrong" }] },
    ]) expect((await request("/workspaces/local", { name: "Invalid", folderMode: "default", ...invalid })).status).toBe(400);
    expect(await readdir(config.projectsDirectory!)).toEqual(folders);
    expect((await fetch(`${url}/workspaces/project-templates`)).status).toBe(401);
    const viewer = { token: "owt_retired_viewer" };
    const viewerCreate = await fetch(`${url}/workspaces/projects`, { method: "POST", headers: { authorization: `Bearer ${viewer.token}`, "content-type": "application/json" }, body: JSON.stringify({ name: "Viewer", templateId: null }) });
    expect(viewerCreate.status).toBe(401);
    const agentForbidden = await fetch(`${url}/workspaces/projects`, { method: "POST", headers: { authorization: "Bearer template-owner", "content-type": "application/json" }, body: JSON.stringify({ name: "Registration", folderPath: root }) });
    expect(agentForbidden.status).toBe(400);
    expect(await readdir(config.projectsDirectory!)).toEqual(folders);
    config.readOnly = true;
    expect((await request("/workspaces/local", { name: "Read only", folderMode: "default", templateId: null })).status).toBe(403);
    expect((await request("/workspaces/project-templates", { ...persisted, revision: 2 }, "PUT")).status).toBe(403);
  } finally {
    await server.stop();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
