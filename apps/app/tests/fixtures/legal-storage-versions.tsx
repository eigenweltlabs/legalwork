import assert from "node:assert/strict";
import { Window } from "happy-dom";
import type { DmsRevision } from "@legalwork/types/legal-storage";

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
const { FileVersionsDialog } = await import("../../src/react-app/domains/files/file-versions-dialog");
const { setLocale } = await import("../../src/i18n");

const revision = (number: number, restoredFrom: number | null = null): DmsRevision => ({
  number, sha256: String(number), size: 2048, contentType: "application/pdf", createdAt: "2026-12-03T10:00:00Z", createdByUserId: "u1", restoredFrom,
});
const revisions = [revision(1), revision(3, 1), revision(2)];
const restored: number[] = [];
let refreshed = 0;
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  listTaskMembers: async () => ({ members: [{ userId: "u1", name: "Anna Weber", email: null, role: "member" }] }),
  legalStorageVersions: async (_workspaceId: string, path: string) => { assert.equal(path, "Acme/Brief.pdf"); return { fileId: "f1", revisions }; },
  restoreLegalStorageVersion: async (_workspaceId: string, _path: string, number: number) => {
    restored.push(number);
    revisions.push(revision(4, number));
    return { revision: revision(4, number) };
  },
};
const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const host = document.createElement("div"); document.body.append(host);
const root = createRoot(host);
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const buttons = (text: string, scope: ParentNode = document) => [...scope.querySelectorAll<HTMLButtonElement>("button")].filter((button) => button.textContent?.trim() === text);
const order = () => [...document.querySelectorAll("li")].map((row) => row.querySelector("p")?.textContent);

try {
  setLocale("en");
  const render = (editable: boolean) => act(async () => {
    root.render(<QueryClientProvider client={cache}>
      <FileVersionsDialog client={client} workspaceId="ws" path="Acme/Brief.pdf" name="Brief.pdf" editable={editable} onClose={() => {}} onRestored={() => { refreshed++; }} />
    </QueryClientProvider>);
  });
  await render(true);
  await settle();
  assert.deepEqual(order(), ["Version 3Current", "Version 2", "Version 1"], "Newest first, the newest marked current");
  assert.ok(document.body.textContent?.includes("Restored from version 1"));
  assert.ok(document.body.textContent?.includes("Anna Weber · 2 KB"));
  assert.equal(buttons("Open").length, 3);
  assert.equal(buttons("Restore").length, 2, "The current version has no Restore");

  await act(async () => buttons("Restore").at(-1)?.click());
  await settle();
  const confirm = document.querySelector('[role="alertdialog"]');
  assert.ok(confirm?.textContent?.includes("Restore version 1?"), "Restoring asks first");
  assert.deepEqual(restored, []);
  await act(async () => buttons("Restore", confirm).at(0)?.click());
  await settle();
  assert.deepEqual(restored, [1]);
  assert.equal(refreshed, 1);
  assert.equal(order()[0], "Version 4Current", "The restored copy is the new current version");
  await render(false);
  await settle();
  assert.equal(buttons("Restore").length, 0, "Viewers only open versions");
  assert.equal(buttons("Open").length, 4);
  console.log("Legal storage versions flow passed");
} finally {
  await act(async () => root.unmount());
  cache.clear(); await window.happyDOM.close();
}
