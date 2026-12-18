import { mock } from "bun:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { SavedReviewSchema } from "@legalwork/types/reviews";
import type { CalendarOccurrence } from "@legalwork/types/calendar";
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
  ProjectMatterClients: ({ linksOnly }: { linksOnly: boolean }) => linksOnly ? "Matter and client links" : "Matter details",
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { AppHome } = await import("../../src/react-app/domains/session/home/app-home");
const { submitHomeMessage } = await import("../../src/react-app/domains/session/home/home-submission");
const { WorkspaceProvider } = await import("../../src/react-app/shell/workspace-provider");
const { ProjectHome } = await import("../../src/react-app/domains/workspace/project-home");
const { ProjectSessionPreview } = await import("../../src/react-app/domains/workspace/project-sessions-page");
const { ProjectFoldersPanel } = await import("../../src/react-app/domains/workspace/project-folders-panel");
const { ProjectPersonalisationProvider } = await import("../../src/react-app/domains/workspace/project-personalisation-modal");
const { PanelTabDestinationProvider } = await import("../../src/react-app/domains/session/panel/panel-tab-destination");
const { t } = await import("../../src/i18n");
const { useUiStateStore } = await import("../../src/react-app/shell/ui-state-store");
const { useHomeAppsStore } = await import("../../src/react-app/domains/workspace/home-apps-store");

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
  const submitted: string[] = [];
  let failed = false;
  const pending = { sessionId: null, uploads: new Map() };
  await render(<ProjectHome client={client} workspaceId={workspaceId} projectId={projectId} name="Example" active isRemoteWorkspace
    onOpenFile={() => {}} onNewSession={() => {}} onStartRecording={() => {}}
    composer={<AppHome inProject projectId={projectId} disabled={false} providerConnectedCount={1} onConnect={() => {}}
      selectedModel={{ providerID: "test", modelID: "example" }} modelLocked onModelChange={() => {}}
      modelVariant={null} modelVariantLabel="Standard" modelBehaviorOptions={[]} onModelVariantChange={() => {}}
      onSend={async (text, attachments) => {
        await submitHomeMessage({ workspaceId, text, attachments, pending, files: [], client,
          createSession: async () => ({ id: "example-chat" }),
          sendPrompt: async (id, prompt) => {
            if (!failed) { failed = true; throw new Error("Offline"); }
            submitted.push(id, prompt);
          },
        });
      }} />}
    sessionsPreview={<ProjectSessionPreview group={group} onOpen={id => chats.push(id)} />} />);
  assert.equal(container.querySelector("h1")?.textContent, "Example");
  assert.equal(container.querySelector("[data-workspace-icon]"), null);
  assert.ok(container.textContent?.includes("Matter and client links"));
  assert.ok(!container.textContent?.includes("Matter details"));
  assert.equal(container.querySelector(".lw-home-project-picker"), null);
  assert.ok(container.querySelector(".lw-project-deadline")?.textContent?.includes("Next filing"));
  assert.doesNotMatch(container.textContent ?? "", /Later filing|Cancelled deadline|Meeting/);
  // Home's box is the New Chat composer.
  assert.ok(container.textContent?.includes(t("composer.placeholder")));
  for (const label of [t("composer.attach_files"), t("composer.tools_label"), t("composer.run_task")])
    assert.ok(container.querySelector(`button[aria-label="${label}"]`), label);
  const { $getRoot, getNearestEditorFromDOMNode } = await import("lexical");
  const editor = getNearestEditorFromDOMNode(container.querySelector('[contenteditable="true"]')!);
  assert.ok(editor);
  await act(async () => editor.update(() => $getRoot().selectEnd().insertText("Review the draft")));
  await click(t("composer.run_task"));
  await settle();
  assert.ok(container.textContent?.includes("Offline"));
  assert.equal(editor.getEditorState().read(() => $getRoot().getTextContent()), "Review the draft");
  await click(t("composer.run_task"));
  await settle();
  assert.deepEqual(submitted, ["example-chat", "Review the draft"]);
  assert.equal(editor.getEditorState().read(() => $getRoot().getTextContent()), "");
  const sessions = bySection(t("projects.recent_sessions"));
  assert.deepEqual([...sessions.querySelectorAll("li button")].map(b => b.title), ["Chat 6", "Chat 5", "Chat 4", "Chat 3"]);
  await click("Chat 5", sessions);
  assert.deepEqual(chats, ["5"]);
  await click(t("project_browser.recent"), sessions);
  {
    // Four apps sit under the chat box: without history the defaults it has (no Browser or Back Office here), then the next in line.
    const apps = container.querySelector(`nav[aria-label="Example"]`);
    assert.ok(apps);
    const shown = () => [...apps.querySelectorAll(":scope > button")].map(button => button.textContent?.trim());
    const [folders, reviews, deadlines, tasks, notes, recordings, more] = ["projects.folders_files", "projects.tabular_reviews", "native.deadlines",
      "projects.tasks", "projects.notes", "recorder.recordings_title", "projects.more_apps"].map(key => t(key));
    assert.deepEqual(shown(), [folders, reviews, deadlines, tasks, more]);
    await click(tasks, apps);
    await click(deadlines, apps);
    await click(reviews, apps);
    await click(folders, apps);
    assert.deepEqual(tabs.map(tab => tab.type === "project-view" && tab.view), ["sessions", "tasks", "calendar", "reviews"]);
    // Folders & files opens in the sidebar.
    assert.equal(useUiStateStore.getState().fileSidebarState[`workspace:${projectId}`], "files");
    // More lists every app. One used from there joins the four in place of the one used longest ago; the others keep their places.
    await click(more, apps);
    await settle();
    const all = document.querySelector(`[aria-label="${t("projects.all_apps")}"]`);
    assert.ok(all);
    // Your apps always shows, with the way to the App Store, even before the member has an app.
    assert.ok(all.textContent?.includes(t("apps.tab_menu_empty")));
    assert.ok([...all.querySelectorAll("button")].some(button => button.textContent === t("sidebar.app_store")));
    assert.deepEqual([...all.querySelectorAll("button[aria-pressed]")].map(button => button.getAttribute("aria-label")),
      [folders, reviews, deadlines, tasks, notes, recordings].map(name => t("projects.pin_home_app", { name })));
    await click(notes, all);
    await settle();
    assert.equal(tabs.at(-1)?.type === "project-view" && tabs.at(-1)?.view, "notes");
    assert.deepEqual(shown(), [folders, reviews, deadlines, notes, more]);
    // A pinned app always shows, first. Four pins fill the row, and More says so.
    await click(more, apps);
    await settle();
    const menu = document.querySelector(`[aria-label="${t("projects.all_apps")}"]`);
    assert.ok(menu);
    await click(t("projects.pin_home_app", { name: recordings }), menu);
    assert.deepEqual(shown(), [recordings, folders, reviews, notes, more]);
    for (const name of [tasks, notes, deadlines]) await click(t("projects.pin_home_app", { name }), menu);
    assert.deepEqual(shown(), [recordings, tasks, notes, deadlines, more]);
    assert.ok(menu.textContent?.includes(t("projects.home_apps_full")));
    assert.ok(menu.querySelector<HTMLButtonElement>(`button[aria-label="${t("projects.pin_home_app", { name: folders })}"]`)?.disabled);
    await click(t("projects.unpin_home_app", { name: tasks }), menu);
    assert.deepEqual(useHomeAppsStore.getState().pinned, ["recordings", "notes", "calendar"]);
    assert.deepEqual(shown(), [recordings, notes, deadlines, folders, more]);
  }
  const menu = container.querySelector(`button[aria-label="${t("projects.project_options")}"]`);
  assert.ok(menu);
  await act(async () => { menu.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  await settle();
  const create = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.trim() === t("projects.new_tabular_review"));
  assert.ok(create);
  await act(async () => create.click());
  await settle();
  await click(t("review.create"));
  await settle();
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
  console.log("Project Home passed");
} finally {
  await act(async () => root.unmount());
  cache.clear();
  await window.happyDOM.close();
}

// Some imported app stores retain timers for the lifetime of the renderer.
process.exit(0);
