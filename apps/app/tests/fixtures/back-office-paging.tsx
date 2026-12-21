// Back Office reads records by query: pages on scroll, debounced search, board columns and counts,
// the calendar's range, picker search and chosen values, save-patch-invalidate, a refused cursor
// and the CSV export over several pages. The answers come from the server's own query engine.
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { BackOfficeStore } from "../../../server/src/back-office/store";
import { openSqlite } from "../../../server/src/runtime-db";
import { answerRecordQuery } from "./back-office-query";
import type { BackOfficeRecordQueryInput } from "@legalwork/types/back-office-query";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
// The table loads the next page when its end comes into view: here, when the test says so.
const observers = new Set<{ callback: (entries: { isIntersecting: boolean }[]) => void }>();
class Observer {
  constructor(readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
  observe() { observers.add(this); }
  unobserve() {}
  disconnect() { observers.delete(this); }
  takeRecords() { return []; }
}
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
  Element: window.Element, Node: window.Node, Event: window.Event,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, IntersectionObserver: Observer,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider, InfiniteQueryObserver } = await import("@tanstack/react-query");
const { createLegalworkServerClient, LegalworkServerError } = await import("../../src/app/lib/legalwork-server");
const { BackOfficePage } = await import("../../src/react-app/domains/back-office/back-office-page");
const { applySavedRecord } = await import("../../src/react-app/domains/back-office/api");
const { nextRecordPage, recordPagesOptions } = await import("../../src/react-app/domains/back-office/record-pages");
const { BackOfficeViewSchema } = await import("@legalwork/types/back-office");
const { setLocale } = await import("../../src/i18n");
setLocale("en");

const store = new BackOfficeStore(await openSqlite(":memory:"));
const actor = { userId: "owner", model: true, edit: true, finance: true };
const clients = Array.from({ length: 250 }, (_, index) =>
  store.saveRecord("local", actor, { objectId: "clients", revision: 0, values: { name: `Client ${String(index).padStart(3, "0")}` } }));
const today = new Date(), month = (offset: number, day: number) =>
  `${new Date(today.getFullYear(), today.getMonth() + offset, day).getFullYear()}-${String(new Date(today.getFullYear(), today.getMonth() + offset, day).getMonth() + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
const pickerMatter = store.saveRecord("local", actor, { objectId: "matters", revision: 0, values: { name: "Picker matter", clients: [clients[249].id] } });

const board = BackOfficeViewSchema.parse({ id: crypto.randomUUID(), objectId: "matters", name: "Board", type: "kanban", groupField: "status", columns: ["name"] });
const calendar = BackOfficeViewSchema.parse({ id: crypto.randomUUID(), objectId: "matters", name: "Calendar", type: "calendar", dateField: "openedOn", columns: ["name"] });
const directory = () => ({ scope: "local", directoryId: "local:paging", model: store.model("local"), views: [board, calendar],
  permissions: { ...actor, replicaId: "first" }, sync: { enabled: false, cursor: 0, pending: 0, error: null } });
const queries: BackOfficeRecordQueryInput[] = [];
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  backOffice: async (path: string, options?: { body?: unknown }) => {
    if (path.startsWith("?")) {
      assert.ok(path.includes("schema=1"), "Back Office reads only the directory's metadata: " + path);
      return directory();
    }
    if (path === "/projects" || path.startsWith("/linked-projects/")) return { projects: [] };
    if (path.startsWith("/native-linked/")) return { links: [] };
    if (path === "/query") queries.push(structuredClone(Object(options?.body)));
    try {
      const answer = answerRecordQuery(store, "local", actor, path, options?.body);
      if (answer) return answer;
    } catch (error) {
      const code = error instanceof Error ? Reflect.get(error, "code") : undefined, status = error instanceof Error ? Reflect.get(error, "status") : undefined;
      if (typeof code === "string" && typeof status === "number") throw new LegalworkServerError(status, code, error instanceof Error ? error.message : "");
      throw error;
    }
    if (path === "/records" && options?.body) return { record: store.saveRecord("local", actor, options.body) };
    throw new Error(`Unexpected request ${path}`);
  },
};
let csv = "";
Object.defineProperty(URL, "createObjectURL", { configurable: true, value: (blob: Blob) => { void blob.text().then(text => { csv = text; }); return "blob:csv"; } });
Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: () => {} });

const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const host = document.createElement("div"); document.body.append(host);
const root = createRoot(host);
const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function render(path: string) {
  await act(async () => { root.render(<QueryClientProvider client={cache}><MemoryRouter key={path} initialEntries={[path]}><BackOfficePage client={client} /></MemoryRouter></QueryClientProvider>); });
  await wait(30);
}
function button(text: string) { const element = [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => item.getAttribute("aria-label") === text || item.textContent?.trim() === text); assert.ok(element, `Missing button ${text}: ${document.body.textContent?.slice(-1000)}`); return element; }
function input(label: string) { const element = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`); assert.ok(element, `Missing ${label}`); return element; }
async function type(label: string, value: string) {
  await act(async () => { const element = input(label); element.focus(); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set?.call(element, value); element.dispatchEvent(new window.Event("input", { bubbles: true })); });
}
const count = () => document.querySelector(".bo-view-count")?.textContent?.replace(/\D/g, "");
const scrollToEnd = async () => { await act(async () => { for (const observer of [...observers]) observer.callback([{ isIntersecting: true }]); }); await wait(30); };
// The server's page size where the app leaves it out.
const of = (objectId: string) => queries.filter(query => query.objectId === objectId).map(query => ({ ...query, limit: query.limit ?? 50 }));

