import { answerRecordQuery } from "./back-office-query";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { BackOfficeStore } from "../../../server/src/back-office/store";
import { recordSharing } from "../../../server/src/back-office/sharing";
import { memoryBackOfficeAuditStorage } from "../../../server/src/back-office/audit-storage";
import { openSqlite } from "../../../server/src/runtime-db";
import { defaultBackOfficeModel, type BackOfficeActor, type BackOfficeRecord, type BackOfficeSharing } from "@legalwork/types/back-office";
import type { ProjectFolderInput, ProjectFolderStatus, ProjectSyncSettings, ProjectSyncStatus } from "@legalwork/types/workspace";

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
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { ProjectPermissions } = await import("../../src/react-app/domains/workspace/project-sync");
const { useOrgPolicyStore } = await import("../../src/react-app/domains/connections/org-policy");
const { setLocale, t } = await import("../../src/i18n");
setLocale("en");

// Anna's project at the firm, its record following its matter (Cleo's), shared with Ben to view.
const member = (userId: string): BackOfficeActor => ({ userId, model: true, edit: true, finance: true });
const anna = member("anna"), ben = member("ben");
const at = new Date(0).toISOString();
const record = (objectId: string, values: BackOfficeRecord["values"], sharing: BackOfficeSharing): BackOfficeRecord => ({
  id: crypto.randomUUID(), objectId, values, sourceId: null, revision: 1, schemaRevision: 1, ownerId: anna.userId, createdAt: at, updatedAt: at, archivedAt: null,
  sharing, access: "members", members: sharing.entries.flatMap(entry => entry.kind === "user" ? [entry.id] : []) });
const matter = record("matters", { name: "Acme ./. Beta" }, { entries: [{ kind: "user", id: "cleo", role: "edit" }], follows: false });
const project = record("projects", { name: "Kündigung", matters: [matter.id] }, { entries: [{ kind: "user", id: "ben", role: "view" }], follows: true });
const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
store.receive("firm", { protocol: 1, model: defaultBackOfficeModel(), records: [matter, project], views: [], cursor: 1, accepted: [], conflicts: [] }, anna);

const scope = { documents: false, notes: true, tasks: true, recordings: false, metadata: true, reviews: true, calendar: true };
let actor = anna;
let status: ProjectSyncStatus = {
  workspaceId: "workspace-1", connected: true, mode: "synced", role: "owner", viewerUserId: "anna", ownerUserId: "anna",
  settings: { access: "members", memberIds: ["ben"], roles: { ben: "viewer" }, scope },
  state: "synced", lastSyncAt: null, error: null, pendingChanges: 0, conflicts: [], skipped: [], pausedDeletions: 0, ownFolder: false, offer: null,
};
const saved: ProjectSyncSettings[] = [];
const changes: string[] = [];
const additions: ProjectFolderInput[] = [];
const casesId = crypto.randomUUID();
let folders: ProjectFolderStatus[] = ["Archive", "Exhibits"].map(name => ({
  id: crypto.randomUUID(), kind: "legal-storage", name, shared: name === "Archive", folderId: crypto.randomUUID(),
  state: "ready", location: [name],
}));
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  projectSyncStatus: async () => status,
  saveProjectSync: async (_id: string, settings: ProjectSyncSettings) => { saved.push(settings); return status; },
  getProjectDetails: async () => ({ version: 1, revision: 1, fields: [], projectId: project.id }),
  listTaskMembers: async () => ({ members: [{ userId: "anna", name: "Anna", email: null, role: "owner" }, { userId: "ben", name: "Ben", email: null, role: "member" }, { userId: "cleo", name: "Cleo", email: null, role: "member" }] }),
  projectFolderConnections: async () => ({ layout: 2 as const, folders }),
  projectFolderAccess: async () => ({ gaps: [] }),
  shareProjectFolderConnection: async (_id: string, id: string, shared: boolean) => {
    changes.push(shared ? "publish" : "withdraw");
    folders = folders.map(folder => folder.id === id ? { ...folder, shared } : folder);
    return { folders };
  },
  storageRoots: async () => ({ roots: [{ id: "firm", name: "LegalStorage", kind: "firm" as const, writable: true }] }),
  projectFolderSources: async () => ({ sources: [] }),
  storageChildren: async (_id: string, _storage: string, path: string) => ({
    entries: path ? [] : [{ path: "Cases", name: "Cases", kind: "folder" as const, size: null, modifiedAt: null, id: casesId }],
    folder: { permission: "manager" as const },
  }),
  addProjectFolderConnection: async (_id: string, input: ProjectFolderInput) => {
    additions.push(input);
    folders = [{ id: crypto.randomUUID(), kind: "legal-storage", name: "Cases", folderId: casesId, shared: !input.private, state: "ready", location: ["Cases"] }];
    return { folders };
  },
  backOffice: async (path: string, options?: { method?: string; body?: unknown }) => {
    if (path.startsWith("?")) return { scope: "firm", directoryId: "firm:fixture", model: store.model("firm"), views: [], permissions: { ...actor, replicaId: "first" }, sync: { enabled: true, cursor: 0, pending: 0, error: null } };
    if (path === `/records/${project.id}/sharing`) {
      if (options?.method === "PUT") {
        changes.push("people");
        const body = Object(options.body), current = store.raw("firm", project.id);
        assert.ok(current);
        store.saveRecord("firm", actor, { id: project.id, objectId: "projects", revision: Reflect.get(body, "revision"), values: {}, sharing: Reflect.get(body, "sharing") });
      }
      return recordSharing(store, "firm", actor, project.id);
    }
    const answer = answerRecordQuery(store, "firm", actor, path, options?.body);
    if (answer) return answer;
    throw new Error(`Unexpected request ${path}`);
  },
};

