import assert from "node:assert/strict";
import { Window } from "happy-dom";
import type { ProjectFolderStatus, ProjectSyncStatus } from "@legalwork/types/workspace";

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
const { MemoryRouter, useLocation } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { ProjectShareButton } = await import("../../src/react-app/domains/workspace/project-sync");
const { FolderStateChip, MissingDriveFolder, NotConnectedFolder } = await import("../../src/react-app/domains/workspace/project-folder-connections");
const { t } = await import("../../src/i18n");

// Anna's project, shared with Ben: a folder in Tresorit, one in LegalStorage Ben can't open, and one only on her computer.
const tresorit: ProjectFolderStatus = { id: crypto.randomUUID(), kind: "local", name: "1001-00002", path: "/Users/anna/Tresorit/demodms/1001-00002", shared: true, state: "ready", location: [] };
const legal: ProjectFolderStatus = { id: crypto.randomUUID(), kind: "legal-storage", name: "10002", folderId: crypto.randomUUID(), storagePath: "Mandanten/10002", shared: true, state: "ready", location: ["Mandanten", "10002"] };
const papers: ProjectFolderStatus = { id: crypto.randomUUID(), kind: "local", name: "Unterlagen", path: "/Users/anna/Documents/Unterlagen", shared: false, state: "ready", location: ["Documents", "Unterlagen"] };
const status: ProjectSyncStatus = {
  workspaceId: "workspace-1", connected: true, mode: "synced", role: "owner", viewerUserId: "anna", ownerUserId: "anna",
  settings: { access: "members", memberIds: ["ben"], scope: { documents: false, notes: true, tasks: true, recordings: false, metadata: true, reviews: true, calendar: true } },
  state: "synced", lastSyncAt: null, error: null, pendingChanges: 0, conflicts: [], skipped: [], pausedDeletions: 0, ownFolder: false, offer: null,
};
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  projectSyncStatus: async () => status,
  listTaskMembers: async () => ({ members: [{ userId: "anna", name: "Anna", email: null, role: "owner" }, { userId: "ben", name: "Ben", email: null, role: "member" }] }),
  projectFolderConnections: async () => ({ layout: 2 as const, folders: [tresorit, legal, papers] }),
  projectFolderAccess: async () => ({ gaps: [{ folderConnectionId: legal.id, folderId: legal.folderId ?? "", name: legal.name, userIds: ["ben"] }] }),
  storageRoots: async () => ({ roots: [{ id: "firm", name: "LegalStorage", kind: "firm" as const, writable: true },
    { id: "disk:tresorit", name: "Tresorit", kind: "disk" as const, service: "Tresorit", writable: true, localPath: "/Users/anna/Tresorit" }] }),
};

