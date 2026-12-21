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
let automatic = true;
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
    ? { entries: path === "Akten" ? [{ path: "Akten/Invoices", name: "Invoices", kind: "folder" as const, size: null, modifiedAt: null }]
      : path ? [] : [{ path: "Akten", name: "Akten", kind: "folder" as const, size: null, modifiedAt: null }, { path: "Vollmacht.pdf", name: "Vollmacht.pdf", kind: "file" as const, size: 10, modifiedAt: null }, ...madeFolders.get(path) ?? []], folder: {} }
    : ({ entries: [...(path ? [] : [{ path: "Clients", name: "Clients", kind: "folder" as const, size: null, modifiedAt: null, id: clientsFolderId }]), ...madeFolders.get(path) ?? []], folder: { permission: "manager" as const } }),
  createStorageFolder: async (_workspaceId: string, _id: string, path: string) => {
    const parent = path.split("/").slice(0, -1).join("/");
    madeFolders.set(parent, [...madeFolders.get(parent) ?? [], { path, name: path.split("/").at(-1) ?? path, kind: "folder", size: null, modifiedAt: null, id: `made:${path}` }]);
    return { ok: true as const };
  },
  backOffice: async (path: string, options?: { body?: unknown }) => {
    if (path.startsWith("?")) return { scope: "local", directoryId: "local:fixture", model: modern ? { ...store.model("local"), objects: store.model("local").objects.map(object =>
      !automatic && object.id === "matters" ? { ...object, folderFields: [{ id: "folders", label: "Folders", automatic: false }] } :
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
async function press(target: HTMLElement, key: string, metaKey = false) {
  const event = new window.KeyboardEvent("keydown", { key, metaKey, bubbles: true, cancelable: true });
  await act(async () => { target.dispatchEvent(event); });
  await settle();
  if (key === "Enter") assert.ok(event.defaultPrevented, "Enter must not implicitly submit the form");
}
async function reopen() {
  await render(false); cache.clear(); await render(); await settle();
}
const create = async () => {
  const count = submissions.length;
  await click(t("projects.create"));
  if (!rejectProject) assert.equal(submissions.length, count + 1, text().slice(-800));
};
const options = () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
const choose = async (label: string, match: string, cta = "Connect") => {
  await type(label, match);
  const el = options().find(item => item.textContent?.includes(match) && item.textContent.includes(cta));
  assert.ok(el, `${match} / ${cta}: ${text().slice(-800)}`);
  await click(el); await settle(260);
};
const select = async (matter: string) => choose("Matter name", matter);
const byLabel = (label: string) => {
  const el = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(el => el.getAttribute("aria-label") === label);
  assert.ok(el, label + ": " + text().slice(-600)); return el;
};
const folderChips = () => Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"]'));
/** A folder chip shows its name and its full path on hover. */
const folderPaths = () => folderChips().map(chip => chip.title);
const editFolder = (index = 0) => {
  const chip = folderChips().at(index);
  assert.ok(chip, "folder chip: " + text().slice(-600)); return click(chip);
};
const addFolder = (name: string) => click(byLabel(t("projects.new.add_folder", { name })));
const editSuggestion = () => click(byLabel(t("projects.new.edit_path")));
/** A suggested folder is a chip with its full path on hover. */
const suggestion = () => document.querySelector<HTMLButtonElement>(`button[aria-label="${t("projects.new.edit_path")}"]`)?.title ?? "";
const removeFolder = (name: string) => click(byLabel(t("projects.new.remove_folder", { name })));
const openFolders = async () => {
  await click(input("Folders"));
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
  const list = document.getElementById(input("Folders").getAttribute("aria-controls") ?? "");
  assert.ok(list && !list.closest("form"), "The dropdown floats outside the project form");
  assert.equal(input("Folders").getAttribute("aria-expanded"), "true");
};
try {
  setLocale("en");
  await reopen();
  const title = () => document.querySelector('[data-slot="dialog-title"]')?.textContent;
  assert.equal(title(), "Create a project");
  assert.ok(input("Project name"));
  for (const [label, field] of [["Matter", "Matter name"], ["Client", "Client name"], ["Folders", "Folders"]]) {
    const row = Array.from(document.querySelectorAll("label")).find(item => item.textContent === label);
    assert.ok(row, `Missing ${label} row`);
    assert.equal(row.control, input(field), `Clicking ${label} targets the inline search`);
  }
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
  assert.ok(button("Create project").disabled);
  await type("Project name", "Internal");
  assert.equal(input("Matter name").placeholder, "Create “Internal”");
  await press(input("Project name"), "Enter");
  assert.equal(submissions.length, 0);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  assert.ok(dialog);
  await act(async () => { dialog.focus(); });
  await press(dialog, "Enter");
  assert.deepEqual(submissions.at(-1), { name: "Internal", templateLanguage: "en", folderMode: "default" });

  await reopen(); await type("Project name", "ABC");
  await press(input("Project name"), "Enter", true);
  assert.deepEqual(submissions.at(-1), { name: "ABC", templateLanguage: "en", folderMode: "default" });

  await reopen(); await type("Project name", "ABC");
  await press(input("Project name"), "ArrowDown");
  await press(input("Project name"), "ArrowDown");
  await press(input("Project name"), "Enter");
  assert.ok(byLabel(t("project_folders.remove_named", { name: "ABC GmbH" })));
  assert.equal(input("Project name").value, "ABC");
  assert.equal(submissions.length, 2);

  // Without an exact match, the name as typed comes first. Enter keeps it.
  await reopen(); await type("Project name", "ABC");
  const [typedOption, matterOption, clientOption] = options();
  assert.equal(typedOption.textContent, "ABC");
  await press(input("Project name"), "Enter");
  assert.equal(input("Project name").value, "ABC");
  assert.equal(input("Project name").getAttribute("aria-expanded"), "false", text().slice(-300));
  assert.equal(submissions.length, 2);
  // An exact match comes first instead.
  await type("Project name", "Alpha");
  assert.ok(options()[0]?.textContent?.startsWith("Alpha"), text().slice(-400));
  assert.ok(!options().some(option => option.textContent === "Alpha"));
  await type("Project name", "ABC");
  assert.ok(matterOption.textContent?.includes("ABC GmbH · 2026/042"));
  assert.ok(!matterOption.textContent?.includes("Matter"));
  assert.ok(clientOption.textContent?.includes("ABC GmbH") && !clientOption.textContent.includes("Client"));
  assert.equal(clientOption.querySelector('[role="img"]')?.getAttribute("aria-label"), "Client");
  await press(input("Project name"), "ArrowDown");
  await press(input("Project name"), "Enter"); await settle(260);
  assert.equal(input("Project name").value, "Alpha");
  assert.ok(text().includes("ABC GmbH"));
  // A field holding a record shows only a plus for the next one.
  assert.equal(input("Client name").placeholder, "");
  assert.equal(input("Matter name").placeholder, "");
  const removeRecord = (name: string) => byLabel(t("project_folders.remove_named", { name }));
  assert.ok(removeRecord("ABC GmbH"));
  // A missing matter folder is only suggested. It is planned once chosen and created with the project.
  assert.equal(suggestion(), `${t("projects.new.suggested_new")} · Legal storage / ABC / Alpha`, text().slice(-500));
  assert.equal(byLabel(t("projects.new.add_folder", { name: "Alpha" })).textContent, t("projects.new.create"));
  assert.equal(input("Folders").placeholder, "");
  await addFolder("Alpha");
  assert.equal(input("Folders").placeholder, "");
  assert.equal(suggestion(), "");
  await editFolder();
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
  await act(async () => { input("Folders").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await settle();
  await removeFolder("Alpha");
  await create();
  assert.deepEqual(submissions.at(-1)?.matters?.recordIds, [alpha.id]);
  assert.deepEqual(submissions.at(-1)?.projectFields?.[0].value, { directoryId: "local:fixture", recordIds: [abc.id] });
  assert.equal(recordWrites, 0); assert.equal(filing.length, 0);

  await reopen(); await select("Beta");
  assert.equal(input("Project name").value, "Beta");
  await create();
  assert.equal(submissions.at(-1)?.folderMode, "default");
  assert.equal(recordWrites, 0); assert.equal(filing.length, 0);
  const firstFolder: RecordFolder = { kind: "legal-storage", name: "Clients", path: "Clients", folderId: clientsFolderId };
  recordFolders.set(abc.id, [firstFolder]);
  await reopen(); await type("Project name", "ABC");
  await click(options().find(item => item.textContent?.startsWith("ABC GmbH"))!); await settle();
  assert.equal(input("Project name").value, "ABC");
  await openFolders();
  assert.ok(text().includes("Client folder"));
  await create();
  assert.equal(submissions.at(-1)?.matters, undefined);
  assert.equal(submissions.at(-1)?.folderMode, "default", "A suggested client folder requires an explicit connection");
  assert.deepEqual(submissions.at(-1)?.projectFields?.[0].value, { directoryId: "local:fixture", recordIds: [abc.id] });

  await reopen(); await type("Project name", "Advisory"); await choose("Client name", "ABC GmbH");
  await openFolders(); await addFolder("Clients"); await create();
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind: "legal-storage", folderId: clientsFolderId }]);
  assert.equal(submissions.at(-1)?.name, "Advisory");
  recordFolders.clear();

  await reopen(); await choose("Project name", "Clients");
  assert.equal(input("Project name").value, "Clients");
  await type("Folders", "Akten"); await addFolder("Akten");
  await editFolder(-1);
  await click(t("filing.make_main")); await create();
  assert.deepEqual(submissions.at(-1)?.folders, [
    { kind:"local", path:"/Users/test/Nextcloud/Akten" }, { kind:"legal-storage", folderId:clientsFolderId },
  ]);
  assert.equal(recordWrites, 0);

  const other = store.saveRecord("local", actor, { objectId: "clients", revision: 0, values: { name: "Another client" } });
  // Matter clients can be removed from this project, without editing the source matter.
  await reopen(); await select("Alpha"); await select("Beta");
  assert.equal(input("Project name").value, "Alpha");
  await click(removeRecord("ABC GmbH"));
  // A matter without a client gets no folder suggestion and says why.
  assert.ok(text().includes(t("projects.new.folder_needs_client", { name: "Beta" })), text().slice(-500));
  await create();
  assert.deepEqual(submissions.at(-1)?.matters?.recordIds, [alpha.id, beta.id]);
  assert.equal(submissions.at(-1)?.projectFields, undefined);
  assert.deepEqual(store.raw("local", alpha.id)?.values.clients, [abc.id]);
  assert.equal(recordWrites, 0);

  const gamma = store.saveRecord("local", actor, { objectId: "matters", revision: 0,
    values: { name: "Gamma", clients: [abc.id, other.id], requiredDetail: "Legal" } });
  recordFolders.set(gamma.id, [firstFolder]);
  recordFolders.set(alpha.id, [firstFolder]);
  await reopen(); await select("Alpha"); await select("Gamma");
  assert.equal(document.querySelectorAll('[title="ABC GmbH"]').length, 1);
  await click(removeRecord("ABC GmbH")); await choose("Client name", "ABC GmbH");
  await click(removeRecord("Alpha")); await settle(260);
  await create();
  assert.deepEqual(submissions.at(-1)?.matters?.recordIds, [gamma.id]);
  assert.deepEqual(submissions.at(-1)?.projectFields?.[0].value, { directoryId: "local:fixture", recordIds: [abc.id, other.id] });
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind:"legal-storage", folderId:clientsFolderId }]);
  assert.equal(recordWrites, 0);
  recordFolders.clear();

  recordFolders.set(alpha.id, [firstFolder, { kind:"local", path:"/Users/test/Nextcloud/Akten/Alpha", name:"Alpha", private:true }]);
  await reopen(); await select("Alpha"); await choose("Client name", "Another client");
  assert.ok(text().includes("Clients"));
  await create();
  assert.deepEqual(submissions.at(-1)?.projectFields?.[0].value, { directoryId: "local:fixture", recordIds: [abc.id, other.id] });
  assert.deepEqual(store.raw("local", alpha.id)?.values.clients, [abc.id]);
  assert.equal(recordWrites, 0);
  assert.deepEqual(submissions.at(-1)?.folders, [
    { kind:"legal-storage", folderId:clientsFolderId }, { kind:"local", path:"/Users/test/Nextcloud/Akten/Alpha", private:true },
  ]);
  recordFolders.clear();
  store.saveRecord("local", actor, { objectId: "projects", revision: 0, values: { name: "Beta's project", matters: [beta.id] } });
  await reopen(); await choose("Project name", "Beta");
  assert.equal(input("Project name").value, "Beta – Project 2");
  await type("Project name", "Second project");
  await choose("Client name", "ABC GmbH");
  assert.equal(recordWrites, 0); assert.equal(filing.length, 0);
  assert.ok(!folderChips().length, "A client does not add a new folder by itself");
  await addFolder("Alpha"); // The fixture suggests ABC/Alpha for every saved matter.
  assert.ok(folderChips().length);
  await create();
  assert.deepEqual(store.raw("local", beta.id)?.values.clients, [abc.id]);
  assert.deepEqual(submissions.at(-1)?.projectFields?.[0].value, { directoryId: "local:fixture", recordIds: [abc.id] });
  assert.equal(submissions.at(-1)?.name, "Second project");
  assert.equal(filing.at(-1)?.action, "provision");
  const before = recordWrites;

  await reopen(); await type("Project name", "Appeal");
  await act(async () => { input("Matter name").focus(); }); await settle(260); await settle();
  assert.ok(options()[0]?.textContent?.includes("Appeal"), text().slice(-440));
  await press(input("Matter name"), "Enter"); await type("Required detail", "Civil");
  // The firm's folders need a client, so a new matter without one says so instead of suggesting nothing.
  assert.ok(text().includes(t("projects.new.folder_needs_client", { name: "Appeal" })), text().slice(-500));
  await type("Client name", "Forest GmbH"); await press(input("Client name"), "Enter"); await settle(260);
  assert.equal(suggestion(), `${t("projects.new.suggested_new")} · Legal storage / Forest GmbH / Appeal`, text().slice(-500));
  assert.ok(!folderChips().length);
  assert.equal(recordWrites, before); assert.equal(filing.length, 1);
  await create();
  const id = submissions.at(-1)?.matters?.recordIds[0]; assert.ok(id);
  const row = store.raw("local", id);
  assert.equal(row?.values.name, "Appeal"); assert.equal(row?.values.requiredDetail, "Civil");
  const ids = row?.values.clients;
  assert.ok(Array.isArray(ids) && typeof ids[0] === "string");
  assert.equal(store.raw("local", ids[0])?.values.name, "Forest GmbH");
  assert.equal(recordWrites, before + 2); assert.equal(filing.length, 1);
  assert.equal(submissions.at(-1)?.folderMode, "default");
  assert.deepEqual(submissions.at(-1)?.projectFields?.[0].value, { directoryId: "local:fixture", recordIds: ids });

  await reopen(); await type("Project name", "Draft"); await choose("Matter name", "Draft", "Create");
  await choose("Client name", "New group", "Create"); await click(t("common.close"));
  assert.equal(closeRequests, 1); assert.equal(recordWrites, before + 2); assert.equal(filing.length, 1);

  // A suggested path for a new matter can be edited before any record or folder exists.
  await reopen(); await choose("Matter name", "Original", "Create"); await type("Required detail", "Civil");
  await choose("Client name", "ABC GmbH");
  assert.ok(suggestion().includes("ABC GmbH / Original"), suggestion());
  await editSuggestion(); await settle(260);
  await type(t("folders.new_folder_name"), "Different");
  await click(t("projects.new.use_path")); await settle(270);
  assert.ok(text().includes("Different"), text().slice(-440));
  await editFolder(); await settle(260);
  assert.equal(input(t("folders.new_folder_name")).value, "Different");
  await act(async () => { input(t("folders.new_folder_name")).dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await settle();
  assert.equal(input("Folders").getAttribute("aria-expanded"), "false");
  assert.equal(closeRequests, 1);
  assert.equal(recordWrites, before + 2); assert.equal(filing.length, 1);
  await create();
  const provision = filing.at(-1);
  assert.ok(provision?.action === "provision");
  assert.deepEqual(provision.destination, { storageId: "firm", path: "ABC GmbH/Different" });
  assert.equal(recordWrites, before + 3);

  await reopen(); await type("Project name", "Project only"); await openFolders();
  await click(t("files.legalwork_storage"));
  await click(t("files.new_folder")); await type(t("folders.new_folder_name"), "Project only");
  await click(t("projects.new.use_path")); assert.equal(madeFolders.size, 0);
  await create();
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind: "legal-storage", folderId: "made:Project only" }]);

  // A new folder can be opened to add more new folders inside. The project creates all of them, outermost first.
  await reopen(); await type("Project name", "Nested"); await openFolders();
  await click(t("files.legalwork_storage"));
  await click(t("files.new_folder")); await type(t("folders.new_folder_name"), "Outer");
  await click(byLabel(t("folders.open_named", { name: "Outer" })));
  assert.ok(text().includes(t("projects.new.new_folder_here")), text().slice(-400));
  await click(t("files.new_folder")); await type(t("folders.new_folder_name"), "Inner");
  await click(byLabel(t("folders.open_named", { name: "Inner" })));
  await click(t("folders.use_folder"));
  assert.deepEqual(folderPaths(), ["Legal storage / Outer / Inner"]);
  assert.equal(madeFolders.has("Outer"), false);
  await create();
  assert.ok(madeFolders.get("")?.some(folder => folder.path === "Outer"));
  assert.deepEqual(madeFolders.get("Outer")?.map(folder => folder.path), ["Outer/Inner"]);
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind: "legal-storage", folderId: "made:Outer/Inner" }]);

  // A suggested matter folder can move into a new folder too.
  await reopen(); await choose("Matter name", "Lease", "Create"); await type("Required detail", "Civil");
  await choose("Client name", "ABC GmbH");
  await editSuggestion(); await settle(260);
  await type(t("folders.new_folder_name"), "2026");
  await click(byLabel(t("folders.open_named", { name: "2026" }))); await settle(260);
  await click(t("files.new_folder")); await type(t("folders.new_folder_name"), "Lease"); await settle(260);
  await click(t("projects.new.use_path")); await settle(270);
  assert.deepEqual(folderPaths(), ["Legal storage / ABC GmbH / 2026 / Lease"]);
  await create();
  assert.deepEqual(filing.at(-1)?.destination, { storageId: "firm", path: "ABC GmbH/2026/Lease" });

  exists = true;
  await reopen(); await select("Alpha");
  assert.equal(suggestion(), `${t("projects.new.suggested_existing")} · Legal storage / ABC / Alpha`, text().slice(-400));
  await addFolder("Alpha"); await create();
  assert.equal(filing.at(-1)?.action, "attach");
  exists = false; rejectProject = true;
  await reopen(); await select("Alpha"); await settle(260); await addFolder("Alpha");
  const count = filing.length;
  await create(); await settle();
  assert.ok(text().includes("Workspace unavailable"), text().slice(-500));
  rejectProject = false;
  await create();
  assert.equal(filing.length, count + 1);
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind: "legal-storage", folderId: madeFolderId }]);

  recordFolders.clear();
  folderLoadError = true;
  await reopen(); await select("Alpha");
  assert.ok(text().includes(t("projects.new.load_folders")));
  await click(t("projects.new.skip_folders")); await create();
  assert.equal(submissions.at(-1)?.folderMode, "default");
  folderLoadError = false; required = true;
  await reopen(); await type("Project name", "Title"); assert.ok(button("Create project").disabled);
  await select("Alpha"); assert.equal(input("Project name").value, "Title"); await create();
  required = false; modern = false; await reopen(); await select("Alpha");
  assert.ok(text().includes(t("filing.create_for", { name: "Alpha" })));
  await click(t("projects.new.choose_location"));
  await click("Nextcloud");
  await settle(260);
  assert.equal(input(t("folders.new_folder_name")).value, "Alpha");
  await click(t("projects.new.use_path"));
  assert.deepEqual(legacyLinks, []);
  await create();
  assert.deepEqual(legacyLinks, [{ directoryId: "local:fixture", objectId: "matters", recordId: alpha.id }]);
  modern = true;
  await reopen(); await choose("Matter name", "Purchase", "Create"); await choose("Matter name", "Sale", "Create");
  await type("Purchase · Required detail", "Buyer"); await type("Sale · Required detail", "Seller");
  await choose("Client name", "ABC GmbH"); await create();
  const drafts = submissions.at(-1)?.matters?.recordIds.map(id => store.raw("local", id)?.values);
  assert.deepEqual(drafts?.map(row => [row?.name, row?.requiredDetail, row?.clients]), [
    ["Purchase", "Buyer", [abc.id]], ["Sale", "Seller", [abc.id]],
  ]);
  await reopen(); await type("Project name", "Billing"); await type("Folders", "Nextcloud");
  await click("Nextcloud");
  const folder = byLabel(t("folders.open_named", { name: "Akten" }));
  assert.equal(folder.closest('[role="option"]')?.textContent, "Akten");
  assert.ok(folder.querySelector(".lucide-chevron-right"));
  await click(folder);
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
  assert.equal(input("Folders").getAttribute("aria-expanded"), "true");
  await addFolder("Invoices");
  // Without a search, the list offers the locations only, not folders opened before.
  await openFolders();
  assert.ok(!options().some(option => option.textContent?.includes("Akten")), text().slice(-300));
  await create();
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind: "local", path: "/Users/test/Nextcloud/Akten/Invoices" }]);
  await reopen(); await type("Project name", "Billing"); await type("Folders", "Invoices"); await settle(100);
  await press(input("Folders"), "Enter"); await create();
  assert.deepEqual(submissions.at(-1)?.folders, [{ kind: "local", path: "/Users/test/Nextcloud/Akten/Invoices" }]);
  automatic = false;
  const beforeManual = filing.length;
  await reopen(); await select("Alpha"); await create();
  assert.equal(submissions.at(-1)?.folderMode, "default");
  assert.equal(filing.length, beforeManual, "Disabling automatic filing keeps a suggestion optional");
  await reopen(); await select("Alpha"); await editSuggestion();
  await settle(260); await click(t("projects.new.use_path")); await settle(260);
  assert.equal(filing.length, beforeManual, "An inline edit only stages the choice");
  await create(); assert.equal(filing.length, beforeManual + 1);
  console.log("Project matter flow passed");
} finally {
  await act(async () => root.unmount());
  cache.clear(); store.close(); await window.happyDOM.close();
}
