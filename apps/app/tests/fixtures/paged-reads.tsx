// With a few hundred records, Back Office, a project's record picker and the time sheet read records
// only by query (a page at a time) and by id, never a whole directory or a whole type.
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { BackOfficeStore } from "../../../server/src/back-office/store";
import { answerRecordQuery } from "./back-office-query";
import { openSqlite } from "../../../server/src/runtime-db";
import type { BackOfficeRecord } from "@legalwork/types/back-office";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
  Element: window.Element, Node: window.Node, Event: window.Event, PointerEvent: window.PointerEvent, MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
await import("lexical");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { BackOfficePage } = await import("../../src/react-app/domains/back-office/back-office-page");
const { BackOfficeTheme } = await import("../../src/react-app/domains/back-office/twenty-controls");
const { ProjectProperties } = await import("../../src/react-app/domains/workspace/project-properties");
const { TimeRecordSheet } = await import("../../src/react-app/domains/back-office/time-record-sheet");
const { TimesheetStateSchema } = await import("@legalwork/types/timesheet");
const { setLocale } = await import("../../src/i18n");
setLocale("en");

const store = new BackOfficeStore(await openSqlite(":memory:"));
const actor = { userId: "owner", model: true, edit: true, finance: true };
const day = "2026-11-17";
const clients: BackOfficeRecord[] = [], matters: BackOfficeRecord[] = [];
for (let index = 0; index < 300; index++) {
  const client = store.saveRecord("local", actor, { objectId: "clients", revision: 0, values: { name: `Client ${index}` } });
  clients.push(client);
  matters.push(store.saveRecord("local", actor, { objectId: "matters", revision: 0, values: { name: `Matter ${index}`, clients: [client.id] } }));
}
// Time entries over many days: one on the day the sheet shows.
for (let index = 0; index < 120; index++) {
  const date = index === 0 ? day : `2025-${String(1 + index % 12).padStart(2, "0")}-${String(1 + index % 28).padStart(2, "0")}`;
  store.saveRecord("local", actor, { objectId: "timeEntries", revision: 0, values: { name: `Work ${index}`, matter: matters[index].id, serviceDate: date, recordedMinutes: 30, billableMinutes: 30 } });
}

const reads: { path: string; size: number }[] = [];
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  backOffice: async (path: string, options?: { body?: unknown }) => {
    const answer = path.startsWith("?")
      ? { scope: "local", directoryId: "local:fixture", model: store.model("local"), views: [], permissions: { ...actor, replicaId: "first" }, sync: { enabled: false, cursor: 0, pending: 0, error: null } }
      : path === "/time-members" ? { members: [{ userId: "owner", name: "Owner", email: null }] }
      : path.startsWith("/linked-projects/") ? { projects: [] }
      : path.startsWith("/native-linked/") ? { links: [] }
      : answerRecordQuery(store, "local", actor, path, options?.body);
    if (!answer) throw new Error(`Unexpected request ${path}`);
    const records = Reflect.get(answer, "records"), rows = Reflect.get(answer, "rows");
    reads.push({ path, size: Array.isArray(records) ? records.length : Array.isArray(rows) ? rows.length : 0 });
    return answer;
  },
};
const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const host = document.createElement("div"); document.body.append(host);
const root = createRoot(host);
let renders = 0;
async function render(path: string, page: React.ReactNode) {
  await act(async () => { root.render(<QueryClientProvider client={cache}><MemoryRouter key={++renders} initialEntries={[path]}><BackOfficeTheme>{page}</BackOfficeTheme></MemoryRouter></QueryClientProvider>); });
  for (let wait = 0; wait < 4; wait++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
}
const text = () => document.body.textContent ?? "";
/** Every read since `from`: the directory without records, a query page or records by id, none of them more than a page. */
function onlyPagedReads(from: number, screen: string) {
  const seen = reads.slice(from);
  assert.ok(seen.some(read => read.path === "/query"), `${screen} reads by query: ${JSON.stringify(seen)}`);
  for (const read of seen) {
    assert.ok(read.path.startsWith("?") || read.path === "/query" || read.path.startsWith("/record-page?ids=") || read.path === "/time-members"
      || read.path.startsWith("/linked-projects/") || read.path.startsWith("/native-linked/"), `${screen}: ${read.path}`);
    assert.ok(read.size <= 200, `${screen} read ${read.size} records at once from ${read.path}`);
  }
}

try {
  // Back Office: the matters table.
  let from = reads.length;
  await render("/back-office/matters", <BackOfficePage client={client} />);
  assert.ok(text().includes("Matter 0"), text().slice(-600));
  onlyPagedReads(from, "Back Office");

  // A project's record picker: the chosen matter by id, the first page of the others, search as you type: several words, all sharing "Matter", found beyond the first pages.
  from = reads.length;
  const field = { id: "matter", label: "Matters", type: "backoffice" as const, objectId: "matters", multiple: true, value: { directoryId: "local:fixture", recordIds: [matters[0].id] } };
  await render("/workspace/ws/project", <ProjectProperties client={client} fields={[field]} onSave={async () => {}} />);
  const edit = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.getAttribute("aria-label") === "Edit Matters: Matter 0");
  assert.ok(edit, text().slice(-600));
  await act(async () => edit.click());
  for (let wait = 0; wait < 3; wait++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const search = [...document.querySelectorAll<HTMLInputElement>("input")].find(item => item.getAttribute("aria-label")?.startsWith("Search"));
  assert.ok(search, text().slice(-600));
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set; assert.ok(setter);
    search.focus(); setter.call(search, "Matter 287"); search.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  for (const ms of [300, 20, 20]) await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
  assert.ok([...document.querySelectorAll('[role="option"]')].some(option => option.textContent?.includes("Matter 287")), text().slice(-600));
  onlyPagedReads(from, "The record picker");

  // The time sheet: the day's time entries by query, never all of them.
  from = reads.length;
  const state = TimesheetStateSchema.parse({ userId: "owner", scope: "local", service: "records", canManage: true, canReview: true, entries: [],
    matters: matters.slice(0, 3).map(matter => ({ id: matter.id, name: String(matter.values.name), reference: "", clientIds: [] })),
    clients: [], projects: [], people: [], products: [], policies: [], invoices: [] });
  const directory = { scope: "local", directoryId: "local:fixture", model: store.model("local"), views: [], permissions: { ...actor, replicaId: "first" }, sync: { enabled: false, cursor: 0, pending: 0, error: null } };
  await render("/time", <TimeRecordSheet onSaveView={async view => view} client={client} directory={directory} state={state}
    capture={{ proposals: [], drafts: {}, date: day, dates: [day], selectDate: () => {}, privateAvailable: false, act: async () => true, openSource: () => {} }}
    workspace={entries => entries} />);
  assert.ok(text().includes("Time entries· 1") && text().includes("Matter 0"), text().slice(-600));
  onlyPagedReads(from, "The time sheet");
  console.log("Paged reads passed");
} finally { await act(async () => root.unmount()); cache.clear(); store.close(); await window.happyDOM.close(); }