const container = document.createElement("div");
document.body.append(container);
const root = createRoot(container);
const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const text = () => document.body.textContent ?? "";
const byLabel = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`);

try {
  await act(async () => root.render(<QueryClientProvider client={cache}><MemoryRouter>
    <ProjectShareButton client={client} workspaceId="workspace-1" projectName="Akte" />
  </MemoryRouter></QueryClientProvider>));
  await settle();
  const open = document.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
  assert.ok(open);
  await act(async () => open.click());
  await settle();

  // Folder connections are part of What is shared, each in view with its switch; there is no Folders section of their own.
  const titles = [...document.querySelectorAll("h3")].map((heading) => heading.textContent);
  assert.ok(titles.includes(t("project_sync.scope_title")));
  assert.ok(!titles.includes(t("project_folders.title")) && !titles.includes(t("project_folders.connections_title")));
  // Always in sight: the folder only on this computer, with its copy, and who can't open the LegalStorage folder.
  assert.ok(text().includes(t("project_folders.only_here_notice", { name: "Unterlagen" })));
  assert.ok([...document.querySelectorAll("button")].some((button) => button.textContent === t("project_folders.copy_action")));
  assert.ok([...document.querySelectorAll("button")].some((button) => button.textContent === t("project_folders.share_folder")), "Share folder… beside who can't open it");

  assert.ok(text().includes(t("project_folders.connections_title")));
  assert.ok(byLabel(t("project_folders.include_named", { name: "1001-00002" })));
  assert.ok(byLabel(t("project_folders.include_named", { name: "10002" })));
  assert.equal(byLabel(t("project_folders.include_named", { name: "Unterlagen" })), null, "A folder only here has no connection to share");
  assert.ok(text().includes("Tresorit › demodms"), "A folder in Tresorit reads from Tresorit");
  // Only the Tresorit folder's access LegalWork can't see: its ⓘ opens the note on click.
  const notes = document.querySelectorAll<HTMLButtonElement>(`[aria-label="${t("project_folders.access_unchecked_label")}"]`);
  assert.equal(notes.length, 1);
  await act(async () => notes[0].click());
  await settle();
  assert.ok(text().includes(t("project_folders.access_unchecked")));

  // On Ben's computer, a shared Nextcloud folder that isn't where Anna has it: one found elsewhere is offered.
  const chosen: string[] = [];
  const missing: ProjectFolderStatus = { id: crypto.randomUUID(), kind: "cloud", name: "Acme", shared: true, state: "missing", location: ["Mandate", "Acme"], found: "/Users/ben/Nextcloud/Acme",
    remote: { id: crypto.randomUUID(), connectionId: "legalwork:shared-folder", connectionName: "Nextcloud", connectionFingerprint: "a".repeat(64), folder: { path: "Mandate/Acme", name: "Acme" } } };
  const bens = { ...client, chooseProjectFolderHere: async (_workspaceId: string, _id: string, path: string) => { chosen.push(path); return { folders: [{ ...missing, state: "ready" as const, localPath: path }] }; } };
  await act(async () => root.render(<QueryClientProvider client={cache}><MissingDriveFolder client={bens} workspaceId="workspace-1" folder={missing} /></QueryClientProvider>));
  assert.ok(text().includes(t("project_folders.here_found", { path: "/Users/ben/Nextcloud/Acme" })));
  const use = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === t("folders.use_folder"));
  assert.ok(use);
  await act(async () => use.click());
  await settle();
  assert.deepEqual(chosen, ["/Users/ben/Nextcloud/Acme"]);
  await act(async () => root.render(<QueryClientProvider client={cache}><MissingDriveFolder client={bens} workspaceId="workspace-1" folder={{ ...missing, state: "ready" }} /></QueryClientProvider>));
  assert.ok(!text().includes(t("folders.use_folder")), "Nothing to do once it is here");

  // On Ben's computer, a folder in Anna's Google Drive: not connected, never a sync problem; it names Google Drive and opens it in File storage settings.
  const sales: ProjectFolderStatus = { id: crypto.randomUUID(), kind: "cloud", name: "Sales", shared: true, state: "no-access", notConnected: "service", location: ["Shared drives", "Sales"],
    remote: { id: crypto.randomUUID(), connectionId: "connector:google-drive:anna-account", connectionName: "Google Drive", connectionFingerprint: "a".repeat(64), folder: { path: "Sales", name: "Sales" } } };
  let at = "";
  const Where = () => { const location = useLocation(); at = location.pathname + location.search; return null; };
  await act(async () => root.render(<MemoryRouter><FolderStateChip folder={sales} /><NotConnectedFolder workspaceId="workspace-1" folder={sales} /><Where /></MemoryRouter>));
  assert.ok(text().includes(t("project_folders.state_not_connected")) && !text().includes(t("project_sync.state_error")));
  assert.ok(text().includes(t("project_folders.not_connected", { name: "Google Drive" })));
  const connect = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === t("project_folders.connect_service", { name: "Google Drive" }));
  assert.ok(connect);
  await act(async () => connect.click());
  assert.equal(at, `/workspace/workspace-1/settings/extensions/storage?connection=${encodeURIComponent("native:google-drive")}`);
  // With another Google Drive account connected here: said so, with its settings.
  await act(async () => root.render(<MemoryRouter><NotConnectedFolder workspaceId="workspace-1" folder={{ ...sales, notConnected: "account" }} /></MemoryRouter>));
  assert.ok(text().includes(t("project_folders.other_account", { name: "Google Drive" })));
  assert.ok([...document.querySelectorAll("button")].some((button) => button.textContent === t("project_folders.open_service", { name: "Google Drive" })));
  await act(async () => root.render(<MemoryRouter><NotConnectedFolder workspaceId="workspace-1" folder={{ ...sales, state: "online", notConnected: undefined }} /></MemoryRouter>));
  assert.equal(text(), "", "Nothing once it opens");

  // Before this computer's drives are known, no folder is called only on this computer: the Tresorit one stays a connection.
  const roots = await client.storageRoots();
  let release: () => void = () => {};
  const slow = { ...client, storageRoots: () => new Promise<typeof roots>((resolve) => { release = () => resolve(roots); }) };
  cache.clear();
  await act(async () => root.render(<QueryClientProvider client={cache}><MemoryRouter>
    <ProjectShareButton client={slow} workspaceId="workspace-1" projectName="Akte" />
  </MemoryRouter></QueryClientProvider>));
  await settle();
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')?.click());
  await settle();
  assert.ok(byLabel(t("project_folders.include_named", { name: "1001-00002" })), "A shared folder is a connection while drives load");
  assert.ok(!text().includes(t("project_folders.only_here_notice", { name: "1001-00002" })));
  assert.ok(!text().includes(t("project_folders.only_here_notice", { name: "Unterlagen" })), "Not claimed before the drives are known");
  await act(async () => release());
  await settle();
  assert.ok(text().includes(t("project_folders.only_here_notice", { name: "Unterlagen" })), "Claimed once they are");
  console.log("Project share folders flow passed");
} finally {
  await act(async () => root.unmount());
  cache.clear(); await window.happyDOM.close();
}
