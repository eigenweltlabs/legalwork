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
const { setLocale, t } = await import("../../src/i18n");

const written: string[] = [];
const created: string[] = [];
const opened: string[] = [];
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  listWorkspaces: async () => ({ items: [{ id: "ws", name: "Project", path: "/projects/ws", workspaceType: "local" as const }] }),
  storageRoots: async () => ({ roots: [{ id: "firm", name: "LegalStorage", kind: "firm" as const, writable: true }] }),
  storageChildren: async (_workspaceId: string, _id: string, path: string) => {
    opened.push(path);
    const entries = ["Acme/Existing", ...created].filter(child => child.split("/").slice(0, -1).join("/") === path);
    return { entries: entries.map(child => ({ path: child, name: child.split("/").at(-1)!, id: child,
      kind: "folder" as const, size: null, modifiedAt: null })), folder: { permission: "manager" as const } };
  },
  createStorageFolder: async (_workspaceId: string, _id: string, path: string) => { created.push(path); return { ok: true as const }; },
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
  // Files uses the same browser as project and record filing, starting in the open folder.
  const button = (label: string) => {
    const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(el => el.getAttribute("aria-label") === label || el.textContent?.trim() === label);
    assert.ok(found, label + " missing from " + document.body.textContent);
    return found;
  };
  await act(async () => button(t("files.new_folder")).click());
  await settle();
  const typeFolder = async (value: string) => {
    const field = document.querySelector<HTMLInputElement>('[role="dialog"] input');
    assert.ok(field);
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 245)); });
    await settle();
  };
  await typeFolder("existing");
  assert.ok(document.body.textContent?.includes(t("filing.folder_exists")), document.body.textContent ?? "");
  assert.equal(button(t("folders.choose_folder")).disabled, false);
  assert.deepEqual(created, []);
  await typeFolder("Trial  folder");
  assert.ok(document.body.textContent?.includes(t("filing.invalid_spaces")));
  assert.ok(button(t("filing.create")).disabled);
  await typeFolder("Trial folder");
  assert.ok(document.body.textContent?.includes("LegalStorage / Acme / Trial folder"));
  await act(async () => button(t("filing.create")).click());
  await settle();
  assert.deepEqual(created, ["Acme/Trial folder"]);
  assert.ok(opened.includes("Acme/Trial folder"));
  assert.equal(document.querySelector('[role="dialog"]'), null);
  console.log("Files page upload flow passed");
} finally {
  await act(async () => root.unmount());
  cache.clear(); await window.happyDOM.close();
}
