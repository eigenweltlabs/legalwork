import assert from "node:assert/strict";
import { Window } from "happy-dom";
import type { FolderFieldRequest, FolderFieldResult } from "@legalwork/types/file-storage";
import { FolderDirectory } from "../../../server/src/back-office/folder-directory";
import { BackOfficeStore } from "../../../server/src/back-office/store";
import { answerRecordQuery } from "./back-office-query";
import { accessRuleState, modelWithAccessRule, recordSharing } from "../../../server/src/back-office/sharing";
import { memoryBackOfficeAuditStorage } from "../../../server/src/back-office/audit-storage";
import { openSqlite } from "../../../server/src/runtime-db";
import { BackOfficeObjectSchema, FolderFieldSchema, defaultBackOfficeModel, type BackOfficeActor, type BackOfficeRecord, type BackOfficeSharing } from "@legalwork/types/back-office";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
  Element: window.Element, Node: window.Node, Event: window.Event, PointerEvent: window.PointerEvent, MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient, LegalworkServerError } = await import("../../src/app/lib/legalwork-server");
const { BackOfficePage } = await import("../../src/react-app/domains/back-office/back-office-page");
const { AccessRuleSettings } = await import("../../src/react-app/domains/back-office/access-rule-settings");
const { CellEditor } = await import("../../src/react-app/domains/back-office/cell-editor");
const { RecordCreationProvider } = await import("../../src/react-app/domains/back-office/record-creation-context");
const { provisionAfterCreate } = await import("../../src/react-app/domains/back-office/record-folders");
const { BackOfficeDirectorySchema } = await import("../../src/react-app/domains/back-office/api");
const { BackOfficeRecordPageSchema } = await import("@legalwork/types/back-office-query");
const { useProjectSyncStore } = await import("../../src/react-app/domains/workspace/project-sync-store");
const { setLocale, t } = await import("../../src/i18n");
setLocale("en");

// Anna's firm: a matter for the whole firm, a project following it, and Ben's client shared with Anna to view.
const member = (userId: string, admin = false): BackOfficeActor => ({ userId, model: true, edit: true, finance: true, admin });
const anna = member("anna"), ben = member("ben"), admin = member("admin", true);
const at = new Date(0).toISOString();
const firmWide: BackOfficeSharing = { entries: [{ kind: "firm", role: "edit" }], follows: false };
const record = (objectId: string, values: BackOfficeRecord["values"], sharing: BackOfficeSharing, ownerId = anna.userId): BackOfficeRecord => ({
  id: crypto.randomUUID(), objectId, values, sourceId: null, revision: 1, schemaRevision: 1, ownerId, createdAt: at, updatedAt: at, archivedAt: null,
  sharing, access: sharing.entries.some(entry => entry.kind === "firm") ? "org" : "members", members: sharing.entries.flatMap(entry => entry.kind === "user" ? [entry.id] : []) });
const matter = record("matters", { name: "Acme ./. Beta" }, firmWide);
const project = record("projects", { name: "Kündigung", matters: [matter.id] }, { entries: [], follows: true });
const viewOnly = record("clients", { name: "Bens Mandantin" }, { entries: [{ kind: "user", id: anna.userId, role: "view" }, { kind: "group", id: "partners", role: "edit" }], follows: false }, ben.userId);
const managed = record("companies", { name: "Beta GmbH" }, { entries: [{ kind: "user", id: ben.userId, role: "manage" }], follows: false });
const closed = record("clients", { name: "Geheime Mandantin" }, { entries: [], follows: false }, ben.userId);
const localMatter = record("matters", { name: "Local matter" }, firmWide, "local");
const localOption = { id: crypto.randomUUID(), name: "Local project" };
const selectedProjects = new Map<string, { id: string; name: string }>();
const named = record("matters", { name: "Akte mit Geheimnis", clients: [closed.id] }, firmWide);
const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
const model = defaultBackOfficeModel();
model.objects.push(BackOfficeObjectSchema.parse({
  id: "offices", label: "Office", plural: "Offices", fields: [{ id: "name", label: "Name", type: "text", required: true }],
  folderFields: ["Contracts", "Leases"].map(label => FolderFieldSchema.parse({ id: label.toLowerCase(), label })),
}));
const office = record("offices", { name: "Berlin" }, firmWide);
store.receive("firm", { protocol: 1, model, records: [matter, project, viewOnly, managed, closed, named, office], views: [], cursor: 1, accepted: [], conflicts: [] }, anna);

