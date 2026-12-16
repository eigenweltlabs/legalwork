/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { FolderLink } from "@legalwork/types/file-storage";
import { BackOfficeStore } from "../../server/src/back-office/store";
import { openSqlite } from "../../server/src/runtime-db";
import { answerRecordQuery } from "./fixtures/back-office-query";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Element: window.Element, Node: window.Node, Event: window.Event,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../src/app/lib/legalwork-server");
const { FolderLinkDialog } = await import("../src/react-app/domains/files/folder-link-dialog");

const store = new BackOfficeStore(await openSqlite(":memory:"));
const actor = { userId: "owner", model: true, edit: true, finance: true };
const abc = store.saveRecord("local", actor, { objectId: "clients", revision: 0, values: { name: "ABC GmbH" } });
const lease = store.saveRecord("local", actor, { objectId: "matters", revision: 0, values: { name: "Lease renewal", clients: [abc.id] } });
const saved: (FolderLink | null)[] = [];
let modern = false;
const requests: import("@legalwork/types/file-storage").FolderFieldRequest[] = [];
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  backOffice: async (path: string, options?: { body?: unknown }) => {
    if (path.startsWith("?")) return { scope: "local", directoryId: "local:fixture", model: modern ? store.model("local") : {...store.model("local"),templateVersion:13}, views: [], permissions: { ...actor, replicaId: "first" }, sync: { enabled: false, cursor: 0, pending: 0, error: null } };
    const answer = answerRecordQuery(store, "local", actor, path, options?.body);
    if (answer) return answer;
    throw new Error(`Unexpected Back Office request ${path}`);
  },
  folderFields: async (_id:string, request:import("@legalwork/types/file-storage").FolderFieldRequest) => {requests.push(request);return {entries:[]};},
  setStorageFolderLink: async (_workspaceId: string, _storageId: string, _path: string, link: FolderLink | null) => { saved.push(link); return { ok: true }; },
};
const root = { id: "firm", name: "LegalStorage", kind: "firm", writable: true };

async function open(kind: FolderLink["objectId"], current?: FolderLink) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const view = createRoot(container);
  await act(async () => view.render(<QueryClientProvider client={new QueryClient()}>
    <FolderLinkDialog client={client} workspaceId="workspace" root={root} path="Akten" name="Akten" kind={kind} current={current} onClose={() => {}} onSaved={() => {}} />
  </QueryClientProvider>));
  // The directory, then its records by query.
  for (let step = 0; step < 3; step++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label);
  return { options, button, text: document.body.textContent ?? "", close: () => act(async () => view.unmount()) };
}

test("Link to client lists only clients, Link to matter only matters, and a matter replaces the folder's client", async () => {
  const clients = await open("clients", { directoryId: "local:fixture", objectId: "clients", recordId: abc.id });
  expect(clients.options.map((item) => item.textContent)).toEqual(["ABC GmbH"]);
  expect(clients.button("Remove link")).toBeDefined();
  await clients.close();

  const matters = await open("matters", { directoryId: "local:fixture", objectId: "clients", recordId: abc.id });
  expect(matters.options.map((item) => item.textContent?.startsWith("Lease renewal"))).toEqual([true]);
  // The folder's client link is not this dialog's to remove, but choosing a matter replaces it.
  expect(matters.button("Remove link")).toBeUndefined();
  expect(matters.text).toContain("this replaces its link to “ABC GmbH”");
  await act(async () => matters.options[0].click());
  await act(async () => matters.button("Link")?.click());
  expect(saved).toEqual([{ directoryId: "local:fixture", objectId: "matters", recordId: lease.id }]);
  await matters.close();
});

test("a private link on the new model keeps the existing client and writes only the selected matter field",async()=>{
  modern = true;
  const dialog = await open("matters",{directoryId:"local:fixture",objectId:"clients",recordId:abc.id});
  expect(dialog.text).not.toContain("this replaces");
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="Link visibility"]')!;
  await act(async()=>{select.value="private";select.dispatchEvent(new window.Event("change",{bubbles:true}));});
  await act(async()=>dialog.options[0].click());
  await act(async()=>dialog.button("Link")?.click());
  expect(requests).toEqual([{action:"attach",expectedUserId:"owner",directoryId:"local:fixture",recordId:lease.id,fieldId:"folders",visibility:"private",selection:{storageId:"firm",path:"Akten"}}]);
  await dialog.close();
});
