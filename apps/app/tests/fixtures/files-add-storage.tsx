import assert from "node:assert/strict";
import { Window } from "happy-dom";
import type { StorageInput, StorageRoot } from "@legalwork/types/file-storage";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
  Element: window.Element, Node: window.Node, Event: window.Event,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, matchMedia: window.matchMedia.bind(window),
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const { act, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { createMemoryRouter, RouterProvider } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { FilesPage } = await import("../../src/react-app/domains/files/files-page");
const { setLocale } = await import("../../src/i18n");

const client = createLegalworkServerClient({ baseUrl: "http://localhost", hostToken: "synthetic" });
client.listWorkspaces = async () => ({ items: [] });
const roots: StorageRoot[] = [
  { id: "firm", name: "LegalStorage", kind: "firm", writable: true },
  { id: "cloud", name: "Cloud account", kind: "oauth", writable: true },
  { id: "saved", name: "Archive", kind: "drive", localPath: "Z:\\", service: "Network drive", writable: true },
  { id: "project", name: "Project folder", kind: "linked", writable: false },
  { id: "missing", name: "No path", kind: "disk", writable: false },
];
const sync: StorageRoot = { id: "disk:sync", name: "OneDrive", kind: "disk", localPath: "/sync", service: "OneDrive", writable: true };
let detected = [sync];
client.storageRoots = async () => ({ roots: [...roots, ...detected] });
const drive: StorageRoot = { id: "disk:s", name: "S:", kind: "disk", localPath: "S:\\", service: "Network drive", writable: true };
const saved: StorageInput[] = [];
client.saveStorageConnection = async (workspaceId, input) => {
  assert.equal(workspaceId, "ws");
  saved.push(input);
  if (saved.length === 1) throw new Error("Drive unavailable");
  const { secrets: _secrets, ...connection } = input;
  detected = detected.filter(root => root.id !== drive.id);
  roots.push({ ...drive, kind: "drive", id: "saved-s" });
  return { connection: { ...connection, id: "saved-s", updatedAt: 0, configuredSecrets: [] } };
};

const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
const router = createMemoryRouter([{ path: "/files", element: <FilesPage client={client} workspaceId="ws" /> }, { path: "/apps", element: null }], { initialEntries: ["/files"] });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
const dialog = () => document.querySelector('[role="dialog"]');
async function click(label: string) {
  const button = [...(dialog() ?? host).querySelectorAll("button")].find(item => item.textContent?.startsWith(label));
  assert.ok(button, label);
  await act(async () => button.click());
  await settle();
}

try {
  setLocale("en");
  await act(async () => root.render(<StrictMode><QueryClientProvider client={cache}><RouterProvider router={router} /></QueryClientProvider></StrictMode>));
  await settle();
  assert.match(host.textContent, /Archive/);
  assert.doesNotMatch(host.textContent, /OneDrive/);
  await click("Add");
  assert.match(dialog()!.textContent, /Add file storage in Integrations/);
  assert.match(dialog()!.textContent, /connect it before you go/);
  assert.ok(dialog()?.querySelector('button[aria-label="Connect OneDrive"]'));
  await click("Cancel");
  assert.equal(saved.length, 0);
  // Refresh the list when drives change while Files stays open.
  detected = [drive, sync];
  await click("Add");
  assert.match(dialog()!.textContent, /connect any of them/);
  assert.ok(dialog()?.querySelector('button[aria-label="Connect S:"]'));
  assert.doesNotMatch(dialog()!.textContent, /Archive|LegalStorage|Cloud account|Project folder|No path/);
  await click("S:");
  assert.equal(dialog()?.querySelector('[role="alert"]')?.textContent, "Drive unavailable");
  await click("S:");
  assert.doesNotMatch(dialog()!.textContent, /S:/);
  assert.match(dialog()!.textContent, /OneDrive/);
  assert.deepEqual(saved[1], { name: "S:", config: { kind: "drive", place: { kind: "local", path: "S:\\" } }, readOnly: false, enabled: true, secrets: {} });
  assert.match(host.textContent, /S:/);
  await click("Continue to Integrations");
  const location = () => router.state.location.pathname + router.state.location.search;
  assert.equal(location(), "/apps?view=integrations&section=storage");
  assert.equal(saved.length, 2);

  await act(async () => { await router.navigate(-1); });
  await settle();
  // The cached suggestion disappeared. No empty dialog should appear, even briefly.
  detected = [];
  let showedDialog = false;
  const observer = new MutationObserver(() => { if (dialog()) showedDialog = true; });
  observer.observe(document.body, { childList: true, subtree: true });
  await click("Add");
  observer.disconnect();
  assert.equal(showedDialog, false);
  assert.equal(location(), "/apps?view=integrations&section=storage");
  assert.equal(saved.length, 2);
  await act(async () => { await router.navigate(-1); });
  await settle();
  assert.equal(location(), "/files", "Back returns directly to Files");
  console.log("Files add storage flow passed");
} finally {
  await act(async () => root.unmount());
  router.dispose();
  cache.clear();
  await window.happyDOM.close();
}