let actor = anna, scope = "firm", applyAnswer: "count" | "old" = "count";
const applied: boolean[] = [];
const directory = new FolderDirectory(store, "firm", anna);
const localUser = { ...anna, userId: "local" };
const localDir = new FolderDirectory(store, "local", localUser);
store.saveRecord("local", localUser, { id: localMatter.id, create: true, objectId: "matters", revision: 0, values: localMatter.values });
const names = new Map<string, string>();
function connect(row: BackOfficeRecord, name: string, visibility: "private" | "inherited", device = false, fieldId?: string) {
  const locator = device ? directory.bind("/test/" + name) : { kind: "legal-storage" as const, folderId: crypto.randomUUID() };
  const link = directory.attach(row, directory.field(row, fieldId), locator, visibility);
  names.set(link.id, name);
  return link.id;
}
const exhibits = connect(matter, "Exhibits", "private");
const archive = connect(matter, "Archive", "inherited");
connect(matter, "Desktop", "private", true);
connect(viewOnly, "Personal", "private");
const contracts = connect(office, "Berlin", "private", false, "contracts");
const leases = connect(office, "Berlin", "private", false, "leases");
const writes: string[] = [];
const creationRequests: string[] = [];
let filing: "missing" | "denied" | "ready" | "existing" | "remote" = "missing";
let refreshDelay = false;
/** The project's workspace on this computer, once it is here. */
let projectHere: string | null = null;
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  listWorkspaces: async () => ({ items: [{ id: "desktop", name: "Desktop", path: "/test", preset: "starter", workspaceType: "local" as const }] }),
  storageRoots: async () => ({ roots: [{ id: "firm", name: "LegalStorage", kind: "firm" as const, writable: true }] }),
  storageChildren: async (_id: string, _storage: string, path: string) => ({
    entries: path === "Cases/Acme" && filing === "existing"
      ? [{ path: "Cases/Acme/Local matter", name: "Local matter", kind: "folder" as const, size: null, modifiedAt: null, id: "local" }]
      : path ? [] : [{ path: "Case files", name: "Case files", kind: "folder" as const, size: null, modifiedAt: null, id: "cases" }],
    folder: { permission: "manager" as const },
  }),
  projectFolderSources: async () => ({ sources: [{ sourceWorkspaceId: "other", connectionId: "archive", name: "Team archive" }] }),
  folderFields: async (_id: string, request: FolderFieldRequest): Promise<FolderFieldResult> => {
    if (request.recordId === localMatter.id) {
      assert.equal(request.directoryId, "firm:fixture");
      assert.equal(request.localCopy, true);
    }
    const dir = request.localCopy ? localDir : new FolderDirectory(store, "firm", actor);
    const parent = dir.parent(request.recordId);
    if (request.action === "preview") {
      creationRequests.push(request.action);
      if (!request.localCopy && parent.objectId === "matters") {
        assert.deepEqual(parent.values.clients, [request.clientId]);
        const selected = store.raw("firm", request.clientId!);
        assert.ok(selected);
        return { entries: [], preview: { token: "c".repeat(64), targetIndex: 0, status: "new", pendingParents: [],
          locations: [{ storageId: "firm", path: String(selected.values.name) + "/" + String(parent.values.name) }],
        } };
      }
      if (filing === "missing") throw new LegalworkServerError(409, "folder_client_required", "Select a filing client for this matter.");
      if (request.destination) {
        if (request.destination.storageId === "archive") assert.equal(_id, "other");
        return { entries: [], preview: {
          token: "b".repeat(64), targetIndex: 0, locations: [request.destination], pendingParents: [],
          status: request.destination.path.endsWith("/Taken") ? "file" : "new",
        } };
      }
      if (filing === "remote") return { entries: [], preview: {
        token: "", targetIndex: 0, status: "unavailable", error: "Connection unavailable here", pendingParents: [],
        locations: [{ storageId: "archive", path: "Cases/Local matter" }],
      } };
      if (filing === "ready") return { entries: [], preview: { token: "a".repeat(64), targetIndex: 0, status: "new", pendingParents: [], locations: [
        { storageId: "firm", path: "Cases/Local matter" },
        { storageId: "firm", path: "Cases/Local matter/Acme" },
      ] } };
      return { entries: [], preview: { token: "a".repeat(64), targetIndex: 1, status: filing === "existing" ? "folder" : "new",
        pendingParents: filing === "existing" ? [] : ["Cases/Acme"], locations: [
        { storageId: "firm", path: "Cases/Acme" },
        { storageId: "firm", path: "Cases/Acme/Local matter" },
      ] } };
    }
    if (request.action === "provision") {
      creationRequests.push(request.action);
      assert.equal(request.expectedPlan, (request.destination ? "b" : "a").repeat(64));
      if (request.destination) {
        assert.equal(_id, "other");
        assert.deepEqual(request.destination, { storageId: "archive", path: "New location" });
      }
      if (filing === "denied") throw new LegalworkServerError(403, "storage_write", "You cannot create folders here.");
      const locator = { kind: "legal-storage" as const, folderId: crypto.randomUUID() };
      const link = dir.attach(parent, dir.field(parent, request.fieldId), locator, "inherited");
      names.set(link.id, request.destination?.path ?? "Created folder");
    }
    if (request.action === "attach") {
      assert.ok("storageId" in request.selection && request.selection.storageId === "firm");
      const locator = { kind: "legal-storage" as const, folderId: crypto.randomUUID() };
      const link = dir.attach(parent, dir.field(parent, request.fieldId), locator, dir.visibility(parent, locator, request.visibility));
      names.set(link.id, request.selection.path);
      writes.push("attach");
    }
    if (request.action === "change") {
      dir.change(request.recordId, request.linkId, request.change, request.revision);
      writes.push(request.change);
    }
    return {
      canShare: dir.canShare(parent),
      entries: dir.list(request.recordId, request.fieldId).map(({ link, locator }) => {
        const name = names.get(link.id)!;
        return {
          fieldId: String(link.values.fieldId), linkId: link.id, revision: link.revision, owned: link.ownerId === dir.actor.userId,
          primary: link.values.primary === true, visibility: link.values.visibility === "private" ? "private" : "inherited",
          deviceOnly: locator.kind === "device",
          folder: locator.kind === "legal-storage" ? { kind: "legal-storage", folderId: locator.folderId, path: name, name }
            : { kind: "local", name, path: "/test/" + name },
          location: { storageId: "firm", path: name },
        };
      }),
    };
  },
  backOffice: async (path: string, options?: { method?: string; body?: unknown }) => {
    const body = options?.body === undefined ? {} : Object(options.body);
    if (path.startsWith("?")) return { scope, ...(scope === "firm" && path.includes("pendingLocalObject=matters") ?
      { localRows: [store.raw("local", localMatter.id)], localChoices: store.records("local", localUser, "clients"),
        firstSync: { unassigned: 1, selection: "one", waiting: 0, firm: "Fixture" } } : {}), directoryId: `${scope}:fixture`, model: store.model("firm"), views: [], permissions: { ...actor, replicaId: "first", principalKey: "fixture-owner" }, sync: { enabled: scope !== "local", cursor: 0, pending: 0, error: null } };
    if (path === "/records" && options?.method === "POST") {
      assert.equal(body.directoryId, "firm:fixture");
      if (!body.localSource && !body.localCopy) return { record: store.saveRecord("firm", actor, body) };
      if (body.create) {
        assert.deepEqual(body.localSource, { id: localMatter.id, objectId: "matters", fields: ["clients"] });
        assert.equal(body.objectId, "clients");
      } else {
        assert.equal(body.localCopy, true);
        assert.equal(body.id, localMatter.id);
        assert.equal(body.values.clients.length, 1);
      }
      return { record: store.saveRecord("local", localUser, body), localCopy: true };
    }
    if (path === "/members") return { members: [{ userId: "anna", name: "Anna", email: "anna@kanzlei.test", role: "org:admin" }, { userId: "ben", name: "Ben", email: null, role: "org:member" }, { userId: "cleo", name: "Cleo", email: null, role: "org:member" }] };
    if (path.startsWith("/linked-projects/" + localMatter.id)) {
      if (options?.method === "POST") {
        assert.equal(body.directoryId, "firm:fixture");
        assert.equal(body.expectedPrincipalKey, "fixture-owner");
        assert.equal(body.expectedUserId, anna.userId);
        assert.equal(body.localProject, body.projectId === localOption.id);
        const choice = body.localProject ? localOption : { id: project.id, name: String(project.values.name) };
        assert.equal(body.projectId, choice.id);
        if (!body.localProject && body.add && !body.confirmedFollow) return { confirmFollow: true };
        if (body.add) selectedProjects.set(choice.id, choice);
        else selectedProjects.delete(choice.id);
        return { confirmFollow: false };
      }
      return { projects: [...selectedProjects.values()].map(item => ({ ...item, workspaceId: null })), localProjects: [localOption] };
    }
    if (path === "/linked-projects/" + project.id && projectHere) return { projects: [{ id: project.id, name: "Kündigung", workspaceId: projectHere, canOpen: false }] };
    if (path === "/projects" || path.startsWith("/linked-projects/")) return { projects: [] };
    if (path.startsWith("/native-linked/")) return { links: [] };
    if (refreshDelay && path.startsWith("/record-page")) await new Promise(resolve => setTimeout(resolve, 50));
    const answer = answerRecordQuery(store, "firm", actor, path, options?.body);
    if (answer) return answer;
    const sharing = /^\/records\/([^/]+)\/sharing$/.exec(path);
    if (sharing && options?.method === "PUT") {
      writes.push("people");
      const current = store.raw("firm", sharing[1]);
      assert.ok(current);
      store.saveRecord("firm", actor, { id: current.id, objectId: current.objectId, revision: Reflect.get(body, "revision"), values: {}, sharing: Reflect.get(body, "sharing") });
    }
    if (sharing) return recordSharing(store, "firm", actor, sharing[1]);
    const rule = /^\/objects\/([^/]+)\/access-rule(\/apply)?$/.exec(path);
    if (rule?.[2]) {
      if (applyAnswer === "old") throw new LegalworkServerError(501, "back_office_access_rule_unavailable", "Too old");
      applied.push(Reflect.get(body, "apply"));
      return { changed: 3, privateToOthers: 1, applied: Reflect.get(body, "apply") };
    }
    if (rule && options?.method === "PUT") store.saveModel("firm", actor, modelWithAccessRule(store.model("firm"), rule[1], { rule: Reflect.get(body, "rule"), createProjects: Reflect.get(body, "createProjects") }), Reflect.get(body, "revision"));
    if (rule) return accessRuleState(store, "firm", actor, rule[1]);
    throw new Error(`Unexpected request ${path}`);
  },
};

