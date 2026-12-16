import assert from "node:assert/strict";
import { Window } from "happy-dom";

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
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { CopyToLegalStorageDialog } = await import("../../src/react-app/domains/workspace/project-folder-connections");
const { t, setLocale } = await import("../../src/i18n");

type Folder = { path: string; name: string; kind: "folder"; size: null; modifiedAt: null; id: string };
/** Legal storage's folders, by the path of the folder they are in. */
const folders = new Map<string, Folder[]>([["", [{ path: "Team", name: "Team", kind: "folder", size: null, modifiedAt: null, id: "team" }]]]);
const copies: { parentId: string | null; name: string }[] = [];
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  storageChildren: async (_workspaceId: string, _id: string, path: string) => ({ entries: folders.get(path) ?? [], folder: { permission: "manager" as const } }),
  createStorageFolder: async (_workspaceId: string, _id: string, path: string) => {
    const parent = path.split("/").slice(0, -1).join("/");
    folders.set(parent, [...folders.get(parent) ?? [], { path, name: path.split("/").at(-1) ?? path, kind: "folder", size: null, modifiedAt: null, id: `made:${path}` }]);
    return { ok: true as const };
  },
  copyProjectFolderToLegalStorage: async (_workspaceId: string, _folderId: string, input: { parentId: string | null; name: string }) => {
    copies.push(input);
    return { folders: [] };
  },
};
const folder = { id: "exports", name: "exports", kind: "local" as const, main: true, path: "/Users/test/exports", state: "ready" as const };
const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const host = document.createElement("div"); document.body.append(host);
const root = createRoot(host);
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
function button(text: string) {
  const element = [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.trim() === text);
  assert.ok(element, `Missing button ${text}: ${document.body.textContent?.slice(-600)}`); return element;
}
async function type(label: string, value: string) {
  await act(async () => {
    const element = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`); assert.ok(element, `Missing input ${label}`);
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set; assert.ok(setter); setter.call(element, value);
    element.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
try {
  setLocale("en");
  await act(async () => {
    root.render(<QueryClientProvider client={cache}><CopyToLegalStorageDialog client={client} workspaceId="project" folder={folder} onClose={() => {}} /></QueryClientProvider>);
  });
  await settle();
  // Inside a folder the user may add to, New folder makes one there and opens it.
  await act(async () => button("Team").click());
  await settle();
  await act(async () => button(t("files.new_folder")).click());
  assert.equal(button(t("project_folders.copy_start")).disabled, true, "No copy while a new folder is being named");
  await type(t("folders.new_folder_name"), "Mandate 2026");
  await act(async () => button(t("files.create")).click());
  await settle();
  assert.ok(document.body.textContent?.includes(`${t("files.legalwork_storage")} › Team › Mandate 2026`), "The new folder is open");
  await act(async () => button(t("project_folders.copy_start")).click());
  assert.deepEqual(copies, [{ parentId: "made:Team/Mandate 2026", name: "exports" }]);
  console.log("Copy folder new folder passed");
} finally {
  await act(async () => root.unmount());
  cache.clear(); await window.happyDOM.close();
}
