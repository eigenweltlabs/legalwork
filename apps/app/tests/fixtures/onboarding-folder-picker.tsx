/** @jsxImportSource react */
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import type { CreateProjectInput } from "../../src/react-app/domains/workspace/create-project-modal";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Element: window.Element, Node: window.Node, Event: window.Event, MouseEvent: window.MouseEvent,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { defaultProjectTemplates } = await import("@legalwork/types/workspace");
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { ProjectStep } = await import("../../src/react-app/domains/onboarding/welcome-page");
const { useProjectDefaultsStore } = await import("../../src/react-app/domains/workspace/project-defaults-store");
const { t, setLocale } = await import("../../src/i18n");

const catalog = { revision: 1, templates: defaultProjectTemplates(), defaultTemplateId: "legal_matter" };
const base = createLegalworkServerClient({ baseUrl: "http://localhost" });
const client = {
  ...base,
  getProjectTemplates: async () => catalog,
  projectFolderSources: async () => ({ sources: [] }),
  listWorkspaces: async () => ({ items: [{ id: "earlier", name: "Earlier", path: "/Users/test/Earlier", workspaceType: "local" as const }] }),
  storageRoots: async () => ({ roots: [{ id: "firm", name: "Legal storage", kind: "firm" as const, writable: true },
    { id: "disk:nextcloud", name: "Nextcloud", kind: "disk" as const, service: "Nextcloud", writable: true, localPath: "/Users/test/Nextcloud" }] }),
  storageChildren: async (_workspaceId: string, id: string, path: string) => ({ entries: id === "disk:nextcloud" && !path ? [{ path: "Akten", name: "Akten", kind: "folder" as const, size: null, modifiedAt: null }] : [], folder: {} }),
};
useProjectDefaultsStore.setState({ ...catalog, migrated: true, hasLegacyDefaults: false, serverKey: client.baseUrl });

const button = (text: string) => {
  const element = [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === text);
  if (!element) throw new Error(`Missing button ${text}: ${document.body.textContent?.slice(-600)}`);
  return element;
};
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

// Onboarding's first project chooses its folder in the app's folder picker. Run on its own: the dialogs need this page from the start.
{
  setLocale("en");
  const created: CreateProjectInput[] = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={cache}><MemoryRouter>
    <ProjectStep client={client} progress={{ step: 7, total: 7 }} onCreateProject={async (input) => { created.push(input); }} />
  </MemoryRouter></QueryClientProvider>));
  await settle();
  await act(async () => {
    const name = document.querySelector<HTMLInputElement>('input[name="projectName"]');
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(name, "Contract review");
    name?.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => button(t("welcome.project_add_folder")).click());
  await settle();
  // Legal storage and the drives here, as in Create project.
  assert.ok(document.body.textContent?.includes(t("files.legalwork_storage")), "Legal storage is offered");
  await act(async () => button(`Nextcloud${t("files.sync_folder_hint", { service: "Nextcloud" })}`).click());
  await settle();
  await act(async () => button("Akten").click());
  await settle();
  await act(async () => button(t("folders.use_named", { name: "Akten" })).click());
  assert.ok(document.body.textContent?.includes(t("project_folders.add_drive_title", { name: "Nextcloud" })), "The drive is offered for every project");
  await act(async () => button(t("project_folders.add_drive_no")).click());
  assert.ok(host.textContent?.includes("Akten"), "The folder is chosen");
  await act(async () => button(t("welcome.project_create")).click());
  assert.equal(created.at(-1)?.templateId, null);
  assert.ok(!host.textContent?.includes(t("projects.templates.template")));
  assert.deepEqual(created.at(-1)?.folders, [{ kind: "local", path: "/Users/test/Nextcloud/Akten" }]);
  await act(async () => root.unmount());
  cache.clear(); await window.happyDOM.close();
  console.log("Onboarding folder flow passed");
}
