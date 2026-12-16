import { answerRecordQuery } from "./back-office-query";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import type { CreateProjectInput } from "../../src/react-app/domains/workspace/create-project-modal";
import type { FolderLink, RecordFolder } from "@legalwork/types/file-storage";
import { BackOfficeStore } from "../../../server/src/back-office/store";
import { openSqlite } from "../../../server/src/runtime-db";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
  Element: window.Element, Node: window.Node, Event: window.Event,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { defaultProjectTemplates } = await import("@legalwork/types/workspace");
const { BackOfficeFieldSchema, BackOfficeObjectSchema } = await import("@legalwork/types/back-office");
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { CreateProjectModal } = await import("../../src/react-app/domains/workspace/create-project-modal");
const { useProjectDefaultsStore } = await import("../../src/react-app/domains/workspace/project-defaults-store");
const { t, setLocale } = await import("../../src/i18n");
const store = new BackOfficeStore(await openSqlite(":memory:"));
const actor = { userId: "owner", model: true, edit: true, finance: true };
const model = store.model("local");
store.saveModel("local", actor, { ...model, objects: model.objects.map(object => object.id === "matters" ? {
  ...object, fields: [...object.fields, BackOfficeFieldSchema.parse({ id: "requiredDetail", label: "Required detail", type: "text", required: true })],
} : object).concat(BackOfficeObjectSchema.parse({ id: "offices", label: "Office", plural: "Offices", fields: [{ id: "name", label: "Name", type: "text", required: true }] })) }, model.revision);
const office = store.saveRecord("local", actor, { objectId: "offices", revision: 0, values: { name: "Vienna Office" } });
const abc = store.saveRecord("local", actor, { objectId: "clients", revision: 0, values: { name: "ABC GmbH" } });
const organisation = store.saveRecord("local", actor, { objectId: "companies", revision: 0, values: { name: "Acme Ltd" } });
const alpha = store.saveRecord("local", actor, { objectId: "matters", revision: 0, values: { name: "Alpha", clients: [abc.id], fileNumber: "2026/042", requiredDetail: "Legal" } });
const beta = store.saveRecord("local", actor, { objectId: "matters", revision: 0, values: { name: "Beta", requiredDetail: "Legal" } });
store.saveRecord("local", actor, { objectId: "matters", revision: 0, archived: true, values: { name: "Archived case", requiredDetail: "Legal" } });
const catalog = { revision: 1, templates: defaultProjectTemplates(), defaultTemplateId: "legal_matter" };
catalog.templates[0].fields.push({ id: "internal_note", label: "Internal note", labelSource: "custom", type: "text", value: null });
catalog.templates[0].fields.push(
  { id: "lead", label: "Lead", type: "backoffice", objectId: "people", multiple: false, quickAction: true, value: null },
  { id: "supplier", label: "Supplier", type: "backoffice", objectId: "companies", multiple: true, quickAction: true, value: null },
  { id: "venue", label: "Offices", type: "backoffice", objectId: "offices", multiple: true, value: null },
);
let recordWrites = 0;
const clientsFolderId = crypto.randomUUID();
/** Folders made in the picker, by the path of the folder they are in. */
const madeFolders = new Map<string, { path: string; name: string; kind: "folder"; size: null; modifiedAt: null; id: string }[]>();
/** The folders that name a matter, by its id. */
const recordFolders = new Map<string, RecordFolder[]>();
/** Folders linked to a record here, as Link to matter… links them. */
const folderLinks: { workspaceId: string; storageId: string; path: string; record: FolderLink | null }[] = [];
let modern = false;
const filing: import("@legalwork/types/file-storage").FolderFieldRequest[] = [];
const madeFolderId=crypto.randomUUID();
let exists = false;
let rejectProject = false;
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  folderFields: async (_id:string, request:import("@legalwork/types/file-storage").FolderFieldRequest) => {
    if (request.action==="list") return {entries:[]};
    if (request.action==="preview") {
      const location = request.destination ?? {storageId:"firm",path:"ABC/Alpha"};
      return { entries:[], preview:{ status:exists ? "folder" as const : "new" as const, locations:[location],targetIndex:0,
        pendingParents:[],token:"b".repeat(64) } };
    }
    filing.push(request);
    if (rejectProject) recordFolders.set(request.recordId, [{ kind:"legal-storage", name:"Alpha", path:"ABC/Alpha", folderId:madeFolderId }]);
    return {entries:[{fieldId:"folders",linkId:crypto.randomUUID(),owned:true,revision:1,primary:true,visibility:"inherited" as const,folder:{kind:"legal-storage" as const,name:"Alpha",path:"ABC/Alpha",folderId:madeFolderId}}]};
  },
  setStorageFolderLink: async (workspaceId: string, storageId: string, path: string, record: FolderLink | null) => { folderLinks.push({ workspaceId, storageId, path, record }); return { ok: true }; },
  recordFolders: async (_workspaceId: string, record: FolderLink) => ({ folders: recordFolders.get(record.recordId) ?? [] }),
  getProjectTemplates: async () => catalog,
  projectFolderSources: async () => ({ sources: [] }),
  listWorkspaces: async () => ({ items: [] }),
  storageRoots: async () => ({ roots: [{ id: "firm", name: "Legal storage", kind: "firm" as const, writable: true },
    { id: "disk:nextcloud", name: "Nextcloud", kind: "disk" as const, service: "Nextcloud", writable: true, localPath: "/Users/test/Nextcloud" }] }),
  storageChildren: async (_workspaceId: string, id: string, path: string) => id === "disk:nextcloud"
    ? { entries: path ? [] : [{ path: "Akten", name: "Akten", kind: "folder" as const, size: null, modifiedAt: null }, { path: "Vollmacht.pdf", name: "Vollmacht.pdf", kind: "file" as const, size: 10, modifiedAt: null }], folder: {} }
    : ({ entries: [...(path ? [] : [{ path: "Clients", name: "Clients", kind: "folder" as const, size: null, modifiedAt: null, id: clientsFolderId }]), ...madeFolders.get(path) ?? []], folder: { permission: "manager" as const } }),
  createStorageFolder: async (_workspaceId: string, _id: string, path: string) => {
    const parent = path.split("/").slice(0, -1).join("/");
    madeFolders.set(parent, [...madeFolders.get(parent) ?? [], { path, name: path.split("/").at(-1) ?? path, kind: "folder", size: null, modifiedAt: null, id: `made:${path}` }]);
    return { ok: true as const };
  },
  backOffice: async (path: string, options?: { body?: unknown }) => {
    if (path.startsWith("?")) return { scope: "local", directoryId: "local:fixture", model: modern ? store.model("local") : {...store.model("local"),templateVersion:13},
      views: [], permissions: actor, sync: { enabled: false, cursor: 0, pending: 0, error: null } };
    const answer = answerRecordQuery(store, "local", actor, path, options?.body);
    if (answer) return answer;
    if (path === "/projects") return { projects: [] };
    if (path === "/records" && options?.body) { recordWrites++; return { record: store.saveRecord("local", actor, options.body) }; }
    throw new Error(`Unexpected request ${path}`);
  },
};
useProjectDefaultsStore.setState({ ...catalog, migrated: true, hasLegacyDefaults: false, serverKey: client.baseUrl });
const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1000 } } });
const host = document.createElement("div"); document.body.append(host);
const root = createRoot(host);
const submissions: CreateProjectInput[] = [];
let closeRequests = 0;
async function render(open = true, error: string | null = null, workspaceId?: string) {
  await act(async () => {
    root.render(<QueryClientProvider client={cache}><MemoryRouter><CreateProjectModal open={open} client={client} workspaceId={workspaceId} submitting={false} error={error}
      onClose={() => { closeRequests++; }} onConfirm={async input => { if (rejectProject) throw new Error("Workspace unavailable"); submissions.push(input); }} /></MemoryRouter></QueryClientProvider>);
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
}
function input(label: string) {
  const element = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`); assert.ok(element, `Missing input ${label}: ${document.body.textContent?.slice(-1200)}`); return element;
}
function button(text: string) {
  const element = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === text);
  assert.ok(element, `Missing button ${text}`); return element;
}
async function type(label: string, value: string) {
  await act(async () => {
    const element = input(label); element.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set; assert.ok(setter); setter.call(element, value);
    element.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  // Searches go to the record query once typing stops, and their answer comes after.
  for (const ms of [300, 20]) await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
}
async function enter(label: string, modifier?: "metaKey" | "ctrlKey") {
  await act(async () => input(label).dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...(modifier ? { [modifier]: true } : {}) })));
}
try {
  setLocale("en");
  await render();
  const officesTrigger = document.querySelector('button[aria-label="Edit Offices"]');
  assert.ok(officesTrigger?.closest("details:not([open])"), "Optional template fields start inside collapsed project details");
  assert.ok(!document.body.textContent?.includes("Add Person"));
  assert.ok(!document.body.textContent?.includes("Add Organisation"));
  assert.ok(button(t("projects.customize_connections")));
  assert.ok(document.body.textContent?.includes("Template: Legal Matter"), "The active template is visible without expanding Advanced");
  await type(t("projects.name"), "My project draft");
  for (const name of ["Link Matter", "Add Lead", "Add Supplier"]) assert.ok(button(name));
  assert.ok(![...document.querySelectorAll("button")].some(item => item.textContent?.trim() === "Link Client"), "Legal Matter links a client through its matter, not beside it");
  assert.equal(document.querySelector('input[aria-label="Search Clients…"]'), null, "Optional pickers start closed");
  assert.equal(button(t("projects.connections.link_record", { name: t("back_office.matters.singular") })).disabled, false);
  await act(async () => button(t("projects.connections.link_record", { name: t("back_office.matters.singular") })).click());
  assert.ok(!document.body.textContent?.includes("Archived case"));
  await type(t("projects.matters.search"), "ABC");
  assert.ok(document.body.textContent?.includes("ABC GmbH · Ref. 2026/042"));
  await act(async () => input(t("projects.matters.search")).dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
  await act(async () => input(t("projects.matters.search")).dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })));
  await enter(t("projects.matters.search"));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  assert.ok(document.querySelector('button[aria-label="Remove: Alpha"]')?.parentElement?.textContent?.includes("ABC GmbH"), "A linked matter shows its clients");
  assert.equal(input(t("projects.matters.search")).value, "ABC");
  await type(t("projects.matters.search"), "Beta");
  await enter(t("projects.matters.search"));
  assert.ok(document.querySelector('button[aria-label="Remove: Beta"]'));
  await act(async () => input(t("projects.matters.search")).dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  assert.equal(closeRequests, 0, "Escape closes the picker, not the project dialog");
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Remove: Alpha"]')?.click());
  await act(async () => button(t("projects.connections.link_record", { name: t("back_office.matters.singular") })).click());
  assert.ok(document.querySelector('[role="option"]')?.textContent?.includes("Beta"), "Recently selected matter precedes alphabetical matches on reopening");
  await type(t("projects.matters.search"), "New case");
  await enter(t("projects.matters.search"));
  assert.equal(input("Matter name").value, "New case");
  assert.equal(button(t("projects.create")).disabled, true);
  assert.ok(input("File number"));
  assert.ok(input("Required detail"), "Custom required fields remain visible");
  assert.ok(button(t("back_office.create.more_details")));
  assert.ok(!document.querySelector('button[aria-label="Edit Status"]'), "Optional fields start collapsed");
  assert.ok(document.body.textContent?.includes(t("projects.matters.saved_separately")));
  await enter("Matter name");
  assert.equal(recordWrites, 0, "Plain Enter must not create a partially completed matter");
  await enter("Matter name", "metaKey");
  assert.equal(recordWrites, 0, "Required custom fields prevent saving");
  await type("Required detail", "Litigation");
  await type("File number", "2026/043");
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Edit Clients"]')?.click());
  await type(t("back_office.create.search", { name: "Clients" }), "ABC");
  await enter(t("back_office.create.search", { name: "Clients" }));
  assert.ok(document.querySelector('button[aria-label="Remove: ABC GmbH"]'), "Client selection applies immediately without an Apply step");
  await act(async () => input(t("back_office.create.search", { name: "Clients" })).dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  assert.equal(closeRequests, 0, "Escape in the nested picker must not close the project");
  assert.equal(input("Matter name").value, "New case");
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Edit Clients"]')?.click());
  await type(t("back_office.create.search", { name: "Clients" }), "New client");
  await enter(t("back_office.create.search", { name: "Clients" }));
  assert.equal(input("Client name").value, "New client");
  await enter("Client name", "ctrlKey");
  assert.equal(recordWrites, 1, "Nested shortcut creates only the client");
  assert.equal(store.records("local", actor, "matters").some(record => record.values.name === "New case"), false);
  assert.equal(input("Matter name").value, "New case");
  assert.equal(input("File number").value, "2026/043");
  await act(async () => button(t("back_office.create.more_details")).click());
  assert.ok(document.querySelector('button[aria-label="Edit Status"]'), "More details reveals optional fields");
  await type("Subject", "Keep this optional description");
  await act(async () => input("File number").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, repeat: true, bubbles: true, cancelable: true })));
  assert.equal(recordWrites, 1, "Holding the creation shortcut must not create duplicate records");
  await enter("File number", "metaKey");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.equal(recordWrites, 2);
  assert.equal(submissions.length, 0, "Nested creation must not submit the outer project form");
  assert.equal(input(t("projects.name")).value, "My project draft");
  const created = store.records("local", actor, "matters").find(record => record.values.name === "New case"); assert.ok(created);
  const newClient = store.records("local", actor, "clients").find(record => record.values.name === "New client"); assert.ok(newClient);
  assert.deepEqual(created.values.clients, [newClient.id, abc.id]);
  assert.equal(created.values.requiredDetail, "Litigation");
  assert.equal(created.values.fileNumber, "2026/043");
  assert.equal(created.values.subject, "Keep this optional description");
  assert.ok(document.querySelector('button[aria-label="Remove: New case"]'));
  // The client stays a detail of its own: a project can name one directly.
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Edit Client"]')?.click());
  const abcOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent?.includes("ABC GmbH"));
  assert.ok(abcOption, "The client detail offers the firm's clients");
  await act(async () => abcOption.click());
  await act(async () => abcOption.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  await act(async () => button("Add Lead").click());
  await type("Search People…", "New colleague"); await enter("Search People…");
  assert.equal(button(t("projects.create")).disabled, true);
  await enter("Person name", "metaKey");
  assert.equal(submissions.length, 0, "Creating a direct person link must not submit the project");
  const person = store.records("local", actor, "people").find(record => record.values.name === "New colleague"); assert.ok(person);
  await act(async () => button("Add Supplier").click());
  await type("Search Organisations…", "Acme"); await enter("Search Organisations…");
  await act(async () => input("Search Organisations…").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Edit Internal note"]')?.click());
  await type("Internal note", "Preserve this template value");
  await enter("Internal note");
  assert.ok(document.body.textContent?.includes("Preserve this template value"));
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Edit Offices"]')?.click());
  await type("Search Offices…", "Vienna"); await enter("Search Offices…");
  await enter("Search Offices…", "metaKey");
  await act(async () => button(t("projects.customize_connections")).click());
  await act(async () => button(t("projects.add_field")).click());
  const newField = document.querySelectorAll<HTMLInputElement>(`input[aria-label="${t("projects.field_name")}"]`);
  await act(async () => {
    const el = newField[newField.length - 1];
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(el, "Intake note");
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => button(t("projects.save")).click());
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Edit Intake note"]')?.click());
  await type("Intake note", "Waiting for signatures");
  await enter("Intake note");
  for (const name of ["No template", "Legal Matter"]) {
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Metadata template"]')?.click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent?.trim() === name);
    assert.ok(option, `Missing template ${name}`);
    await act(async () => option.focus());
    await act(async () => option.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    assert.ok(document.body.textContent?.includes(`Template: ${name}`));
    assert.ok(document.body.textContent?.includes("Waiting for signatures"));
    assert.ok(document.body.textContent?.includes("New case"));
    assert.equal([...document.querySelectorAll("button")].some(item => item.textContent?.trim() === "Link Matter"), name === "Legal Matter");
  }
  await act(async () => button(t("projects.customize_connections")).click());
  await act(async () => button(t("projects.save")).click());
  assert.equal(submissions.length, 0, "Adding fields and saving field settings must not create the project");
  assert.ok(document.body.textContent?.includes("Preserve this template value"));
  assert.ok(document.body.textContent?.includes("Vienna Office"));
  await act(async () => button(t("projects.create")).click());
  assert.equal(submissions.length, 1);
  for (const [objectId, id] of [["clients", abc.id], ["people", person.id], ["companies", organisation.id], ["offices", office.id]]) {
    const field = submissions[0].projectFields?.find(field => field.type === "backoffice" && field.objectId === objectId);
    assert.deepEqual(field?.value, { directoryId: "local:fixture", recordIds: [id] });
  }
  assert.ok(submissions[0].projectFields?.some(field => field.id === "matter"), "Template fields are preserved with additional links");
  assert.deepEqual(submissions[0].projectFields?.find(field => field.id === "matter")?.value, { directoryId: "local:fixture", recordIds: [created.id, beta.id] });
  assert.equal(submissions[0].projectFields?.find(field => field.label === "Intake note")?.value, "Waiting for signatures");
  assert.equal(submissions[0].projectFields?.find(field => field.id === "internal_note")?.value, "Preserve this template value");
  assert.equal(submissions[0].templateId, "legal_matter", "Explicit fields keep their template, the project record's type");
  await render(true, "Project could not be saved");
  assert.equal(input(t("projects.name")).value, "My project draft");
  assert.ok(document.querySelector('button[aria-label="Remove: New case"]'));
  await render(false);
  assert.ok(store.records("local", actor, "matters").some(record => record.id === created.id), "Created matters survive closing the project draft");
  setLocale("de");
  await render();
  assert.equal(input(t("projects.name")).value, "");
  assert.equal(document.querySelector('button[aria-label="Remove: New case"]'), null);
  assert.ok(button(t("projects.connections.link_record", { name: t("back_office.matters.singular") })));
  await act(async () => button(t("projects.connections.link_record", { name: t("back_office.matters.singular") })).click());
  assert.ok(document.querySelector('[role="option"]')?.textContent?.includes("New case"), "Recents survive reopening the project dialog");
  await type(t("projects.matters.search"), "ABC 2026/043");
  assert.ok(document.body.textContent?.includes("New client, ABC GmbH · AZ 2026/043"));
  await act(async () => input(t("projects.matters.search")).dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  await type(t("projects.name"), "Ohne Mandat");
  await act(async () => button(t("projects.create")).click());
  assert.equal(submissions[1].matters, undefined);
  assert.equal(submissions[1].projectFields, undefined, "Unselected options add no empty fields");
  assert.equal(submissions[1].templateId, "legal_matter");
  assert.equal(document.querySelector('button[aria-label="Remove: ABC GmbH"]'), null);
  await render(false);
  setLocale("en");
  // A new matter and its project share a name: a project without one takes the new matter's, a named one gives its own.
  await render();
  const createMatter = async () => {
    await act(async () => button(t("projects.connections.link_record", { name: t("back_office.matters.singular") })).click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent?.trim() === t("projects.matters.create"));
    assert.ok(option, "Creating a matter is offered without a search");
    await act(async () => option.click());
  };
  await createMatter();
  assert.equal(input("Matter name").value, "", "Without a project name the new matter starts empty");
  await type("Matter name", "Shared name");
  await type("Required detail", "Legal");
  await enter("Matter name", "metaKey");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.ok(document.querySelector('button[aria-label="Remove: Shared name"]'));
  assert.equal(input(t("projects.name")).value, "Shared name", "A project without a name takes its new matter's");
  await type(t("projects.name"), "Renamed project");
  await createMatter();
  assert.equal(input("Matter name").value, "Renamed project", "A new matter starts with the project's name");
  await type("Required detail", "Legal");
  await enter("Matter name", "metaKey");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.equal(input(t("projects.name")).value, "Renamed project", "A named project keeps its name");
  await render(false);
  const limitedFields = Array.from({ length: 49 }, (_, index) => ({ id: `custom_${index}`, label: `Custom ${index}`, type: "text", value: null }));
  const { projectFieldsSchema } = await import("@legalwork/types/workspace");
  catalog.templates[0].fields = projectFieldsSchema.parse([...limitedFields, { id: "approved_matter", label: "Approved matter", labelSource: "custom", type: "backoffice", objectId: "matters", multiple: false, value: null }]);
  useProjectDefaultsStore.setState({ templates: [...catalog.templates] });
  await render();
  assert.ok(document.body.textContent?.includes("Approved matter"), "A named matter role remains visible rather than becoming the generic Add Matter field");
  assert.ok(document.querySelector('button[aria-label="Edit Approved matter"]'));
  assert.ok(![...document.querySelectorAll("button")].some(item => ["Link Matter", "Link Client"].includes(item.textContent?.trim() ?? "")));
  // Folders: none until the user adds one (the project then gets its own folder on this computer); the first added is the main folder.
  await render(false);
  await render(true, null, "workspace-1");
  await type(t("projects.name"), "Acme: claim");
  assert.ok(document.body.textContent?.includes(t("project_folders.none_chosen")), "No folder is shown before one is added");
  assert.equal(document.querySelector("fieldset ul"), null);
  await act(async () => button(t("projects.create")).click());
  assert.equal(submissions.at(-1)?.folders, undefined, "Without a folder, the server makes the project's own");
  assert.equal(submissions.at(-1)?.folderMode, "default");
  await render(false);
  await render(true, null, "workspace-1");
  await type(t("projects.name"), "Acme: claim");
  const openLegalStorage = async (label: string) => {
    await act(async () => button(label).click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    const legalStorage = [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === `${t("files.legalwork_storage")}${t("project_folders.legal_storage_hint")}`);
    assert.ok(legalStorage, "The folder dialog offers Legal storage");
    await act(async () => legalStorage.click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  };
  await openLegalStorage(t("project_folders.add_first"));
  assert.equal(button(t("folders.use_folder")).disabled, true, "The top of Legal storage is no folder");
  await act(async () => button("Clients").click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  await act(async () => button(t("folders.use_named", { name: "Clients" })).click());
  assert.ok(!document.body.textContent?.includes(t("project_folders.none_chosen")));
  assert.ok(!document.body.textContent?.includes(t("project_folders.main_hint")), "One folder needs no word on the main folder");
  await act(async () => button(t("projects.create")).click());
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind: "legal-storage", folderId: clientsFolderId }]);
  assert.equal(submissions.at(-1)?.name, "Acme: claim");
  // Change… replaces the main folder; removing the last folder brings back the project's own.
  await render(false);
  await render(true, null, "workspace-1");
  await type(t("projects.name"), "Beta");
  await openLegalStorage(t("project_folders.add_first"));
  await act(async () => button("Clients").click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  await act(async () => button(t("folders.use_named", { name: "Clients" })).click());
  assert.ok(![...document.querySelectorAll("button")].some(item => item.textContent?.trim() === "Change…"), "A folder is removed with its ×, not changed in place");
  const removeClients = document.querySelector<HTMLButtonElement>(`button[aria-label="${t("project_folders.remove_named", { name: "Clients" })}"]`);
  assert.ok(removeClients);
  await act(async () => removeClients.click());
  assert.ok(document.body.textContent?.includes(t("project_folders.none_chosen")));
  await act(async () => button(t("projects.create")).click());
  assert.equal(submissions.at(-1)?.folders, undefined);
  // Check before creating. Create and open lets users deliberately create nested folders.
  await render(false);
  await render(true, null, "workspace-1");
  await type(t("projects.name"), "Gamma");
  await openLegalStorage(t("project_folders.add_first"));
  await act(async () => button(t("files.new_folder")).click());
  await type(t("folders.new_folder_name"), "Clients");
  assert.ok(button(t("folders.choose_folder")));
  assert.ok(document.body.textContent?.includes(t("filing.folder_exists")));
  assert.equal(madeFolders.size, 0);
  await type(t("folders.new_folder_name"), "Acme");
  await act(async () => button(t("filing.create_open")).click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  assert.ok(document.querySelector(`[role="group"][aria-label="${t("files.legalwork_storage")} › Acme"]`), "The new folder opens");
  await act(async () => button(t("files.new_folder")).click());
  await type(t("folders.new_folder_name"), "Klage");
  await act(async () => button(t("filing.create")).click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  assert.ok(document.body.textContent?.includes(`${t("files.legalwork_storage")} › Acme`), "The folder shows where it is");
  await act(async () => button(t("projects.create")).click());
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind: "legal-storage", folderId: "made:Acme/Klage" }]);
  // A sync app's folder on this computer is a place too: its folder is linked where it is here.
  await render(false);
  await render(true, null, "workspace-1");
  await type(t("projects.name"), "Delta");
  await act(async () => button(t("project_folders.add_first")).click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  const nextcloud = [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === `Nextcloud${t("files.sync_folder_hint", { service: "Nextcloud" })}`);
  assert.ok(nextcloud, "The folder dialog offers the Nextcloud folder");
  await act(async () => nextcloud.click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  // Files show what is there, greyed: only a folder can be chosen.
  const file = [...document.querySelectorAll("[aria-disabled=true]")].find(item => item.textContent === "Vollmacht.pdf");
  assert.ok(file && !file.closest("button"), "A file shows but can't be chosen");
  await act(async () => button("Akten").click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  await act(async () => button(t("folders.use_named", { name: "Akten" })).click());
  // A drive found here, not added yet: offered for every project first; the folder is used either way.
  assert.ok(document.body.textContent?.includes(t("project_folders.add_drive_title", { name: "Nextcloud" })), "The drive is offered for every project");
  await act(async () => button(t("project_folders.add_drive_no")).click());
  assert.ok(document.body.textContent?.includes("Nextcloud"), "The folder shows where it is");
  await act(async () => button(t("projects.create")).click());
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind: "local", path: "/Users/test/Nextcloud/Akten" }]);
  // A linked matter brings the folders that name it; unlinking it takes them away again, never a folder the user chose.
  recordFolders.set(alpha.id, [
    { kind: "legal-storage", folderId: "alpha-files", name: "Alpha files", path: "Clients/Alpha files", readOnly: true },
    { kind: "local", path: "/Users/test/Nextcloud/Akten/Alpha", name: "Alpha", private: true },
  ]);
  recordFolders.set(beta.id, [{ kind: "legal-storage", folderId: clientsFolderId, name: "Clients", path: "Clients" }]);
  catalog.templates[0] = defaultProjectTemplates()[0];
  useProjectDefaultsStore.setState({ templates: [...catalog.templates] });
  await render(false);
  await render(true, null, "workspace-1");
  await type(t("projects.name"), "Epsilon");
  const folderNames = () => [...document.querySelectorAll("fieldset ul li span.flex > span.truncate")].map(item => item.textContent);
  const linkMatter = async (name: string) => {
    await act(async () => button(t("projects.connections.link_record", { name: t("back_office.matters.singular") })).click());
    await type(t("projects.matters.search"), name);
    await enter(t("projects.matters.search"));
    await act(async () => input(t("projects.matters.search")).dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  };
  const unlinkMatter = async (name: string) => {
    await act(async () => document.querySelector<HTMLButtonElement>(`button[aria-label="Remove: ${name}"]`)?.click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  };
  // Asked again each time: a folder linked to the matter meanwhile is found, though the matter had none before.
  const alphaFolders = recordFolders.get(alpha.id) ?? [];
  recordFolders.delete(alpha.id);
  await linkMatter("Alpha");
  assert.deepEqual(folderNames(), []);
  const makeForMatter = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.trim() === t("project_folders.create_for_matter", { name }));
  assert.ok(makeForMatter("Alpha"), "A matter without a folder offers to make one");
  await unlinkMatter("Alpha");
  recordFolders.set(alpha.id, alphaFolders);
  await linkMatter("Alpha");
  assert.deepEqual(folderNames(), ["Alpha files", "Alpha"], "The matter's folders are added, the first found is the main folder");
  assert.equal(makeForMatter("Alpha"), undefined, "A matter with a folder offers none");
  assert.ok(document.body.textContent?.includes(t("project_folders.read_only")), "A view-only folder comes marked");
  assert.ok(document.body.textContent?.includes(`${t("files.legalwork_storage")} › Clients`), "A found folder shows where it is");
  await unlinkMatter("Alpha");
  assert.deepEqual(folderNames(), [], "Unlinked, the matter's folders go again");
  assert.ok(document.body.textContent?.includes(t("project_folders.none_chosen")));
  await openLegalStorage(t("project_folders.add_first"));
  await act(async () => button("Clients").click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  await act(async () => button(t("folders.use_named", { name: "Clients" })).click());
  await linkMatter("Alpha");
  await linkMatter("Beta");
  assert.deepEqual(folderNames(), ["Clients", "Alpha files", "Alpha"], "A folder chosen already is not added twice; added ones follow the chosen");
  await unlinkMatter("Beta");
  assert.deepEqual(folderNames(), ["Clients", "Alpha files", "Alpha"], "The user's own folder stays when its matter is unlinked");
  await act(async () => document.querySelector<HTMLButtonElement>(`button[aria-label="${t("project_folders.remove_named", { name: "Alpha files" })}"]`)?.click());
  await linkMatter("Beta");
  assert.deepEqual(folderNames(), ["Clients", "Alpha"], "A folder the user removed does not come back while its matter stays linked");
  await act(async () => button(t("projects.create")).click());
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind: "legal-storage", folderId: clientsFolderId }, { kind: "local", path: "/Users/test/Nextcloud/Akten/Alpha", private: true }], "A private matter folder stays private on the project");
  // A matter without a folder: one is made for it where the user chooses, used, and linked to the matter.
  await render(false);
  await render(true, null, "workspace-1");
  await type(t("projects.name"), "Zeta");
  const betaFolders = recordFolders.get(beta.id) ?? [];
  recordFolders.delete(beta.id);
  await linkMatter("Beta");
  const offer = makeForMatter("Beta");
  assert.ok(offer, "The matter without a folder is offered one");
  await act(async () => offer.click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  const legalStorageRow = [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === `${t("files.legalwork_storage")}${t("project_folders.legal_storage_hint")}`);
  assert.ok(legalStorageRow, "The user chooses where the folder goes");
  await act(async () => legalStorageRow.click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.equal(input(t("folders.new_folder_name")).value, "Beta", "The new folder starts with the matter's name");
  await act(async () => button(t("filing.create")).click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.deepEqual(folderNames(), ["Beta"]);
  assert.deepEqual(folderLinks.at(-1), { workspaceId: "workspace-1", storageId: "firm", path: "Beta", record: { directoryId: "local:fixture", objectId: "matters", recordId: beta.id } }, "The new folder is linked to its matter");
  assert.equal(makeForMatter("Beta"), undefined, "Once the user chose a folder, nothing is offered");
  recordFolders.set(beta.id, betaFolders);
  // A matter picked for a project without a name names it, unless the matter has a project already;
  // and that name follows the matters until the user changes it.
  store.saveRecord("local", actor, { objectId: "projects", revision: 0, values: { name: "Beta's project", matters: [beta.id] } });
  await render(false);
  await render();
  const projectNameNow = () => input(t("projects.name")).value;
  await linkMatter("Beta");
  assert.equal(projectNameNow(), "", "A matter that has a project does not name another one");
  await linkMatter("Alpha");
  assert.equal(projectNameNow(), "Alpha", "A selected matter without a project names a project without a name");
  await unlinkMatter("Alpha");
  assert.equal(projectNameNow(), "", "Unlinked, the name it gave goes again");
  await linkMatter("Alpha");
  await linkMatter("Shared name");
  assert.equal(projectNameNow(), "Alpha", "The first matter that may names the project");
  await unlinkMatter("Alpha");
  assert.equal(projectNameNow(), "Shared name", "Another first matter replaces a name a matter gave");
  await type(t("projects.name"), "Alpha claim");
  await unlinkMatter("Shared name");
  assert.equal(projectNameNow(), "Alpha claim", "An edited name stays");
  await render(false);
  await render();
  await type(t("projects.name"), "Typed name");
  await linkMatter("Alpha");
  assert.equal(projectNameNow(), "Typed name", "A typed name stays");
  await render(false);
  modern=true;
  recordFolders.clear();
  await act(async()=>{ await cache.invalidateQueries({queryKey:["back-office",client.baseUrl,"auto"]}); });
  await render(true,null,"workspace-1");
  await type(t("projects.name"),"New filing");
  assert.equal(button(t("projects.create")).disabled,true);
  await linkMatter("Alpha");
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,80));});
  assert.equal(filing.length,0);
  assert.equal(document.querySelector('select[aria-label="Link visibility"]'), null);
  await act(async()=>button(t("projects.create")).click());
  assert.equal(filing.at(-1)?.recordId,alpha.id);
  assert.equal(filing.at(-1)?.action,"provision");
  assert.deepEqual(submissions.at(-1)?.folders,[{kind:"legal-storage",folderId:madeFolderId}]);
  // An inherited folder remains with the matter that brought it, regardless of order.
  const secondClient = store.saveRecord("local",actor,{objectId:"clients",revision:0,values:{name:"Other client"}});
  const other = store.saveRecord("local",actor,{objectId:"matters",revision:0,values:{name:"Omega",clients:[secondClient.id],requiredDetail:"Legal"}});
  recordFolders.set(other.id, [{kind:"legal-storage",folderId:clientsFolderId,path:"Other/Omega",name:"Omega"}]);
  const reopen = async () => {
    await render(false);
    await render(true,null,"workspace-1");
    await type(t("projects.name"),"Two clients");
  };
  const settle = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 280)); });
  filing.length=0;
  await reopen();
  await linkMatter("Alpha");
  await linkMatter("Omega");
  await settle();
  const consent = [...document.querySelectorAll("label")].find(el => el.textContent?.includes(t("filing.use_for",{folder:"Omega",matter:"Alpha"})));
  assert.equal(consent?.querySelector("input")?.checked,false);
  await act(async()=>button(t("projects.create")).click());
  assert.equal(filing.length,0);
  assert.deepEqual(submissions.at(-1)?.folders,[{kind:"legal-storage",folderId:clientsFolderId}]);
  await reopen();
  await linkMatter("Omega");
  await linkMatter("Alpha");
  await settle();
  await act(async()=>button(t("folders.choose_folder")).click());
  await settle();
  assert.ok(document.body.textContent?.includes(t("filing.choose_for",{name:"Alpha"})));
  await act(async()=>button(t("filing.create")).click());
  await settle();
  assert.equal(filing.length,0, "A reviewed change stays in the draft until project creation");
  await act(async()=>button(t("projects.create")).click());
  assert.equal(filing.at(-1)?.recordId,alpha.id);
  assert.equal(filing.at(-1)?.action,"provision");
  assert.deepEqual(submissions.at(-1)?.folders,[{kind:"legal-storage",folderId:clientsFolderId},{kind:"legal-storage",folderId:madeFolderId}]);
  exists=true;
  await reopen();
  await linkMatter("Alpha");
  await settle();
  assert.equal(button(t("projects.create")).disabled,true);
  assert.ok(document.body.textContent?.includes(t("filing.folder_exists")));
  await act(async()=>button(t("folders.choose_folder")).click());
  await settle();
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].filter(el=>el.textContent?.trim()===t("folders.choose_folder")).at(-1);
  assert.ok(confirm);
  await act(async()=>confirm.click());
  await settle();
  await act(async()=>button(t("projects.create")).click());
  assert.equal(filing.at(-1)?.recordId,alpha.id);
  assert.equal(filing.at(-1)?.action,"attach");
  exists = false;
  await reopen();
  filing.length = 0;
  rejectProject = true;
  await linkMatter("Alpha");
  await settle();
  await act(async () => button(t("projects.create")).click());
  await settle();
  assert.ok(document.body.textContent?.includes("Workspace unavailable"));
  assert.deepEqual(folderNames(), ["Alpha"]);
  rejectProject = false;
  const previous = submissions.length;
  await act(async () => button(t("projects.create")).click());
  assert.equal(submissions.length, previous + 1);
  assert.equal(filing.length, 1, "Retrying a failed project does not create its matter folder twice");
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind:"legal-storage", folderId:madeFolderId }]);
  console.log("Project matter flow passed");
} finally {
  await act(async () => root.unmount());
  cache.clear(); store.close(); await window.happyDOM.close();
}