try {
  // Table: the first page, the total, and the next pages as the end comes into view.
  await render("/back-office/clients");
  assert.equal(count(), "250", "the count is the total, not the loaded rows");
  assert.deepEqual(of("clients").map(query => [query.limit, query.cursor ?? null]), [[50, null]]);
  await scrollToEnd();
  await scrollToEnd();
  assert.deepEqual(of("clients").map(query => query.limit), [50, 50, 50]);
  assert.ok(of("clients").slice(1).every(query => typeof query.cursor === "string"), "each next page follows the previous one's cursor");
  for (let page = 0; page < 3; page++) await scrollToEnd();
  assert.equal(of("clients").length, 5, "no page is read past the last one");
  assert.equal(observers.size, 0);

  // Search: typing waits for a pause, then the search goes into the query (no searching in the app).
  queries.length = 0;
  await type("Search records", "Client 1");
  await wait(100);
  await type("Search records", "Client 12");
  assert.equal(of("clients").length, 0, "nothing is asked while typing");
  await wait(300);
  assert.deepEqual(of("clients").map(query => query.query), ["Client 12"]);
  assert.equal(count(), "10");

  // CSV: every record of the type, page after page.
  queries.length = 0;
  await act(async () => button("More actions").click());
  const exportItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.trim() === "Export CSV");
  assert.ok(exportItem);
  await act(async () => exportItem.click());
  await wait(50);
  assert.deepEqual(of("clients").map(query => [query.limit, query.query ?? "", Boolean(query.cursor)]), [[200, "", false], [200, "", true]]);
  assert.equal(csv.split("\r\n").length, 251, "a header and all 250 clients");
  assert.ok(csv.includes('"Client 249"'));

  // Picker: the first page and search as you type; a chosen value beyond the first page is read by id.
  queries.length = 0;
  await render("/back-office/matters");
  const clientsCell = document.querySelector('[aria-label="Select Picker matter"]')?.closest('[role="row"]')?.querySelector<HTMLElement>('[data-col="2"]');
  assert.ok(clientsCell);
  await act(async () => clientsCell.click());
  await wait(30);
  const options = () => [...document.querySelectorAll<HTMLButtonElement>('button[role="option"]')].map(option => option.textContent ?? "");
  assert.ok(options().some(option => option.includes("Client 249")), "the chosen client shows although it is not on the first page");
  assert.ok(of("clients").some(query => query.ids?.length === 1 && query.ids[0] === clients[249].id), "the chosen value is read by id");
  assert.ok(of("clients").some(query => query.limit === 50 && !query.query && !query.ids), "the first page of choices");
  await type("Search Clients", "Client 07");
  await wait(300);
  assert.ok(of("clients").some(query => query.query === "Client 07"));
  assert.ok(options().length === 10 && options().every(option => option.includes("Client 07")), options().join(" | "));
  await act(async () => input("Search Clients").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));

  // Board: one count query by status, one paged query per column.
  for (const [name, status, openedOn] of [["Intake 1", "Intake", month(0, 10)], ["Intake 2", "Intake", month(0, 11)], ["Active 1", "Active", month(-24, 10)]] as const)
    store.saveRecord("local", actor, { objectId: "matters", revision: 0, values: { name, status, openedOn } });
  await act(async () => cache.invalidateQueries({ queryKey: ["back-office"] }));
  queries.length = 0;
  await render(`/back-office/matters?viewId=${board.id}`);
  const countQuery = of("matters").find(query => query.groupField === "status");
  assert.ok(countQuery, "the column counts come from one grouped query");
  const column = (label: string) => document.querySelector<HTMLElement>(`section.bo-kanban-column[aria-label="${label}"]`);
  assert.equal(column("Intake")?.querySelector("header .bo-muted")?.textContent, "2");
  assert.equal(column("Active")?.querySelector("header .bo-muted")?.textContent, "1");
  assert.equal(column("No Value")?.querySelector("header .bo-muted")?.textContent, "1");
  assert.ok(column("Intake")?.textContent?.includes("Intake 2"));
  assert.ok(!column("Intake")?.textContent?.includes("Active 1"));
  const columns = of("matters").filter(query => query.and?.some(condition => condition.fieldId === "status"));
  assert.ok(columns.some(query => query.and?.some(condition => condition.operator === "is" && condition.values[0] === "Intake")));
  assert.ok(columns.some(query => query.and?.some(condition => condition.operator === "empty")), "the column without a value is its own query");
  assert.ok(columns.every(query => query.limit === 20));

  // Calendar: only the visible range is asked for.
  queries.length = 0;
  await render(`/back-office/matters?viewId=${calendar.id}`);
  const range = of("matters").find(query => query.and?.some(condition => condition.fieldId === "openedOn"));
  assert.ok(range, "the calendar asks for its range");
  const from = range.and?.find(condition => condition.operator === "gte")?.values[0], to = range.and?.find(condition => condition.operator === "lte")?.values[0];
  assert.ok(typeof from === "string" && typeof to === "string" && from <= month(0, 1) && to >= month(0, 28), `${from} – ${to}`);
  assert.ok(host.textContent?.includes("Intake 1"));
  assert.ok(!host.textContent?.includes("Active 1"), "a matter outside the range is not read");
  await act(async () => root.render(null));

  // A save patches the loaded pages, then reads them again.
  const source = { client, directory: directory() };
  const pages = new InfiniteQueryObserver(cache, recordPagesOptions(source, { objectId: "clients" }));
  const stop = pages.subscribe(() => {});
  await wait(30);
  const first = pages.getCurrentResult().data?.pages[0].records[0];
  assert.ok(first);
  const saved = store.saveRecord("local", actor, { id: first.id, objectId: "clients", revision: first.revision, values: { name: "Client 000 renamed" } });
  queries.length = 0;
  const { read } = await applySavedRecord(cache, client.baseUrl, source.directory, saved);
  assert.equal(pages.getCurrentResult().data?.pages[0].records[0].values.name, "Client 000 renamed", "patched before the read");
  await act(async () => { await read; });
  assert.equal(of("clients").length, 1, "then the pages are read again");

  // After a model change the next page's cursor is refused: the query starts again from its first page.
  const model = store.model("local");
  store.saveModel("local", actor, { ...model, objects: model.objects.map(object => object.id === "clients" ? { ...object, description: "Changed" } : object) }, model.revision);
  queries.length = 0;
  await act(async () => nextRecordPage(cache, pages.getCurrentResult().data ? recordPagesOptions(source, { objectId: "clients" }).queryKey : [], {
    hasNextPage: pages.getCurrentResult().hasNextPage, isFetchingNextPage: false, fetchNextPage: () => pages.fetchNextPage(),
  }));
  await wait(30);
  assert.deepEqual(of("clients").map(query => Boolean(query.cursor)), [true, false], "the refused cursor, then the first page again");
  assert.equal(pages.getCurrentResult().data?.pages.length, 1);
  assert.equal(pages.getCurrentResult().error, null);
  stop();
  console.log("Back Office paging passed");
} finally { await act(async () => root.unmount()); cache.clear(); store.close(); await window.happyDOM.close(); }
