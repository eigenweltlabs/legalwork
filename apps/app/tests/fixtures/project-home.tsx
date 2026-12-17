import { mock } from "bun:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { SavedReviewSchema } from "@legalwork/types/reviews";
import type { LegalworkServerClient } from "../../src/app/lib/legalwork-server";
import type { WorkspaceSessionGroup } from "../../src/app/types";
import type { PanelTab } from "../../src/react-app/domains/session/panel/panel-tab-store";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Element: window.Element, Node: window.Node,
  Event: window.Event, CustomEvent: window.CustomEvent, MutationObserver: window.MutationObserver,
  IntersectionObserver: window.IntersectionObserver, ResizeObserver: window.ResizeObserver,
  getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });

// These project fields normally connect to the firm's record store.
mock.module("../../src/react-app/domains/workspace/project-record-values", () => ({ ProjectRecordValues: () => null }));
mock.module("../../src/react-app/domains/workspace/project-matter-clients", () => ({ ProjectMatterClients: () => null }));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { ProjectHome } = await import("../../src/react-app/domains/workspace/project-home");
const { ProjectSessionPreview } = await import("../../src/react-app/domains/workspace/project-sessions-page");
const { ProjectFoldersPanel } = await import("../../src/react-app/domains/workspace/project-folders-panel");
const { ProjectPersonalisationProvider } = await import("../../src/react-app/domains/workspace/project-personalisation-modal");
const { PanelTabDestinationProvider } = await import("../../src/react-app/domains/session/panel/panel-tab-destination");
const { t } = await import("../../src/i18n");

const projectId = "desktop-project", workspaceId = "server-workspace";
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
  getProjectDetails: async () => ({ version: 1, layout: 2, revision: 1, fields: [] }),
  projectFolderSources: async () => ({ sources: [] }),
  projectFolders: async () => ({ main: { name: "Original folder", path: "/example", location: { kind: "local" } }, folders: [] }),
  projectRemoteFolders: async () => ({ revision: 1, initialization: "ready", folders: [] }),
  projectSetup: async () => ({ notesFolder: "Notes" }),
  scheduledTasks: async () => ({ tasks: [] }),
  calendarOccurrences: async () => ({ occurrences: [] }),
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
const tabs: PanelTab[] = [], chats: string[] = [], files: string[] = [];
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
try {
  await act(async () => root.render(<QueryClientProvider client={cache}><MemoryRouter>
    <PanelTabDestinationProvider destination={{ kind: "workspace", workspaceId: projectId }} onOpen={tab => tabs.push(tab)}>
      <ProjectPersonalisationProvider client={client} groups={[group]}>
        <ProjectHome client={client} workspaceId={workspaceId} projectId={projectId} name="Example" active inWorkspace isRemoteWorkspace
          onOpenFile={() => {}} onBeforeDeleteNote={() => true} onNewSession={() => {}} onStartRecording={() => {}} tasksView={<div>Tasks</div>}
          sessionsPreview={<ProjectSessionPreview group={group} onOpen={id => chats.push(id)} />}
          filesPreview={<ProjectFoldersPanel previewLimit={5} local={{ client, workspaceId, active: true, workspaceRoot: "/example", isRemoteWorkspace: false,
            onOpenFile: file => files.push(file.name) }} onOpenStorageFile={() => {}} />} />
      </ProjectPersonalisationProvider>
    </PanelTabDestinationProvider>
  </MemoryRouter></QueryClientProvider>));
  await settle();
  const sessions = bySection(t("projects.sessions")), folders = bySection(t("projects.folders_files"));
  assert.deepEqual([...sessions.querySelectorAll("li button")].map(b => b.title), ["Chat 6", "Chat 5", "Chat 4", "Chat 3", "Chat 2"]);
  await click("Chat 5", sessions);
  assert.deepEqual(chats, ["5"]);
  await click(t("projects.view_all"), sessions);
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
  await click(t("projects.view_all"), folders);
  const reviewSection = bySection(t("projects.tabular_reviews"));
  await click(t("projects.view_all"), reviewSection);
  assert.deepEqual(tabs.map(tab => tab.type === "project-view" && tab.view), ["sessions", "files", "reviews"]);
  await click("Supplier terms", reviewSection);
  assert.equal(tabs.at(-1)?.id, `review:${reviews[0].id}`);
  await click(t("projects.new_tabular_review"), container.querySelector("header")!);
  await settle();
  await click(t("review.create"));
  await settle();
  assert.equal(reviews.length, 2);
  assert.equal(tabs.at(-1)?.id, `review:${reviews[0].id}`);
  assert.ok(reviewSection.textContent?.includes(reviews[0].name));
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
  console.log("Project Home passed");
} finally {
  await act(async () => root.unmount());
  cache.clear();
  await window.happyDOM.close();
}

// Some imported app stores retain timers for the lifetime of the renderer.
process.exit(0);