const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const host = document.createElement("div"); document.body.append(host);
const root = createRoot(host);
const wait = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
let renders = 0;
async function render(page: React.ReactNode, path = "/back-office/matters") {
  cache.clear();
  await act(async () => { root.render(<QueryClientProvider client={cache}><MemoryRouter key={++renders} initialEntries={[path]}>{page}</MemoryRouter></QueryClientProvider>); });
  for (let step = 0; step < 4; step++) await wait();
}
const text = () => document.body.textContent ?? "";
const dialog = () => document.querySelector('[role="dialog"]')?.textContent ?? "";
const panel = () => document.querySelector("aside.bo-detail")?.textContent ?? "";
function button(label: string, within: ParentNode = document) {
  const found = [...within.querySelectorAll<HTMLButtonElement>("button")].find(item => item.getAttribute("aria-label") === label || item.textContent?.trim() === label);
  assert.ok(found, `Missing button ${label}: ${text().slice(-1500)}`);
  return found;
}
async function click(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    element.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button: 0 }));
    element.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
    element.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true, button: 0 }));
    element.click();
  });
  await wait();
}
async function choose(label: string) {
  const item = [...document.querySelectorAll<HTMLElement>('[role^="menuitem"], [role="option"]')].find(entry => entry.textContent?.trim() === label || entry.textContent?.includes(label));
  assert.ok(item, `Missing menu item ${label}: ${text().slice(-800)}`);
  await click(item);
}
const share = () => button("Share", document.querySelector("aside.bo-detail") ?? document);

