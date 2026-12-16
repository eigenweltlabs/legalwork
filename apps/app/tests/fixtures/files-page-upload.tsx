import assert from "node:assert/strict";
import { Window } from "happy-dom";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
  Element: window.Element, Node: window.Node, Event: window.Event, File: window.File,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, matchMedia: window.matchMedia.bind(window),
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const { act, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { FilesPage } = await import("../../src/react-app/domains/files/files-page");
const { setLocale } = await import("../../src/i18n");

const written: string[] = [];
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  listWorkspaces: async () => ({ items: [{ id: "ws", name: "Project", path: "/projects/ws", workspaceType: "local" as const }] }),
  storageRoots: async () => ({ roots: [{ id: "firm", name: "LegalStorage", kind: "firm" as const, writable: true }] }),
  storageChildren: async () => ({ entries: [] }),
  writeStorageFile: async (_workspaceId: string, _id: string, path: string) => { written.push(path); return { path, version: "1" }; },
};
const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const host = document.createElement("div"); document.body.append(host);
const root = createRoot(host);
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

try {
  setLocale("en");
  // As the dev app runs it: StrictMode starts the page, stops it and starts it again.
  await act(async () => {
    root.render(<StrictMode><QueryClientProvider client={cache}><MemoryRouter initialEntries={["/files?root=firm&path=Acme"]}>
      <FilesPage client={client} workspaceId="ws" />
    </MemoryRouter></QueryClientProvider></StrictMode>);
  });
  await settle();
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  assert.ok(input, "The Upload button's file input is there");
  Object.defineProperty(input, "files", { value: [new File(["Entwurf"], "Vertrag.txt", { type: "text/plain" })], configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  assert.deepEqual(written, ["Acme/Vertrag.txt"], "A chosen file is uploaded into the open folder");
  console.log("Files page upload flow passed");
} finally {
  await act(async () => root.unmount());
  cache.clear(); await window.happyDOM.close();
}
