import { afterEach, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { folderFields, type BackOfficeModel } from "@legalwork/types/back-office";
import { FolderDirectory } from "../../server/src/back-office/folder-directory";
import { BackOfficeStore } from "../../server/src/back-office/store";
import { openSqlite } from "../../server/src/runtime-db";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Element: window.Element, Node: window.Node, Event: window.Event,
  PointerEvent: window.PointerEvent, MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });

const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../src/app/lib/legalwork-server");
const { ModelEditor } = await import("../src/react-app/domains/back-office/model-editor");
const { BackOfficeSurface } = await import("../src/react-app/domains/back-office/twenty-controls");
const { setLocale } = await import("../src/i18n");
const actor = { userId: "owner", model: true, edit: true, finance: true };
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://fixture.invalid" }),
  listWorkspaces: async () => ({ items: [{ id: "desktop", workspaceType: "local" }] }),
  storageRoots: async () => ({ roots: [
    { id: "firm", name: "LegalStorage", kind: "firm", writable: true },
    { id: "drive", name: "Test drive", kind: "drive", writable: true },
  ] }),
  backOffice: async () => ({ objectId: "matters", revision: 1, rule: { newRecords: "everyone" }, canChange: false, explicit: false }),
};
const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const host = document.createElement("div");
document.body.appendChild(host);
let root: ReturnType<typeof createRoot>;
let store: BackOfficeStore;