const switches = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"] [role="switch"]')];
function folderSwitch(name: string) {
  const control = switches().find(item => item.getAttribute("aria-label")?.includes(name));
  assert.ok(control, "Missing folder switch for " + name + " in " + dialog());
  return control;
}

try {
  // The matter is the whole firm's: the hint says so beside Share.
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${matter.id}`);
  assert.ok(panel().includes("Everyone in the firm"), panel());
  await click(share());
  assert.ok(dialog().includes("Anna (you)") && dialog().includes("Owner"), dialog());
  assert.ok(dialog().includes("Everyone in your firm") && dialog().includes("Can edit"));
  assert.ok(dialog().includes("Folder connections") && dialog().includes("Desktop"), dialog());
  assert.ok(dialog().includes("Only on this computer"), dialog());
  assert.equal(switches().length, 2, "Device-only folders have no switch");
  assert.equal(folderSwitch("Exhibits").getAttribute("aria-checked"), "false");
  assert.equal(folderSwitch("Archive").getAttribute("aria-checked"), "true");
  await click(folderSwitch("Exhibits"));
  await click(button("Cancel"));
  assert.deepEqual(writes, []);
  await click(share());
  assert.equal(folderSwitch("Exhibits").getAttribute("aria-checked"), "false");
  await click(folderSwitch("Exhibits"));
  await click(folderSwitch("Archive"));
  await click(button("Save"));
  await wait();
  assert.deepEqual(writes, ["private", "inherited"], "Switches save independently without rewriting the audience");
  assert.equal(store.raw("firm", exhibits)?.values.visibility, "inherited");
  assert.equal(store.raw("firm", archive)?.values.visibility, "private");
  assert.equal(store.raw("firm", matter.id)?.revision, 1);
  await click(share());
  assert.equal(folderSwitch("Archive").getAttribute("aria-checked"), "false");
  assert.equal(folderSwitch("Exhibits").getAttribute("aria-checked"), "true");
  await click(folderSwitch("Exhibits"));
  await click(folderSwitch("Archive"));
  // Ben gets to view, the firm goes: only the two of them.
  await click(button("Add people"));
  await choose("Ben");
  await click(button("Role of Ben"));
  await choose("Can view");
  await click(button("Role of Everyone in your firm"));
  await choose("Remove");
  await click(button("Save"));
  assert.deepEqual(writes.slice(-3), ["private", "people", "inherited"]);
  assert.deepEqual(store.raw("firm", matter.id)?.sharing, { entries: [{ kind: "user", id: "ben", role: "view" }], follows: false });
  for (let step = 0; step < 3; step++) await wait();
  assert.ok(panel().includes("2 people"), panel());

  // The local overlay offers ordinary property rows and edits the local link without assigning the matter.
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${localMatter.id}`);
  const propertyLabels = [...document.querySelectorAll("aside.bo-detail .bo-property > label")].map(label => label.textContent);
  for (const label of ["Folders", "Projects"]) assert.ok(propertyLabels.includes(label), propertyLabels.join(", "));
  for (const label of ["Tasks", "Deadlines", "Tasks and deadlines"]) assert.ok(!propertyLabels.includes(label), propertyLabels.join(", "));
  const toggleProject = async (label: string) => {
    if (!document.querySelector('button[role="option"]')) await click(button("Edit Projects", document.querySelector("aside.bo-detail")!));
    await wait();
    assert.ok(text().includes(t("back_office.record_projects.local_link_hint")), text().slice(-800));
    const option = [...document.querySelectorAll('button[role="option"]')].find(item => item.textContent?.includes(label));
    assert.equal(option?.textContent?.includes(t("back_office.local_copy")), label === localOption.name);
    await choose(label);
    await wait();
  };
  await toggleProject(localOption.name);
  assert.ok(panel().includes(localOption.name), panel());
  await toggleProject("Kündigung");
  await click(button(t("common.cancel")));
  assert.deepEqual([...selectedProjects.keys()], [localOption.id]);
  await toggleProject("Kündigung");
  await click(button(t("back_office.matter_addition.confirm")));
  await wait();
  assert.ok(panel().includes("Kündigung") && panel().includes(localOption.name), panel());
  await toggleProject("Kündigung");
  await toggleProject(localOption.name);
  assert.equal(selectedProjects.size, 0);
  assert.equal(store.raw("firm", localMatter.id), null);
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${localMatter.id}`);
  assert.ok(panel().includes("Team sync") && !panel().includes("Everyone in the firm"), panel());
  const createFolder = async () => {
    await click(button(t("filing.link_or_create"), document.querySelector("aside.bo-detail")!));
    await choose(t("filing.create"));
    await wait();
  };
  const refreshWhileOpen = async () => {
    refreshDelay = true;
    await act(async () => { void cache.invalidateQueries({ queryKey: ["back-office", client.baseUrl, "records"] }); });
    for (let i = 0; i < 5; i++) await wait();
    refreshDelay = false;
  };
  await createFolder();
  await refreshWhileOpen();
  assert.ok(dialog().includes(t("filing.client_required")), text().slice(-800));
  assert.equal(document.querySelector('[role="dialog"] [role="alert"]'), null);
  assert.deepEqual(creationRequests, []);
  const createClient = t("back_office.create.title", { name: t("back_office.clients.singular") });
  await click(button(createClient));
  assert.ok(dialog().includes(t("filing.client_link_notice")), dialog());
  await click(button(t("projects.cancel"), document.querySelector('[role="dialog"]')!));
  assert.ok(dialog().includes(createClient), dialog());
  assert.equal(store.records("local", localUser, "clients").length, 0);
  await click(button(createClient));
  const fill = async (input: HTMLInputElement | null, value: string) => {
    assert.ok(input);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set; assert.ok(setter);
      setter.call(input, value); input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  };
  await fill(document.querySelector<HTMLInputElement>('.bo-create-name input'), "Acme");
  filing = "denied";
  await click(button(t("back_office.create.select")));
  await wait();
  const localClients = store.records("local", localUser, "clients");
  assert.equal(localClients.length, 1, dialog());
  assert.equal(localClients[0].values.name, "Acme");
  assert.equal(store.raw("firm", localClients[0].id), null);
  assert.deepEqual(store.raw("local", localMatter.id)?.values.clients, [localClients[0].id], dialog());
  assert.deepEqual(creationRequests, ["preview"]);
  const nameInput = () => document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="' + t("folders.new_folder_name") + '"]');
  assert.ok(dialog().includes("LegalStorage › Cases › Acme"), dialog());
  assert.equal(nameInput()?.value, "Local matter");
  assert.ok(dialog().includes(t("filing.pending_parent")), dialog());
  await click(button(t("common.cancel")));
  assert.ok(panel().includes("Acme"), panel());
  assert.equal(localDir.list(localMatter.id).length, 0);
  const linkedMatter = store.raw("local", localMatter.id)!;
  store.saveRecord("local", localUser, { id: linkedMatter.id, objectId: linkedMatter.objectId, revision: linkedMatter.revision, values: { clients: [] } });
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${localMatter.id}`);
  await createFolder();
  await choose("Acme");
  await wait();
  assert.equal(store.records("local", localUser, "clients").length, 1);
  assert.deepEqual(store.raw("local", localMatter.id)?.values.clients, [localClients[0].id]);
  assert.ok(dialog().includes("LegalStorage › Cases › Acme"), dialog());
  await click(button(t("common.cancel")));
  assert.deepEqual(creationRequests, ["preview", "preview"]);
  await createFolder();
  await click(button(t("filing.create"), document.querySelector('[role="dialog"]')!));
  await refreshWhileOpen();
  assert.ok(dialog().includes("You cannot create folders here.") && nameInput()?.value === "Local matter", text().slice(-800));
  assert.equal(localDir.list(localMatter.id).length, 0);
  filing = "ready";
  await click(button(t("back_office.history.retry")));
  assert.equal(creationRequests.at(-1), "preview");
  await wait();
  assert.ok(dialog().includes("LegalStorage › Cases"), dialog());
  assert.equal(nameInput()?.value, "Local matter");
  assert.ok(!dialog().includes("Acme"), dialog());
  await click(button(t("filing.create"), document.querySelector('[role="dialog"]')!));
  await wait();
  assert.equal(dialog(), "");
  assert.ok(panel().includes("Created folder"), panel());
  const created = localDir.list(localMatter.id)[0].link;
  localDir.change(localMatter.id, created.id, "remove", created.revision);
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${localMatter.id}`);
  filing = "existing";
  await createFolder();
  assert.ok(dialog().includes(t("filing.folder_exists")), dialog());
  await click(button(t("folders.open_named", { name: "Local matter" })));
  await wait();
  assert.equal(nameInput(), null, "Browsing into the match cannot propose a second folder of the same name");
  assert.ok(!button(t("folders.use_folder")).disabled);
  assert.ok(!dialog().includes("Local matter / Local matter"), dialog());
  await click(button(t("filing.reset")));
  await wait();
  assert.ok(dialog().includes(t("filing.folder_exists")), dialog());
  assert.equal(nameInput()?.value, "Local matter");
  const setName = async (value: string) => {
    await fill(nameInput(), value);
    assert.ok(button(t("filing.checking")).disabled);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 245)); });
    await wait();
  };
  await setName("Taken");
  assert.ok(dialog().includes(t("filing.file_exists")), dialog());
  assert.ok(button(t("filing.create"), document.querySelector('[role="dialog"]')!).disabled);
  await setName("New location");
  assert.ok(!button(t("filing.create"), document.querySelector('[role="dialog"]')!).disabled);
  await click(button(t("projects.remote.back")));
  assert.ok(!dialog().includes("Acme") && nameInput()?.value === "New location", dialog());
  await click(button(t("projects.remote.back")));
  await click(button(t("projects.remote.back")));
  await click(button("Team archive" + t("project_folders.cloud_hint")));
  await wait();
  assert.equal(nameInput()?.value, "New location");
  await click(button(t("filing.create"), document.querySelector('[role="dialog"]')!));
  await wait();
  assert.ok(panel().includes("New location"), panel());
  const moved = localDir.list(localMatter.id)[0].link;
  localDir.change(localMatter.id, moved.id, "remove", moved.revision);
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${localMatter.id}`);
  filing = "remote";
  await createFolder();
  await wait();
  assert.ok(dialog().includes("Team archive › Cases") && !dialog().includes("Connection unavailable here"), dialog());
  assert.equal(nameInput()?.value, "Local matter");
  assert.ok(!button(t("filing.create"), document.querySelector('[role="dialog"]')!).disabled);
  await click(button(t("common.cancel")));
  filing = "existing";
  await createFolder();
  const priorCreates = creationRequests.filter(action => action === "provision").length;
  await click(button(t("folders.choose_folder")));
  await wait();
  assert.equal(creationRequests.filter(action => action === "provision").length, priorCreates);
  assert.ok(panel().includes("Cases/Acme/Local matter"), panel());
  const attached = localDir.list(localMatter.id)[0].link;
  localDir.change(localMatter.id, attached.id, "remove", attached.revision);
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${localMatter.id}`);
  await click(button(t("filing.link_or_create"), document.querySelector("aside.bo-detail")!));
  await choose(t("filing.link"));
  await click(button(t("files.legalwork_storage") + t("project_folders.legal_storage_hint")));
  await click(button("Case files"));
  await click(button(t("folders.use_named", { name: "Case files" })));
  assert.equal(localDir.list(localMatter.id)[0]?.link.values.visibility, "inherited");
  assert.ok(panel().includes("Case files"), panel());
  await click(share());
  assert.ok(dialog().includes(t("filing.local_share_hint")) && !dialog().includes("Add people"), dialog());
  await click(folderSwitch("Case files"));
  await click(button("Save"));
  assert.equal(localDir.list(localMatter.id)[0].link.values.visibility, "private");
  assert.equal(store.raw("firm", localMatter.id), null);

  // A new team matter would normally auto-file as soon as its first client is set.
  // Here the picker must wait for confirmation before creating either folder.
  await render(<BackOfficePage client={client} />);
  const beforeTeam = creationRequests.length;
  await click(button(t("welcome.project_create"), document.querySelector(".bo-object-header")!));
  await wait();
  await createFolder();
  assert.equal(document.querySelector('[role="dialog"] [role="alert"]'), null);
  assert.ok(dialog().includes("Bens Mandantin") && !dialog().includes("Geheime Mandantin"), dialog());
  await click(button(createClient));
  await fill(document.querySelector<HTMLInputElement>('.bo-create-name input'), "Team client");
  await click(button(t("back_office.create.select")));
  await wait();
  assert.ok(dialog().includes("LegalStorage › Team client"), dialog());
  assert.equal(nameInput()?.value, t("back_office.untitled"));
  assert.deepEqual(creationRequests.slice(beforeTeam), ["preview"]);
  await click(button(t("common.cancel")));
  assert.ok(panel().includes("Team client"), panel());

  // A fresh grid row must not file until both its name and required client are saved, in either order.
  const filingState = BackOfficeDirectorySchema.parse(await client.backOffice("?"));
  const actions: string[] = [];
  let collision = false;
  const automaticClient = { ...client, folderFields: async (_id: string, input: FolderFieldRequest): Promise<FolderFieldResult> => {
    actions.push(input.action);
    if (input.action === "preview") return { entries: [], preview: { status: collision ? "folder" : "new",
      locations: [{storageId:"firm",path:"Team client/New case"}], targetIndex: 0, token: "f".repeat(64), pendingParents: [] } };
    assert.ok(input.action === "provision" && input.expectedPlan === "f".repeat(64));
    return { entries: [] };
  } };
  const draftClient = record("clients", { name: t("back_office.untitled") }, firmWide);
  const draftMatter = record("matters", { name: t("back_office.untitled"), clients: [draftClient.id] }, firmWide);
  assert.equal(await provisionAfterCreate(automaticClient, filingState, draftClient), false);
  assert.equal(await provisionAfterCreate(automaticClient, filingState, draftMatter), false);
  assert.equal(await provisionAfterCreate(automaticClient, filingState, { ...draftMatter, values: { name: "New case" } }), false);
  assert.deepEqual(actions, []);
  const namedMatter = { ...draftMatter, values: { ...draftMatter.values, name: "New case" } };
  assert.equal(await provisionAfterCreate(automaticClient, filingState, namedMatter), true);
  assert.deepEqual(actions, ["preview", "provision"]);
  collision = true;
  const reviews: string[] = [];
  await provisionAfterCreate(automaticClient, filingState, namedMatter, id => reviews.push(id));
  assert.deepEqual(reviews, ["folders"]);
  assert.deepEqual(actions, ["preview", "provision", "preview"]);

  // A custom type can have two fields pointing to identically named folders.
  await render(<BackOfficePage client={client} />, `/back-office/offices?record=${office.id}`);
  await click(share());
  const leaseSwitch = switches().find(item => item.closest("li")?.textContent?.includes("Leases"));
  assert.ok(leaseSwitch && dialog().includes("Contracts"), dialog());
  await click(leaseSwitch);
  await click(button("Save"));
  assert.equal(store.raw("firm", contracts)?.values.visibility, "private");
  assert.equal(store.raw("firm", leases)?.values.visibility, "inherited");

  // Share an empty matter, choose a folder, then cancel before the link is published.
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${named.id}`);
  const pick = async () => {
    await click(share());
    assert.ok(dialog().includes("What is shared") && dialog().includes(t("filing.no_links")), dialog());
    await click(button(t("filing.link_or_create"), document.querySelector('[role="dialog"]')!));
    await click(button(t("files.legalwork_storage") + t("project_folders.legal_storage_hint")));
    await click(button("Case files"));
    await click(button(t("folders.use_named", { name: "Case files" })));
    assert.equal(folderSwitch("Case files").getAttribute("aria-checked"), "true");
    assert.equal(directory.list(named.id).length, 0);
  };
  await pick();
  await click(button("Cancel"));
  await pick();
  await click(folderSwitch("Case files"));
  await click(button("Save"));
  assert.equal(writes.at(-1), "attach");
  assert.equal(directory.list(named.id)[0].link.values.visibility, "private");

  // The project follows its matter: who has the matter has it, and through which record.
  await render(<BackOfficePage client={client} />, `/back-office/projects?record=${project.id}`);
  assert.ok(panel().includes("1 person and linked records"), panel());
  await click(share());
  assert.ok(dialog().includes("Also the people of its matters"), dialog());
  assert.ok(dialog().includes("Ben") && dialog().includes("Through Acme ./. Beta"), dialog());
  const follows = document.querySelector<HTMLElement>('[role="dialog"] [role="checkbox"]');
  assert.equal(follows?.getAttribute("aria-checked"), "true");
  // What is shared, as the project's own Share dialog has it: saved with its people, in its record.
  await click(button("Tabular Reviews, Notes, Calendar, Tasks, and Project details"));
  const tasks = [...document.querySelectorAll<HTMLElement>('[role="dialog"] label')].find(label => label.textContent === "Tasks")?.querySelector<HTMLElement>("span.flex-1");
  assert.ok(tasks, dialog());
  await act(async () => tasks.click());
  await wait();
  await click(button("Save"));
  assert.deepEqual(store.raw("firm", project.id)?.sharing?.scope, { documents: false, notes: true, reviews: true, tasks: false, calendar: true, recordings: false, metadata: true });
  // On this computer, the project's Share opens its own dialog: one for both.
  projectHere = "workspace-1";
  await render(<BackOfficePage client={client} />, `/back-office/projects?record=${project.id}`);
  await click(share());
  assert.deepEqual(useProjectSyncStore.getState().sharing, { workspaceId: "workspace-1", name: "Kündigung" });
  assert.equal(dialog(), "");
  useProjectSyncStore.getState().share(null);
  projectHere = null;

  // Ben's client, shared with Anna to view: the same dialog, read-only, and its group survives.
  await render(<BackOfficePage client={client} />, `/back-office/clients?record=${viewOnly.id}`);
  assert.ok(panel().includes("2 people"), "Ben and Anna; groups match nobody yet, so they are not counted");
  await click(share());
  assert.ok(dialog().includes("Only Ben, someone who can manage it, or a firm administrator can change who has access."), dialog());
  assert.ok(dialog().includes("Can view"));
  assert.ok(dialog().includes("Personal"), dialog());
  assert.equal(switches().length, 0, "A viewer cannot publish a private link");
  assert.ok(![...document.querySelectorAll("button")].some(item => item.textContent?.trim() === "Add people"));

  // Ben manages his client and takes Anna off: kept, the group too. Taking himself off a record he does not own asks once.
  actor = ben;
  await render(<BackOfficePage client={client} />, `/back-office/clients?record=${viewOnly.id}`);
  await click(share());
  await click(button("Role of Anna"));
  await choose("Remove");
  await click(button("Save"));
  assert.deepEqual(store.raw("firm", viewOnly.id)?.sharing, { entries: [{ kind: "group", id: "partners", role: "edit" }], follows: false });
  await render(<BackOfficePage client={client} />, `/back-office/companies?record=${managed.id}`);
  await click(share());
  await click(button("Role of Ben (you)"));
  await choose("Remove");
  await click(button("Save"));
  assert.ok(dialog().includes("You removed yourself. Once you save, you may no longer have access."), dialog());
  assert.ok(store.raw("firm", managed.id)?.sharing?.entries.length, "Not saved before the second click");
  await click(button("Save and remove me"));
  assert.deepEqual(store.raw("firm", managed.id)?.sharing, { entries: [], follows: false });

  // A matter naming a client Anna cannot see: one Restricted chip, no name, nothing to open, in the panel and the table.
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${named.id}`);
  assert.ok(panel().includes("Restricted") && !text().includes("Geheime Mandantin"), panel());
  const chip = [...document.querySelectorAll<HTMLElement>("aside.bo-detail .bo-record-chip")].find(item => item.textContent === "Restricted");
  assert.ok(chip && chip.tagName !== "BUTTON" && chip.getAttribute("role") !== "button", "It can't be opened");
  assert.ok([...document.querySelectorAll(".bo-record-chip")].filter(item => item.textContent === "Restricted").length >= 2, "The table shows it too");
  // Its picker keeps it chosen and lets Anna remove it, and offers no record she can't read.
  // The directory, the Restricted link the matter's page names, and the clients Anna may read: by query.
  const matterPage = BackOfficeRecordPageSchema.parse(await client.backOffice("/query", { body: { objectId: "matters", ids: [named.id] } }));
  const readable = BackOfficeRecordPageSchema.parse(await client.backOffice("/query", { body: { objectId: "clients" } }));
  const state = { ...BackOfficeDirectorySchema.parse(await client.backOffice("?")), restricted: matterPage.restricted };
  const clientsField = state.model.objects.find(object => object.id === "matters")?.fields.find(field => field.id === "clients");
  assert.ok(clientsField);
  const removed: unknown[] = [];
  await render(<RecordCreationProvider client={client} state={state}><CellEditor field={clientsField} record={named} value={[closed.id]} records={readable.records}
    onSave={async next => { removed.push(next); }} onCancel={() => {}} /></RecordCreationProvider>);
  const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  assert.equal(options.filter(option => option.textContent?.includes("Restricted")).length, 1);
  assert.ok(!options.some(option => option.textContent?.includes("Geheime Mandantin")));
  const restrictedOption = options.find(option => option.textContent?.includes("Restricted"));
  assert.ok(restrictedOption);
  await click(restrictedOption);
  assert.deepEqual(removed, [[]]);
  // A link to a billing record the firm could not be asked for (billing read online, offline): not available offline, not Restricted.
  await render(<RecordCreationProvider client={client} state={{ ...state, restricted: [], unavailable: [closed.id] }}><CellEditor field={clientsField} record={named} value={[closed.id]} records={readable.records}
    onSave={async () => {}} onCancel={() => {}} /></RecordCreationProvider>);
  const offlineOptions = [...document.querySelectorAll<HTMLElement>('[role="option"]')].map(option => option.textContent ?? "");
  assert.equal(offlineOptions.filter(option => option.includes("Not available offline")).length, 1, offlineOptions.join(" | "));
  assert.ok(!offlineOptions.some(option => option.includes("Restricted")), offlineOptions.join(" | "));

  // Without an account folder preferences can be prepared, but people cannot be added.
  actor = anna; scope = "local";
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${matter.id}`);
  await click(share());
  assert.ok(dialog().includes("Sign in with Eigenwelt to share records with your firm."), dialog());
  assert.ok(!dialog().includes("Add people"));
  assert.ok(dialog().includes(t("filing.local_share_hint")) && dialog().includes("Folder connections"), dialog());
  scope = "firm";

  // The rule per type, in Settings: who sees new clients. A firm admin changes it; it names relations for people.
  actor = admin;
  const clients = () => store.model("firm").objects.find(object => object.id === "clients");
  const clientsObject = clients();
  assert.ok(clientsObject);
  await render(<AccessRuleSettings client={client} team model={store.model("firm")} object={clientsObject} onChanged={async () => {}} />);
  assert.ok(text().includes("Who sees new clients"), text());
  assert.equal(document.querySelector('[role="radio"][aria-checked="true"]')?.parentElement?.textContent, "Everyone in the firm");
  assert.ok(text().includes("This applies to new clients only."));
  const linked = [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find(item => item.parentElement?.textContent === "The people of a linked record");
  assert.ok(linked);
  // Picking it saves nothing yet: the linked record is chosen first, and until then nothing is applied.
  await click(linked);
  assert.equal(clients()?.accessRule, undefined, "Nothing saved before a linked record is chosen");
  assert.ok(text().includes("Choose a linked record"), text());
  assert.ok(button("Apply to existing…").disabled);
  const relation = document.querySelector<HTMLElement>('[role="combobox"]');
  assert.ok(relation);
  await click(relation);
  await choose("the matters that name this client");
  assert.deepEqual(clients()?.accessRule, { newRecords: "linked", follow: { objectId: "matters", fieldId: "clients" } });
  assert.equal(button("Apply to existing…").disabled, false);
  const ruled = clients();
  assert.ok(ruled);
  await render(<AccessRuleSettings client={client} team model={store.model("firm")} object={ruled} onChanged={async () => {}} />);

  // Apply to existing… counts first, says how many are someone else's private records, and applies on confirm.
  await click(button("Apply to existing…"));
  assert.ok(dialog().includes("3 records change to: The people of a linked record: the matters that name this client."), dialog());
  assert.ok(dialog().includes("1 of them is someone else's private record today."), dialog());
  await click(button("Apply"));
  assert.deepEqual(applied, [false, true]);
  assert.ok(text().includes("3 clients changed."), text());
  // A firm data service from before this says it needs an update.
  applyAnswer = "old";
  await click(button("Apply to existing…"));
  assert.ok(dialog().includes("Your firm's data service needs an update for this."), dialog());

  // A member sees the rule, not the controls.
  actor = ben;
  await render(<AccessRuleSettings client={client} team model={store.model("firm")} object={ruled} onChanged={async () => {}} />);
  assert.ok(text().includes("A firm administrator decides this.") && text().includes("The people of a linked record: the matters that name this client"), text());
  assert.equal(document.querySelector('[role="radio"]'), null);
  // Matters' Settings: the switch for a project with every new matter, off until a firm admin turns it on.
  const mattersObject = () => { const found = store.model("firm").objects.find(object => object.id === "matters"); assert.ok(found); return found; };
  await render(<AccessRuleSettings client={client} team model={store.model("firm")} object={mattersObject()} onChanged={async () => {}} />);
  const projectSwitch = () => { const found = document.querySelector<HTMLElement>('[aria-label="Create a project with every new matter"]'); assert.ok(found, text().slice(-600)); return found; };
  assert.equal(projectSwitch().getAttribute("aria-checked"), "false");
  assert.ok(projectSwitch().hasAttribute("disabled") || projectSwitch().getAttribute("aria-disabled") === "true" || projectSwitch().hasAttribute("data-disabled"), "A member does not change it");
  assert.ok(text().includes("A firm administrator decides whether new matters get a project."));
  actor = admin;
  await render(<AccessRuleSettings client={client} team model={store.model("firm")} object={mattersObject()} onChanged={async () => {}} />);
  await click(projectSwitch());
  assert.equal(mattersObject().createProjects, true);
  assert.equal(projectSwitch().getAttribute("aria-checked"), "true");
  assert.equal(document.querySelector('[aria-label="Create a project with every new matter"]') && store.model("firm").objects.filter(object => object.createProjects).length, 1);
  // In Data model the type stays open on its Settings while its rule changes.
  actor = admin; scope = "local";
  await render(<BackOfficePage client={client} />, "/back-office/data-model");
  const typeButton = [...document.querySelectorAll<HTMLButtonElement>(".bo-field-list button")].find(item => item.textContent?.startsWith("Clients"));
  assert.ok(typeButton, text().slice(-600));
  await click(typeButton);
  const settingsTab = [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find(item => item.textContent === "Settings");
  assert.ok(settingsTab);
  await click(settingsTab);
  const creator = [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find(item => item.parentElement?.textContent === "Only the person who creates it");
  assert.ok(creator, text().slice(-800));
  await click(creator);
  for (let step = 0; step < 4; step++) await wait();
  assert.equal(clients()?.accessRule?.newRecords, "creator");
  assert.ok(text().includes("Who sees new clients"), "Still on the type's Settings");
  assert.equal(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent, "Settings");
  assert.equal(document.querySelector('[role="radio"][aria-checked="true"]')?.parentElement?.textContent, "Only the person who creates it");
  console.log("Back Office sharing flow passed");
} finally { await act(async () => root.unmount()); cache.clear(); store.close(); await window.happyDOM.close(); }
// Base UI leaves a timer behind once a dialog has opened its panels; the flow is done.
process.exit(0);
