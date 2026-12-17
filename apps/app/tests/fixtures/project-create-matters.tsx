import { answerRecordQuery } from "./back-office-query";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import type { CreateProjectInput } from "../../src/react-app/domains/workspace/create-project-modal";
import type { FolderFieldRequest, FolderLink, RecordFolder } from "@legalwork/types/file-storage";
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
const { BackOfficeFieldSchema, BackOfficeCreateBatchSchema, z } = await import("@legalwork/types/back-office");
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { CreateProjectModal } = await import("../../src/react-app/domains/workspace/create-project-modal");
const { t, setLocale } = await import("../../src/i18n");
const store = new BackOfficeStore(await openSqlite(":memory:"));
const actor = { userId: "owner", model: true, edit: true, finance: true };
const model = store.model("local");
store.saveModel("local", actor, { ...model, objects: model.objects.map(object => object.id === "matters" ? {
  ...object, fields: [...object.fields, BackOfficeFieldSchema.parse({ id: "requiredDetail", label: "Required detail", type: "text", required: true })],
} : object) }, model.revision);
const abc = store.saveRecord("local", actor, { objectId: "clients", revision: 0, values: { name: "ABC GmbH" } });
const alpha = store.saveRecord("local", actor, { objectId: "matters", revision: 0, values: { name: "Alpha", clients: [abc.id], fileNumber: "2026/042", requiredDetail: "Legal" } });
const beta = store.saveRecord("local", actor, { objectId: "matters", revision: 0, values: { name: "Beta", requiredDetail: "Legal" } });
store.saveRecord("local", actor, { objectId: "matters", revision: 0, archived: true, values: { name: "Archived case", requiredDetail: "Legal" } });
let recordWrites = 0;
const clientsFolderId = crypto.randomUUID();
/** Folders made in the picker, by the path of the folder they are in. */
const madeFolders = new Map<string, { path: string; name: string; kind: "folder"; size: null; modifiedAt: null; id: string }[]>();
/** The folders that name a matter, by its id. */
const recordFolders = new Map<string, RecordFolder[]>();
let modern = true;
let required = false;
const filing: FolderFieldRequest[] = [];
const madeFolderId = crypto.randomUUID();
const legacyLinks: FolderLink[] = [];
let exists = false;
let rejectProject = false;
let folderLoadError = false;
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  folderFields: async (_id: string, request: FolderFieldRequest) => {
    if (request.action === "list") return { entries: [] };
    if (request.action === "preview") {
      const location = request.destination ?? {storageId:"firm",path:request.draftMatter ? [request.draftMatter.client?.name ?? "ABC GmbH",request.draftMatter.name].join("/") : "ABC/Alpha"};
      return { entries:[], preview:{ status:exists ? "folder" as const : "new" as const, locations:[location],targetIndex:0,
        pendingParents:[],token:"b".repeat(64) } };
    }
    filing.push(request);
    if (rejectProject) recordFolders.set(request.recordId, [{ kind:"legal-storage", name:"Alpha", path:"ABC/Alpha", folderId:madeFolderId }]);
    return {entries:[{fieldId:"folders",linkId:crypto.randomUUID(),owned:true,revision:1,primary:true,visibility:"inherited" as const,folder:{kind:"legal-storage" as const,name:"Alpha",path:"ABC/Alpha",folderId:madeFolderId}}]};
  },
  setStorageFolderLink: async (_workspace: string, _storage: string, _path: string, link: FolderLink | null) => {
    if (link) legacyLinks.push(link);
    return {};
  },
  recordFolders: async (_workspaceId: string, record: FolderLink) => {
    if (folderLoadError) throw new Error("Storage unavailable");
    return { folders: recordFolders.get(record.recordId) ?? [] };
  },
  projectFolderSources: async () => ({ sources: [] }),
  listWorkspaces: async () => ({ items: [] }),
  storageRoots: async () => ({ roots: [{ id: "firm", name: "Legal storage", kind: "firm" as const, writable: true },
    { id: "disk:nextcloud", name: "Nextcloud", kind: "disk" as const, service: "Nextcloud", writable: true, localPath: "/Users/test/Nextcloud" }] }),
  storageChildren: async (_workspaceId: string, id: string, path: string) => id === "disk:nextcloud"
    ? { entries: path ? [] : [{ path: "Akten", name: "Akten", kind: "folder" as const, size: null, modifiedAt: null }, { path: "Vollmacht.pdf", name: "Vollmacht.pdf", kind: "file" as const, size: 10, modifiedAt: null }, ...madeFolders.get(path) ?? []], folder: {} }
    : ({ entries: [...(path ? [] : [{ path: "Clients", name: "Clients", kind: "folder" as const, size: null, modifiedAt: null, id: clientsFolderId }]), ...madeFolders.get(path) ?? []], folder: { permission: "manager" as const } }),
  createStorageFolder: async (_workspaceId: string, _id: string, path: string) => {
    const parent = path.split("/").slice(0, -1).join("/");
    madeFolders.set(parent, [...madeFolders.get(parent) ?? [], { path, name: path.split("/").at(-1) ?? path, kind: "folder", size: null, modifiedAt: null, id: `made:${path}` }]);
    return { ok: true as const };
  },
  backOffice: async (path: string, options?: { body?: unknown }) => {
    if (path.startsWith("?")) return { scope: "local", directoryId: "local:fixture", model: modern ? { ...store.model("local"), objects: store.model("local").objects.map(object =>
      required && object.id === "projects" ? { ...object, folderFields: [{ id: "folders", label: "Folders", requireMatter: true }] } : object) } : {...store.model("local"),templateVersion:13},
      views: [], permissions: actor, sync: { enabled: false, cursor: 0, pending: 0, error: null } };
    const answer = answerRecordQuery(store, "local", actor, path, options?.body);
    if (answer) return answer;
    if (path === "/records/batch") {
      const { records } = BackOfficeCreateBatchSchema.extend({ expectedUserId: z.literal(actor.userId), expectedPrincipalKey: z.string().optional() }).parse(options?.body);
      store.transaction(() => {
        for (const record of records) store.saveRecord("local",actor,{ ...record, revision: 0, create: true });
      });
      recordWrites += records.length;
      return { processed: records.length };
    }
    if (path === "/projects") return { projects: [] };
    if (path === "/records" && options?.body) { recordWrites++; return { record: store.saveRecord("local", actor, options.body) }; }
    throw new Error(`Unexpected request ${path}`);
  },
};
const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1000 } } });
const host = document.createElement("div"); document.body.append(host);
const root = createRoot(host);
const submissions: CreateProjectInput[] = [];
let closeRequests = 0;
async function render(open = true, error: string | null = null, workspaceId = "workspace-1") {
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
const text = () => document.body.textContent ?? "";
async function settle(ms = 20) {
  for (const delay of [ms, 10]) await act(async () => { await new Promise(resolve => setTimeout(resolve, delay)); });
}
async function click(element: HTMLElement | string) {
  const target = typeof element === "string" ? button(element) : element;
  assert.ok(!target.hasAttribute("disabled"), `Disabled ${target.textContent}: ${text().slice(-800)}`);
  await act(async () => target.click());
  await settle();
}
async function reopen() {
  await render(false); cache.clear(); await render(); await settle();
}
const next = () => click(t("common.continue"));
const create = async () => {
  const count = submissions.length;
  await click(t("projects.create"));
  if (!rejectProject) assert.equal(submissions.length, count + 1, text().slice(-800));
};
const select = async (id: string) => {
  const row = document.getElementById("pick-" + id); assert.ok(row, text().slice(-650));
  await click(row); await next(); await settle();
};
const byLabel = (label: string) => {
  const el = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(el => el.getAttribute("aria-label") === label);
  assert.ok(el, label + ": " + text().slice(-600)); return el;
};
try {
  setLocale("en");
  await reopen();
  const title = () => document.querySelector('[data-slot="dialog-title"]')?.textContent;
  assert.equal(title(), "Create a project");
  assert.ok(text().includes("Connect a matter"));
  const skip = button("Continue without a matter");
  assert.ok(skip.compareDocumentPosition(input(t("projects.matters.search"))) & Node.DOCUMENT_POSITION_FOLLOWING);
  assert.ok(button("New matter"));
  assert.ok(!text().includes("How do you want to create your project?"));
  assert.equal(document.querySelector('input[aria-label="Project name"]'), null);
  assert.ok(button("Continue").disabled);
  assert.ok(!text().includes("Archived case"));
  assert.ok(!text().includes("Template"));
  assert.ok(!text().includes("Set up from existing files"));
  await click("Continue without a matter");
  assert.ok(!document.querySelector('input[aria-label="' + t("projects.matters.search") + '"]'));
  await type("Project name", "Internal");
  await create();
  assert.deepEqual(submissions.at(-1), { name: "Internal", templateId: null, templateLanguage: "en", folderMode: "default" });

  // An existing matter needs neither a client nor a matter folder. Extra project folders stay independent.
  await reopen(); await select(beta.id);
  assert.equal(input("Project name").value, "Beta");
  assert.ok(!text().includes("The project gets its own folder on this computer."));
  await create();
  assert.deepEqual(submissions.at(-1)?.matters?.recordIds, [beta.id]);
  assert.equal(submissions.at(-1)?.folderMode, "default");
  assert.equal(filing.length, 0);
  assert.equal(recordWrites, 0);

  folderLoadError = true;
  await reopen(); await select(beta.id);
  assert.ok(text().includes(t("projects.new.load_folders")));
  await click(t("projects.new.skip_folders"));
  await create();
  assert.deepEqual(submissions.at(-1)?.matters?.recordIds, [beta.id]);
  assert.equal(submissions.at(-1)?.folderMode, "default");
  folderLoadError = false;

  await reopen(); await select(beta.id); await click(t("project_folders.add_first"));
  await click(t("files.legalwork_storage") + t("project_folders.legal_storage_hint"));
  await click(t("files.new_folder"));
  await type(t("folders.new_folder_name"), "Project only");
  await click(t("projects.new.use_path"));
  assert.equal(madeFolders.size, 0);
  assert.ok(!text().includes("New folders and links will be saved when you create the project."));
  await create();
  assert.equal(madeFolders.get("")?.length, 1);
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind: "legal-storage", folderId: "made:Project only" }]);
  assert.deepEqual(submissions.at(-1)?.matters?.recordIds, [beta.id]);
  assert.equal(recordWrites, 0); assert.equal(filing.length, 0);

  recordFolders.set(alpha.id, [
    { kind: "legal-storage", name: "Clients", path: "Clients", folderId: clientsFolderId },
    { kind: "local", name: "Alpha", path: "/Users/test/Nextcloud/Akten/Alpha", private: true },
  ]);
  await reopen(); await select(alpha.id);
  await click(t("project_folders.add_another"));
  await click(t("files.legalwork_storage") + t("project_folders.legal_storage_hint"));
  await click("Project only");
  await click(t("folders.use_named", { name: "Project only" }));
  await click("Back"); await click("Continue without a matter");
  assert.equal(input("Project name").value, "");
  assert.ok(!text().includes("Clients"));
  await type("Project name", "Separate");
  await create();
  assert.equal(submissions.at(-1)?.matters, undefined);
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind: "legal-storage", folderId: "made:Project only" }]);

  await reopen();
  await type(t("projects.matters.search"), "ABC 042");
  assert.ok(text().includes("ABC GmbH · Ref. 2026/042"), text().slice(-400));
  await select(alpha.id);
  assert.equal(input("Project name").value, "Alpha");
  await type("Project name", "Negotiation");
  await click("Back"); await next();
  assert.equal(input("Project name").value, "Negotiation");
  await click(byLabel(t("filing.make_main")));
  await create();
  assert.deepEqual(submissions.at(-1)?.matters, { directoryId: "local:fixture", recordIds: [alpha.id] });
  assert.deepEqual(submissions.at(-1)?.folders, [
    { kind:"local", path:"/Users/test/Nextcloud/Akten/Alpha", private: true },
    { kind:"legal-storage", folderId:clientsFolderId },
  ]);
  store.saveRecord("local", actor, { objectId: "projects", revision: 0, values: { name: "Beta's project", matters: [beta.id] } });
  await reopen(); await select(beta.id);
  assert.equal(input("Project name").value, "");
  assert.ok(button(t("projects.create")).disabled);
  await type("Project name", "Second project");
  await click("Create matter folder");
  assert.ok(button("Continue").disabled, "An unfiled matter needs a client only when filing");
  assert.equal(title(), "Matter folder");
  assert.ok(!document.querySelector('input[aria-label="Project name"]'));
  await click(byLabel(t("filing.select_client")));
  assert.ok(Array.from(document.querySelectorAll('[data-slot="dialog-title"]')).some(el => el.textContent === "Choose client"));
  const abcOption = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(el => el.textContent?.includes("ABC GmbH"));
  assert.ok(abcOption, text().slice(-500)); await click(abcOption);
  await settle(260); await next();
  assert.equal(recordWrites, 0); assert.equal(filing.length, 0);
  await create();
  assert.deepEqual(store.raw("local", beta.id)?.values.clients, [abc.id]);
  assert.equal(filing.at(-1)?.action, "provision");
  assert.equal(filing.at(-1)?.recordId, beta.id);
  const before = recordWrites;

  await reopen(); await click("New matter"); await type("Matter name", "Appeal"); await type("Required detail", "Civil");
  await click("Choose existing");
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1, "The storage browser stays on the matter step");
  assert.equal(input("Matter name").value, "Appeal");
  await click("Clients");
  await click("No folder"); await click("Choose existing");
  assert.ok(text().includes("Legal storage / Clients"), text().slice(-700));
  await click("New client");
  assert.equal(title(), "New client");
  assert.ok(!document.querySelector('input[aria-label="Matter name"]'));
  await type("Client name", "Forest GmbH"); await next();
  assert.equal(title(), "New matter");
  assert.equal(input("Matter name").value, "Appeal");
  assert.ok(text().includes("Legal storage / Clients"));
  assert.equal(recordWrites, before);
  await next();
  assert.equal(input("Project name").value, "Appeal");
  await create();
  const id = submissions.at(-1)?.matters?.recordIds[0]; assert.ok(id, text().slice(-680));
  const row = store.raw("local", id);
  assert.equal(row?.values.name, "Appeal");
  assert.equal(row?.values.requiredDetail, "Civil");
  const ids = row?.values.clients;
  assert.ok(Array.isArray(ids) && typeof ids[0] === "string");
  assert.equal(store.raw("local", ids[0])?.values.name, "Forest GmbH");
  assert.equal(filing.at(-1)?.action, "attach");
  assert.equal(recordWrites, before + 2);

  await reopen(); await click("New matter"); await type("Matter name", "Draft"); await type("Required detail","Tax");
  await click("New client"); await type("Client name","New group"); await next(); await settle(250);
  assert.ok(text().includes("Legal storage / New group / Draft"), text().slice(-500));
  await next();
  assert.equal(input("Project name").value, "Draft");
  await click(t("common.close"));
  assert.ok(!text().includes("Discard this draft?"));
  assert.equal(closeRequests, 1); assert.equal(recordWrites, before + 2);
  assert.equal(filing.length, 2);

  await reopen(); await click("New matter"); await type("Matter name", "Research"); await type("Required detail","Research");
  await click("No folder"); await next();
  assert.ok(!text().includes("The project gets its own folder on this computer."));
  await click("Back");
  assert.ok(text().includes("Research"));
  await next(); await create();
  const researchId = submissions.at(-1)?.matters?.recordIds[0];
  assert.ok(researchId);
  assert.equal(store.raw("local", researchId)?.values.name, "Research");
  assert.equal(submissions.at(-1)?.folderMode, "default");
  assert.equal(filing.length, 2);

  recordFolders.clear(); exists = true;
  await reopen(); await select(alpha.id); await click("Create matter folder"); await settle(250);
  assert.ok(text().includes(t("filing.folder_exists")), text().slice(-480));
  await click(t("folders.choose_folder")); await next(); await create();
  assert.equal(filing.at(-1)?.action, "attach");
  exists = false; rejectProject = true;
  await reopen(); await select(alpha.id); await click("Create matter folder"); await settle(250); await next();
  const count = filing.length;
  await create(); await settle();
  assert.ok(text().includes("Workspace unavailable"), text().slice(-500));
  rejectProject = false;
  await create();
  assert.equal(filing.length, count + 1);
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind: "legal-storage", folderId: madeFolderId }]);

  // Editing a proposed path stages it, and reopening it starts at the edited path.
  recordFolders.clear();
  await reopen(); await click("New matter"); await type("Matter name", "Original"); await type("Required detail", "Civil");
  await click("Back"); await click("New matter");
  assert.equal(input("Matter name").value, "Original");
  await click("New client"); await type("Client name", "ABC GmbH");
  await click(t("projects.new.use_client")); await settle(260);
  assert.ok(text().includes("ABC GmbH / Original"));
  await type("Matter name", "Renamed");
  assert.ok(text().includes("ABC GmbH / Renamed"));
  const writes = recordWrites, filed = filing.length;
  await click("Edit path");
  await type(t("folders.new_folder_name"), "Different");
  await click(t("projects.new.use_path")); await settle(270);
  assert.ok(text().includes("ABC GmbH / Different"), text().slice(-440));
  await click("Edit path"); await settle(260);
  assert.equal(input(t("folders.new_folder_name")).value, "Different");
  await click("Cancel"); await next();
  assert.equal(input("Project name").value, "Renamed");
  assert.equal(recordWrites, writes); assert.equal(filing.length, filed);
  await create();
  const provision = filing.at(-1);
  assert.ok(provision?.action === "provision");
  assert.deepEqual(provision.destination, { storageId: "firm", path: "ABC GmbH/Different" });
  assert.equal(recordWrites, writes + 1);

  required = true; await reopen();
  assert.ok(!text().includes("Continue without a matter"));
  await select(alpha.id);
  const linksBefore = filing.length;
  await create();
  assert.deepEqual(submissions.at(-1)?.matters?.recordIds, [alpha.id]);
  assert.equal(submissions.at(-1)?.folderMode, "default");
  assert.equal(filing.length, linksBefore);
  required = false; modern = false; await reopen();
  await select(alpha.id);
  assert.ok(text().includes("Alpha"));
  await click("Create matter folder");
  await click("Nextcloud" + t("files.sync_folder_hint", { service: "Nextcloud" }));
  await settle(260);
  assert.equal(input(t("folders.new_folder_name")).value, "Alpha");
  await click(t("projects.new.use_path"));
  assert.deepEqual(legacyLinks, []);
  await create();
  assert.deepEqual(legacyLinks, [{ directoryId: "local:fixture", objectId: "matters", recordId: alpha.id }]);
  console.log("Project matter flow passed");
} finally {
  await act(async () => root.unmount());
  cache.clear(); store.close(); await window.happyDOM.close();
}
