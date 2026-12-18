import { answerRecordQuery } from "./back-office-query";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { Window } from "happy-dom";
import type { ProjectField } from "@legalwork/types/workspace";
import { BackOfficeStore } from "../../../server/src/back-office/store";
import { openSqlite } from "../../../server/src/runtime-db";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
  Element: window.Element, Node: window.Node, Event: window.Event, PointerEvent: window.PointerEvent,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient, LegalworkServerError } = await import("../../src/app/lib/legalwork-server");
const { ProjectProperties } = await import("../../src/react-app/domains/workspace/project-properties");
const { t, setLocale } = await import("../../src/i18n");
setLocale("en");

const store = new BackOfficeStore(await openSqlite(":memory:"));
const actor = { userId: "owner", model: true, edit: true, finance: true };
const alice = store.saveRecord("local", actor, { objectId: "people", revision: 0, values: { name: "Alice" } });
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  backOffice: async (path: string, options?: { body?: unknown }) => {
    if (path.startsWith("?")) return { scope: "local", directoryId: "local:field-fixture", model: store.model("local"),
      views: [], permissions: actor, sync: { enabled: false, cursor: 0, pending: 0, error: null } };
    const answer = answerRecordQuery(store, "local", actor, path, options?.body);
    if (answer) return answer;
    if (path === "/projects") return { projects: [] };
    if (path === "/records" && options?.body) return { record: store.saveRecord("local", actor, options.body) };
    throw new Error(`Unexpected request ${path}`);
  },
};
const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const host = document.createElement("div"); document.body.append(host);
const root = createRoot(host);
let renderKey = 0;

async function render(content: ReactNode, preserveState = false) {
  if (!preserveState) renderKey++;
  await act(async () => root.render(<QueryClientProvider client={cache}><MemoryRouter key={renderKey}>{content}</MemoryRouter></QueryClientProvider>));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
}
function input(label: string) {
  const element = [...document.querySelectorAll<HTMLInputElement>("input")].find(item => item.getAttribute("aria-label") === label);
  assert.ok(element, `Missing input ${label}: ${document.body.textContent?.slice(-1400)}`); return element;
}
function button(label: string) {
  const element = [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => item.getAttribute("aria-label") === label || item.textContent?.trim() === label);
  assert.ok(element, `Missing button ${label}: ${document.body.textContent?.slice(-1400)}`); return element;
}
async function click(label: string) { await act(async () => button(label).click()); }
async function type(label: string, value: string) {
  await act(async () => {
    const element = input(label); element.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set; assert.ok(setter);
    setter.call(element, value); element.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
async function key(label: string, key: string) {
  await act(async () => input(label).dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
}

try {
  const empty: ProjectField = { id: "22222222-2222-4222-8222-222222222222", label: "Research note", labelSource: "custom", type: "text", value: null };
  const reference: ProjectField = { id: "11111111-1111-4111-8111-111111111111", label: "Witnesses", labelSource: "custom",
    type: "backoffice", objectId: "people", multiple: true, value: null };
  const primary: ProjectField = { id: "matter", label: "Matters", labelSource: "suggested", type: "backoffice", objectId: "matters", multiple: true, quickAction: true, value: null };
  const values: { id: string; value: ProjectField["value"] }[] = [];
  await render(<ProjectProperties client={client} fields={[empty, reference, primary]} onSave={async (id, value) => { values.push({ id, value }); }} />);
  assert.ok(document.body.textContent?.includes(empty.label), "An intentionally empty custom field remains visible");
  assert.ok(document.body.textContent?.includes(reference.label), "An intentionally empty reference role remains visible");
  assert.equal(button("Edit Matters").textContent?.trim(), t("projects.empty_value"));
  assert.ok(![...document.querySelectorAll("button")].some(item => item.textContent?.trim() === "Add Matter"));
  await click(t("projects.edit_value", { name: empty.label }));
  await type(empty.label, "Filled from Home"); await key(empty.label, "Enter");
  assert.deepEqual(values, [{ id: empty.id, value: "Filled from Home" }]);

  const quickRole = { ...reference, quickAction: true };
  const oldValues: ProjectField["value"][] = [], freshValues: ProjectField["value"][] = [];
  await render(<ProjectProperties client={client} fields={[quickRole]} onSave={async (_id, value) => {
    oldValues.push(value); throw new LegalworkServerError(409, "project_changed", "Changed elsewhere");
  }} />);
  await click("Edit Witnesses");
  const peopleSearch = t("back_office.create.search", { name: reference.label });
  await type(peopleSearch, "Alice");
  await render(<ProjectProperties client={client} fields={[quickRole]} onSave={async (_id, value) => { freshValues.push(value); }} />, true);
  await key(peopleSearch, "Enter");
  assert.equal(oldValues.length, 0, "A multi-record click uses the latest save callback");
  assert.deepEqual(freshValues, [{ directoryId: "local:field-fixture", recordIds: [alice.id] }]);
  await key(peopleSearch, "Escape");
  const single = { ...quickRole, multiple: false };
  await render(<ProjectProperties client={client} fields={[single]} onSave={async (_id, value) => { freshValues.push(value); }} />);
  await click("Edit Witnesses");
  await type(peopleSearch, "Alice");
  const candidate = document.querySelector<HTMLButtonElement>('.bo-choices [role="option"]');
  assert.ok(candidate?.textContent?.includes("Alice"));
  await act(async () => candidate!.click());
  assert.equal(freshValues.length, 2, "A single selection saves directly from the dropdown");
  assert.deepEqual(freshValues[1], { directoryId: "local:field-fixture", recordIds: [alice.id] });
  assert.equal(document.querySelector(".bo-editor-popup"), null);
  // On Project Home a matter created from the field starts with the project's name; what was searched for comes first.
  await render(<ProjectProperties client={client} projectName="Existing project" fields={[primary]} onSave={async () => {}} />);
  await click("Edit Matters");
  const createMatter = () => { const option = document.querySelector<HTMLButtonElement>(".bo-create-option"); assert.ok(option, "Creating a matter is offered"); return option; };
  await act(async () => createMatter().click());
  assert.equal(input("Matter name").value, "Existing project");
  await click(t("back_office.create.back"));
  await type(t("back_office.create.search", { name: primary.label }), "Searched matter");
  await act(async () => createMatter().click());
  assert.equal(input("Matter name").value, "Searched matter");
  console.log("Project field flow passed");
} finally { await act(async () => root.unmount()); cache.clear(); store.close(); await window.happyDOM.close(); }