async function open(editable = true, templateVersion = 14) {
  setLocale("en");
  store = new BackOfficeStore(await openSqlite(":memory:"));
  root = createRoot(host);
  function Model() {
    const [model, setModel] = useState<BackOfficeModel>(() => ({ ...store.model("local"), templateVersion }));
    return (
      <ModelEditor client={client} model={model} team={false} orderedListFields editable={editable}
        onSave={async next => setModel(store.saveModel("local", actor, next, next.revision))}
        onPreview={async next => store.previewModel("local", actor, next, next.revision)}
        onRecords={() => {}} onRuleChanged={async () => {}} />
    );
  }
  await act(async () => root.render(<QueryClientProvider client={cache}><BackOfficeSurface><Model /></BackOfficeSurface></QueryClientProvider>));
}
afterEach(async () => {
  await act(async () => root.unmount());
  cache.clear();
  store.close();
  window.happyDOM.abort();
});
function find(selector: string, text: string) {
  const item = [...document.querySelectorAll<HTMLElement>(selector)].find(item => item.textContent?.trim().startsWith(text));
  assert.ok(item, `Missing ${text} in ${document.body.textContent?.slice(-1200)}`);
  return item;
}
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
async function click(item: HTMLElement) {
  await act(async () => {
    item.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    item.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button: 0 }));
    item.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
    item.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true, button: 0 }));
    item.click();
  });
  await settle();
}
async function select(label: string, value: string) {
  const trigger = document.querySelector<HTMLElement>(`[role="combobox"][aria-label="${label}"]`);
  assert.ok(trigger);
  await click(trigger);
  await click(find('[role="option"]', value));
}
const row = (name: string) => find(".bo-field-list button", name);
const input = (label: string) => {
  const element = find("#bo-field-form label", label).querySelector("input");
  assert.ok(element);
  return element;
};
async function type(element: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    assert.ok(setter);
    setter.call(element, value);
    element.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
async function toggle(label: string) {
  const checkbox = find("label.bo-checkbox-label", label).querySelector<HTMLElement>('[role="checkbox"]');
  assert.ok(checkbox);
  const control = checkbox.parentElement?.querySelector("input");
  assert.ok(control);
  const before = checkbox.getAttribute("aria-checked");
  await click(control);
  assert.notEqual(checkbox.getAttribute("aria-checked"), before);
}
async function save() {
  const form = document.querySelector("#bo-field-form") ?? document.querySelector(".bo-model-content > form");
  assert.ok(form);
  await act(async () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
  await settle();
}

test("editing a matter folder and its settings keeps the same private link through model review", async () => {
  await open();
  const matter = store.saveRecord("local", actor, { objectId: "matters", revision: 0, values: { name: "Lease" } });
  const dir = new FolderDirectory(store, "local", actor);
  const original = dir.field(matter);
  const link = dir.attach(matter, original, { kind: "legal-storage", folderId: crypto.randomUUID() }, "private");
  await click(row("Matters"));
  await click(row("Folders"));
  expect(document.querySelector("#bo-field-form")?.textContent).not.toContain("Link visibility");
  expect(document.querySelector("#bo-field-form")?.textContent).not.toContain("Required field");
  expect(document.querySelector("#bo-field-form")?.textContent).not.toContain("Folder hierarchy");
  await type(input("Name"), "Case files");
  await type(input("Existing root path"), "../invalid");
  await save();
  expect(host.textContent).toContain("Enter a relative path");
  await select("Default storage", "Test drive");
  expect(input("Existing root path").value).toBe("");
  await type(input("Existing root path"), "Cases/Active");
  await toggle("Allow multiple folders");
  await save();
  await click(find("button", "Apply change"));
  const edited = { ...original, label: "Case files", storageId: "drive", root: "Cases/Active", multiple: false };
  expect(new FolderDirectory(store, "local", actor).field(matter)).toEqual(edited);
  await click(find("button", "Settings"));
  await select("Folder hierarchy", "Matter / Client");
  await toggle("Create missing folders automatically");
  await toggle("Require a client when filing a matter");
  await save();
  await click(find("button", "Apply change"));
  const updated = new FolderDirectory(store, "local", actor);
  expect(updated.field(matter)).toEqual({ ...edited, layout: "matter-client", automatic: false, requireClient: false });
  expect(updated.list(matter.id, original.id).map(item => item.link)).toEqual([link]);
});

test("New field creates a searchable folder field and Settings controls each field independently", async () => {
  await open();
  await click(row("Matters"));
  const matters = () => store.model("local").objects.find(object => object.id === "matters")!;
  const before = matters();
  await click(find("button", "New field"));
  await click(find(".bo-type-grid button", "Folder"));
  await type(input("Name"), "Evidence");
  expect(document.querySelector("#bo-field-form")?.textContent).not.toContain("Link visibility");
  await type(input("Folder name pattern"), "{name} exhibits");
  await save();
  const [main, extra] = folderFields(matters());
  expect(main).toEqual(folderFields(before)[0]);
  expect(extra).toMatchObject({ label: "Evidence", type: "folder", automatic: false, pattern: "{name} exhibits" });
  expect(extra).not.toHaveProperty("visibility");
  expect(matters().fields).toEqual(before.fields);
  await type(document.querySelector<HTMLInputElement>('input[aria-label="Search a field"]')!, "evid");
  expect(document.querySelectorAll(".bo-field-list button")).toHaveLength(1);
  expect(row("Evidence").textContent).toContain("Folder");
  await click(find("button", "Settings"));
  await toggle("Create missing folders automatically for “Evidence”");
  await save();
  expect(folderFields(matters())).toEqual([main, { ...extra, automatic: true }]);
});

test("earlier models keep regular field editing without offering folder fields", async () => {
  await open(true, 13);
  await click(row("Matters"));
  expect(host.textContent).not.toContain("Folders");
  await click(find("button", "New field"));
  expect(document.querySelector(".bo-type-grid")?.textContent).toContain("File");
  expect(document.querySelector(".bo-type-grid")?.textContent).not.toContain("Folder");
});

test("the project requirement lives in Settings and stays separate from the matter rules", async () => {
  await open();
  await click(row("Projects"));
  await click(find("button", "Settings"));
  expect(host.textContent).not.toContain("Folder hierarchy");
  expect(host.textContent).not.toContain("Require a client when filing a matter");
  await toggle("Require a matter for legal projects");
  await save();
  const { objects } = store.model("local");
  expect(folderFields(objects.find(item => item.id === "projects")!)[0].requireMatter).toBe(false);
  expect(folderFields(objects.find(item => item.id === "matters")!)[0].requireClient).toBe(true);
});

test("viewers can inspect folder defaults without changing them", async () => {
  await open(false);
  await click(row("Projects"));
  await click(row("Folders"));
  expect(input("Folder name pattern").disabled).toBe(true);
  expect(document.querySelector<HTMLButtonElement>('.bo-field-step button[type=submit]')?.disabled).toBe(true);
});
