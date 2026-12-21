import { mock } from "bun:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { SavedReviewSchema } from "@legalwork/types/reviews";
import type { CalendarOccurrence } from "@legalwork/types/calendar";
import type { ProjectSyncStatus } from "@legalwork/types/workspace";
import { BackOfficeRecordSchema, defaultBackOfficeModel } from "@legalwork/types/back-office";
import { answerFromRecords } from "./back-office-query";
import type { LegalworkServerClient } from "../../src/app/lib/legalwork-server";
import type { WorkspaceSessionGroup } from "../../src/app/types";
import type { PanelTab } from "../../src/react-app/domains/session/panel/panel-tab-store";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  SVGElement: window.SVGElement, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Element: window.Element, Node: window.Node,
  Event: window.Event, CustomEvent: window.CustomEvent, MutationObserver: window.MutationObserver,
  IntersectionObserver: window.IntersectionObserver, ResizeObserver: window.ResizeObserver,
  getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });

// These project fields normally connect to the firm's record store.
mock.module("../../src/react-app/domains/workspace/project-record-values", () => ({ ProjectRecordValues: () => null }));
mock.module("../../src/react-app/domains/workspace/project-matter-clients", () => ({
  ProjectMatterClients: ({ linksOnly }: { linksOnly: boolean }) => linksOnly ? "Matter and client rows" : "Matter details",
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { WorkspaceProvider } = await import("../../src/react-app/shell/workspace-provider");
const { ProjectDetails } = await import("../../src/react-app/domains/workspace/project-details");
const { ProjectPermissions } = await import("../../src/react-app/domains/workspace/project-sync");
const { ProjectFoldersPanel } = await import("../../src/react-app/domains/workspace/project-folders-panel");
const { ProjectPersonalisationProvider } = await import("../../src/react-app/domains/workspace/project-personalisation-modal");
const { PanelTabDestinationProvider } = await import("../../src/react-app/domains/session/panel/panel-tab-destination");
const { backOfficeRecordTab } = await import("../../src/react-app/domains/session/panel/panel-tab-store");
const { t } = await import("../../src/i18n");

const projectId = "desktop-project", workspaceId = "server-workspace";
// The project's record in Back Office: Edit project and the open button need it to be there.
const recordId = "6f0c6b62-5d3e-4a59-9a43-2f1d8a7c9e01";
const projectRecord = BackOfficeRecordSchema.parse({ id: recordId, objectId: "projects", revision: 1, schemaRevision: 1, ownerId: "me",
  values: { name: "Example" }, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", archivedAt: null });
const group: WorkspaceSessionGroup = {
  workspace: { id: projectId, name: "Example", path: "/example", preset: "starter", workspaceType: "local" },
  status: "ready",
  sessions: [2, 4, 1, 7, 5, 6, 3].map(i => ({ id: String(i), title: `Chat ${i}`, time: { updated: i, archived: i === 7 ? 8 : undefined } })),
};
const saved = (name: string) => SavedReviewSchema.parse({
  id: crypto.randomUUID(), name, revision: 1, createdAt: 1, updatedAt: 1,
  settings: { mode: "jev", jev: { providerId: "firm", model: "test" }, llm: null },
  columns: [], documents: [], cells: [], status: "draft", runId: null,
});
const reviews = [saved("Supplier terms")];
const client: LegalworkServerClient = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  getProjectDetails: async () => ({ version: 1, layout: 2, revision: 1, fields: [], projectId: recordId }),
  backOffice: async (path, options) => {
    if (path.startsWith("?")) return { scope: "local", directoryId: "local:details-fixture", model: defaultBackOfficeModel(), views: [],
      permissions: { userId: "me", model: true, edit: true, finance: true }, sync: { enabled: false, cursor: 0, pending: 0, error: null } };
    if (path === "/query") return answerFromRecords([projectRecord], options?.body);
    throw new Error(`Unexpected request ${path}`);
  },
  projectFolderSources: async () => ({ sources: [] }),
  projectFolders: async () => ({ main: { name: "Original folder", path: "/example", location: { kind: "local" } }, folders: [] }),
  projectRemoteFolders: async () => ({ revision: 1, initialization: "ready", folders: [] }),
  projectSetup: async () => ({ notesFolder: "Notes" }),
  scheduledTasks: async () => ({ tasks: [] }),
  calendarOccurrences: async (id, from, to) => {
    assert.equal(id, workspaceId);
    const due: CalendarOccurrence = { id: "due", itemId: "due", uid: "due", projectId, projectName: "Example", kind: "deadline",
      title: "Next filing", start: from, end: null, allDay: true, timeZone: "Europe/Berlin", status: "active",
      assigneeUserId: null, provenance: null, verified: true, recurring: false };
    return { occurrences: [{ ...due, start: to, title: "Later filing" }, { ...due, status: "cancelled", title: "Cancelled deadline" },
      { ...due, kind: "event", title: "Meeting" }, due] };
  },
  projectFolderConnections: async () => ({ layout: 2, folders: [
    { id: "main", name: "Case documents", kind: "legal-storage", state: "ready", location: ["Case documents"], shared: true, storagePath: "Case documents", folderId: "case" },
    { id: "extra", name: "Exhibits", kind: "local", state: "ready", location: ["Exhibits"], shared: false, localPath: "/exhibits", path: "/exhibits" },
  ] }),
  listWorkspaceDirectory: async (id, path) => {
    assert.equal(id, workspaceId);
    if (path === "/exhibits") return { path, truncated: false, entries: [{ kind: "dir", name: "Photos", path: "/exhibits/Photos" }] };
    return { path, truncated: false, entries: path ? [] : ["old.pdf", "third.pdf", "second.pdf", "first.pdf", ".hidden", "desktop.ini"].map((name, updatedAt) => ({ kind: "file", name, path: name, updatedAt })) };
  },
  listReviews: async id => {
    assert.equal(id, workspaceId);
    return { reviews: reviews.map(item => ({ ...item, documents: 2, columns: 1, completed: 0, total: 2 })) };
  },
  createReview: async (id, input) => {
    assert.equal(id, workspaceId);
    const review = saved(input.name);
    reviews.unshift(review);
    return review;
  },
};

const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const container = document.createElement("div");
document.body.append(container);
const root = createRoot(container);
const tabs: PanelTab[] = [], files: string[] = [];
const bySection = (label: string) => {
  const section = container.querySelector(`section[aria-label="${label}"]`);
  assert.ok(section, label);
  return section;
};
const click = async (label: string, area: ParentNode = document) => {
  const button = [...area.querySelectorAll("button")].find(item => !item.disabled && !item.closest("[hidden]") &&
    (item.textContent?.trim() === label || item.title === label || item.getAttribute("aria-label") === label));
  assert.ok(button, `Missing visible button ${label}`);
  await act(async () => button.click());
};
const settle = async () => {
  for (let i = 0; i < 3; i++) await act(async () => { await Bun.sleep(10); });
};
const render = async (content: React.ReactNode) => {
  await act(async () => root.render(<QueryClientProvider client={cache}><MemoryRouter>
    <PanelTabDestinationProvider destination={{ kind: "workspace", workspaceId: projectId }} onOpen={tab => tabs.push(tab)}>
      <ProjectPersonalisationProvider client={client} groups={[group]}>
        <WorkspaceProvider workspaces={[group.workspace]} baseUrl="" token="" onOpenSession={() => {}}>
          {content}
        </WorkspaceProvider>
      </ProjectPersonalisationProvider>
    </PanelTabDestinationProvider>
  </MemoryRouter></QueryClientProvider>));
  await settle();
};
try {
  await render(<ProjectDetails client={client} workspaceId={workspaceId} projectId={projectId} name="Example" active isRemoteWorkspace
    onOpenFile={() => {}} onStartRecording={() => {}} />);
  assert.equal(container.querySelector("h2")?.textContent, "Example");
  const records = bySection(t("sidebar.backOffice"));
  assert.equal(records.textContent?.replace(t("sidebar.backOffice"), ""), "Matter and client rows");
  // The project itself opens in Back Office, in a tab of its own.
  await click(t("projects.details.open_back_office"), records);
  assert.deepEqual(tabs.at(-1), backOfficeRecordTab("projects", recordId, "Example"));
  assert.ok(!container.textContent?.includes("Matter details"));
  // Only the next deadline shows: not later ones, cancelled ones or events.
  assert.ok(bySection(t("projects.next_deadline")).querySelector(".lw-project-deadline")?.textContent?.includes("Next filing"));
  assert.doesNotMatch(container.textContent ?? "", /Later filing|Cancelled deadline|Meeting/);
  assert.ok(bySection(t("personalisation.project_prompt_menu")).textContent?.includes(t("projects.details.personalise")));
  // No chat box and no app links: those are New chat and + in the tab strip.
  assert.equal(container.querySelector('[contenteditable="true"]'), null);
  assert.ok(!container.textContent?.includes(t("projects.folders_files")));
  const menu = container.querySelector(`button[aria-label="${t("projects.project_options")}"]`);
  assert.ok(menu);
  await act(async () => { menu.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  await settle();
  const create = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.trim() === t("projects.new_tabular_review"));
  assert.ok(create);
  await act(async () => create.click());
  await settle();
  // It opens as a page of the sidebar with a back button, not as a dialog over the app.
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(container.querySelector(`section[aria-label="${t("sidebar.backOffice")}"]`), null);
  // The project's name and buttons stay in the header above the page.
  assert.equal(container.querySelector("h2")?.textContent, "Example");
  assert.equal(container.querySelector('[data-slot="dialog-content"] h2')?.textContent, t("review.new"));
  await click(t("common.back"));
  assert.ok(bySection(t("sidebar.backOffice")));
  const menuAgain = container.querySelector(`button[aria-label="${t("projects.project_options")}"]`);
  assert.ok(menuAgain);
  await act(async () => { menuAgain.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  await settle();
  const again = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.trim() === t("projects.new_tabular_review"));
  assert.ok(again);
  await act(async () => again.click());
  await settle();
  await click(t("review.create"));
  await settle();
  assert.ok(bySection(t("sidebar.backOffice")), "Saving goes back to the details");
  assert.equal(reviews.length, 2);
  assert.equal(tabs.at(-1)?.id, `review:${reviews[0].id}`);
  await render(<section aria-label={t("projects.folders_files")}>
    <ProjectFoldersPanel previewLimit={5} local={{ client, workspaceId, active: true, workspaceRoot: "/example", isRemoteWorkspace: false,
      onOpenFile: file => files.push(file.name) }} onOpenStorageFile={() => {}} />
  </section>);
  const folders = bySection(t("projects.folders_files"));
  assert.match(folders.textContent ?? "", /Case documents.*Exhibits.*first\.pdf.*second\.pdf.*third\.pdf/);
  assert.doesNotMatch(folders.textContent ?? "", /old\.pdf|hidden|desktop\.ini/);
  await click("first.pdf", folders);
  assert.deepEqual(files, ["first.pdf"]);
  const openFolder = async (name: string) => {
    const row = [...folders.querySelectorAll("button")].find(button => button.textContent?.includes(name));
    assert.ok(row);
    await act(async () => row.click());
    await settle();
  };
  await openFolder("Case documents");
  await click(t("common.back"), folders);
  await settle();
  assert.ok(folders.textContent?.includes("first.pdf"));
  await openFolder("Exhibits");
  await click("Photos", folders);
  await settle();
  assert.ok(folders.textContent?.includes(t("workspace_files.empty_title")));
  await click(t("common.back"), folders);
  await settle();
  assert.ok(folders.querySelector('button[title="Photos"]'));
  await click(t("common.back"), folders);
  assert.ok(folders.textContent?.includes("Case documents"));
  // Projects created before folder connections still have their original working folder.
  await act(async () => { cache.setQueryData(["project-folder-connections", client.baseUrl, workspaceId], { layout: "legacy", folders: [] }); });
  await settle();
  assert.ok(folders.textContent?.includes("Original folder"));
  assert.ok(folders.textContent?.includes("first.pdf"));
  await act(async () => { cache.setQueryData(["workspace-files", workspaceId, "", client.baseUrl], { path: "", entries: [], truncated: false }); });
  await openFolder("Original folder");
  assert.ok(folders.textContent?.includes(t("workspace_files.empty_title")));
  await click(t("common.back"), folders);
  assert.ok(folders.textContent?.includes("Original folder"));
  // Permissions: the owner, then each colleague with their role, and the button to change them.
  const status: ProjectSyncStatus = { workspaceId, connected: true, mode: "synced", role: "owner", viewerUserId: "me", ownerUserId: "me",
    settings: { access: "members", memberIds: ["ana", "ben"], roles: { ben: "viewer" },
      scope: { documents: true, notes: true, tasks: true, recordings: true, metadata: true, reviews: true } },
    state: "synced", lastSyncAt: null, error: null, pendingChanges: 0, conflicts: [], skipped: [], notesPaused: null, notesBlockedBy: null,
    pausedDeletions: 0, ownFolder: false, offer: null };
  const person = (userId: string, name: string) => ({ userId, name, email: null, role: "member" });
  const sharingClient: LegalworkServerClient = { ...client, projectSyncStatus: async () => status,
    listTaskMembers: async () => ({ members: [person("me", "Dana Example"), person("ana", "Ana Example"), person("ben", "Ben Example")] }),
    backOffice: async () => { throw new Error("offline"); } };
  await render(<section aria-label={t("projects.details.permissions")}>
    <ProjectPermissions client={sharingClient} workspaceId={workspaceId} projectName="Example" />
  </section>);
  const permissions = [...bySection(t("projects.details.permissions")).querySelectorAll("li")].map(item => item.textContent);
  assert.deepEqual(permissions, [
    t("project_sync.you", { name: "Dana Example" }) + t("project_sync.owner"),
    "Ana Example" + t("sharing.role_edit"),
    "Ben Example" + t("sharing.role_view"),
  ]);
  assert.ok([...bySection(t("projects.details.permissions")).querySelectorAll("button")].some(button => button.textContent === t("projects.details.change_permissions")));
  console.log("Project details passed");
} finally {
  await act(async () => root.unmount());
  cache.clear();
  await window.happyDOM.close();
}

// Some imported app stores retain timers for the lifetime of the renderer.
process.exit(0);