const container = document.createElement("div");
document.body.append(container);
const root = createRoot(container);
const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const wait = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
const dialog = () => document.querySelector('[role="dialog"]')?.textContent ?? "";
function button(label: string) {
  const found = [...(document.querySelector('[role="dialog"]') ?? document).querySelectorAll<HTMLButtonElement>("button")].find(item => item.getAttribute("aria-label") === label || item.textContent?.trim() === label);
  assert.ok(found, `Missing button ${label}: ${dialog().slice(-1200)}`);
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
  const item = [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(entry => entry.textContent?.trim() === label || entry.textContent?.endsWith(label));
  assert.ok(item, `Missing menu item ${label}: ${dialog().slice(-800)}`);
  await click(item);
}
async function open() {
  cache.clear();
  await act(async () => root.render(<QueryClientProvider client={cache}><MemoryRouter><ProjectPermissions client={client} workspaceId="workspace-1" projectName="Kündigung" /></MemoryRouter></QueryClientProvider>));
  for (let step = 0; step < 3; step++) await wait();
  const trigger = [...document.querySelectorAll("button")].find(button => button.textContent === t("projects.details.change_permissions"));
  assert.ok(trigger);
  await click(trigger);
  for (let step = 0; step < 3; step++) await wait();
}

try {
  // The owner: the same people part as every record, with roles and the project's matters.
  await open();
  assert.ok(dialog().includes("Anna (you)") && dialog().includes("Ben") && dialog().includes("Can view"), dialog());
  assert.ok(dialog().includes("Also the people of its matters"), dialog());
  assert.ok(dialog().includes("Cleo") && dialog().includes("Through Acme ./. Beta"), dialog());
  assert.ok(dialog().includes("What is shared"), "What is shared stays");
  // Change two switches and Ben's role together. Link visibility is saved independently of the project content.
  for (const name of ["Exhibits", "Archive"]) {
    const control = [...document.querySelectorAll<HTMLElement>('[role="dialog"] [role="switch"]')].find(item => item.getAttribute("aria-label")?.includes(name));
    assert.ok(control, dialog());
    await click(control);
  }
  assert.deepEqual(changes, []);
  await click(button("Role of Ben"));
  await choose("Can manage");
  await click(button("Save"));
  assert.deepEqual(changes, ["withdraw", "people", "publish"]);
  assert.deepEqual(store.raw("firm", project.id)?.sharing, { entries: [{ kind: "user", id: "ben", role: "manage" }], follows: true });
  assert.equal(saved.length, 0);
  // What is shared alone goes with the project's record, its people as they were.
  await open();
  await click(button("Tabular Reviews, Notes, Calendar, Tasks, and Project details"));
  // Its row's label, as a click on the switch inside a label is counted twice here.
  const notes = [...document.querySelectorAll<HTMLElement>('[role="dialog"] label')].find(label => label.textContent === "Notes")?.querySelector<HTMLElement>("span.flex-1");
  assert.ok(notes, dialog());
  await act(async () => notes.click());
  await wait();
  await click(button("Save"));
  assert.deepEqual(store.raw("firm", project.id)?.sharing, { entries: [{ kind: "user", id: "ben", role: "manage" }], follows: true, scope: { ...scope, notes: false } });
  assert.equal(saved.length, 0);

  // Ben manages it: he changes who has it and what is shared, together, and can leave.
  actor = ben;
  status = { ...status, role: "member", viewerUserId: "ben", settings: { ...status.settings, roles: { ben: "manager" } } };
  await open();
  assert.ok(dialog().includes("Ben (you)") && dialog().includes("Can manage"), dialog());
  assert.ok(button("Add people") && button("Leave project"));
  assert.ok(!dialog().includes("Only Anna"), "Who manages may change it");
  await click(button("Add people"));
  await choose("Cleo");
  await click(button("Tabular Reviews, Calendar, Tasks, and Project details"));
  const tasks = [...document.querySelectorAll<HTMLElement>('[role="dialog"] label')].find(label => label.textContent === "Tasks")?.querySelector<HTMLElement>("span.flex-1");
  assert.ok(tasks, dialog());
  await act(async () => tasks.click());
  await wait();
  await click(button("Save"));
  assert.deepEqual(store.raw("firm", project.id)?.sharing, { entries: [{ kind: "user", id: "ben", role: "manage" }, { kind: "user", id: "cleo", role: "edit" }], follows: true,
    scope: { ...scope, notes: false, tasks: false } });
  assert.equal(saved.length, 0);

  // Not at the firm yet: shared through the project's own settings, roles included.
  actor = anna;
  status = { ...status, mode: "local", role: null, viewerUserId: "anna", settings: { access: "members", memberIds: [], scope } };
  await open();
  await click(button("Add people"));
  await choose("Ben");
  await click(button("Role of Ben"));
  await choose("Can view");
  await click(button("Share"));
  assert.deepEqual(saved.at(-1), { access: "members", memberIds: ["ben"], roles: { ben: "viewer" }, scope });

  // Adding a link to a project without people must not enroll it in project sharing.
  folders = [];
  await open();
  assert.ok(dialog().includes(t("filing.no_links")), dialog());
  await click(button(t("filing.link_or_create")));
  const pickerButton = (label: string) => {
    const item = [...document.querySelectorAll<HTMLButtonElement>("button")].find(element => element.textContent?.trim() === label);
    assert.ok(item, "Missing " + label);
    return item;
  };
  await click(pickerButton(t("files.legalwork_storage") + t("project_folders.legal_storage_hint")));
  await click(pickerButton("Cases"));
  await click(pickerButton(t("folders.use_named", { name: "Cases" })));
  const draft = [...document.querySelectorAll('[role="switch"]')].find(item => item.getAttribute("aria-label") === t("filing.share_named", { name: "Cases" }));
  assert.equal(draft?.getAttribute("aria-checked"), "true");
  assert.deepEqual(additions, []);
  await click(button("Save"));
  assert.deepEqual(additions, [{ kind: "legal-storage", folderId: casesId }]);
  assert.equal(saved.length, 1);

  // The firm's sync is off: it says so, and nothing that would fail is offered.
  useOrgPolicyStore.setState({ view: { orgName: "Kanzlei", entries: {}, recordSync: { backOffice: "off", projects: "off" } } });
  await open();
  assert.ok(dialog().includes("Your firm has turned off sync. This project stays on this computer."), dialog());
  assert.ok(button("Add people").disabled);
  console.log("Project share people flow passed");
} finally {
  await act(async () => root.unmount());
  cache.clear(); store.close(); await window.happyDOM.close();
}
// Base UI leaves a timer behind once a dialog has opened its panels; the flow is done.
process.exit(0);
