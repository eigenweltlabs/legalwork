import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { BackOfficeStore } from "../../../server/src/back-office/store";
import { openSqlite } from "../../../server/src/runtime-db";
import { answerRecordQuery } from "./back-office-query";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
  Element: window.Element, Node: window.Node, Event: window.Event, CustomEvent: window.CustomEvent,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Route, Routes, useLocation } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { BackOfficePage } = await import("../../src/react-app/domains/back-office/back-office-page");
const { setLocale } = await import("../../src/i18n");
const { takePendingTasksPaneRequest } = await import("../../src/react-app/domains/tasks/tasks-pane-request");
setLocale("en");

const store = new BackOfficeStore(await openSqlite(":memory:"));
const actor = { userId: "owner", model: true, edit: true, finance: true };
const matter = store.saveRecord("local", actor, { objectId: "matters", revision: 0, values: { name: "Acme ./. Beta" } });
const company = store.saveRecord("local", actor, { objectId: "companies", revision: 0, values: { name: "Beta GmbH" } });
const task = store.saveRecord("local", actor, { objectId: "tasks", revision: 0, values: {
  name: "Klage prüfen", description: "", status: "Open", priority: "High", dueDate: null, assignee: null, project: null, tags: [],
  origin: "Desktop", matters: [matter.id], companies: [company.id],
} });
// A view saved on the former virtual Tasks table, in this browser.
const viewId = crypto.randomUUID();
const viewsKey = JSON.stringify(["native-views", "http://localhost", "local:fixture", "owner", "task"]);
localStorage.setItem(viewsKey, JSON.stringify([{ id: viewId, objectId: "task", name: "Open and urgent", type: "table", columns: ["name", "status", "due", "linked"],
  widths: {}, filters: { status: ["Open"], priority: "Urgent", linked: "x" }, sortField: "due", sortDirection: "asc", groupField: null, dateField: "due", archived: false }]));
const saved: unknown[] = [];
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  backOffice: async (path: string, options?: { body?: unknown; method?: string }) => {
    if (path.startsWith("?")) return { scope: "local", directoryId: "local:fixture", model: store.model("local"), views: [], permissions: { ...actor, replicaId: "first" }, sync: { enabled: false, cursor: 0, pending: 0, error: null } };
    if (path === "/projects" || path.startsWith("/linked-projects/")) return { projects: [] };
    if (path === "/views" && options?.body) { saved.push(options.body); return { view: options.body }; }
    const answer = answerRecordQuery(store, "local", actor, path, options?.body);
    if (answer) return answer;
    throw new Error(`Unexpected request ${path}`);
  },
};
let location = "";
function Location() { location = useLocation().pathname + useLocation().search; return null; }
const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const host = document.createElement("div"); document.body.append(host);
const root = createRoot(host);
const wait = (ms = 20) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
function button(text: string) { const element = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.getAttribute("aria-label") === text || button.textContent?.trim() === text); assert.ok(element, `Missing button ${text}: ${document.body.textContent?.slice(-1300)}`); return element; }

// An old link to a row of the virtual Tasks table opens the task's record in the Tasks table.
await act(async () => { root.render(<QueryClientProvider client={cache}><MemoryRouter initialEntries={[`/back-office/@tasks?record=${encodeURIComponent(`task["","${task.id}"]`)}`]}>
  <Routes><Route path="/back-office/*" element={<BackOfficePage client={client} />} /><Route path="/tasks" element={null} /></Routes><Location /></MemoryRouter></QueryClientProvider>); });
await wait(50);
assert.equal(location, "/back-office/tasks?record=" + task.id);
const headers = [...document.querySelectorAll(".bo-grid-header, [role=columnheader]")].map(cell => cell.textContent?.trim());
for (const label of ["Matters", "Clients", "People", "Organisations"]) assert.ok(headers.some(header => header?.includes(label)), `Missing column ${label}: ${headers.join(", ")}`);
const panel = document.querySelector("aside.bo-detail");
assert.ok(panel?.textContent?.includes("Acme ./. Beta") && panel.textContent.includes("Beta GmbH"), "The record panel shows the task's links");
assert.equal([...document.querySelectorAll("button")].some(item => item.textContent?.trim() === "Share"), false, "A task's sharing is not set by hand");
// A task made on this computer lists no empty intake or workflow fields; the origin it holds is shown.
const properties = [...(panel?.querySelectorAll(".bo-property label") ?? [])].map(label => label.textContent?.trim());
for (const label of ["Intake endpoint", "Assignment note", "Workflow version", "Notes", "Last run on a computer"]) assert.equal(properties.includes(label), false, `Empty ${label} is listed`);
assert.ok(properties.includes("Origin"), `Origin is missing: ${properties.join(", ")}`);
// The view saved on the virtual table is now a view of Tasks.
assert.equal(saved.length, 1);
assert.partialDeepStrictEqual(saved[0], { id: viewId, objectId: "tasks", name: "Open and urgent", columns: ["name", "status", "dueDate"],
  filters: { status: ["Open"], priority: "Urgent" }, sortField: "dueDate", groupField: null, dateField: "dueDate", expected: null });
assert.equal(Object.hasOwn(Reflect.get(Object(saved[0]), "filters"), "linked"), false);
assert.equal(localStorage.getItem(viewsKey), null);
// Open task: the task in the Tasks screen.
await act(async () => button("Open task").click());
await wait();
assert.equal(location, "/tasks");
assert.equal(takePendingTasksPaneRequest()?.taskId, task.id);
await act(async () => root.unmount()); cache.clear(); store.close(); await window.happyDOM.close();
console.log("Tasks table passed");
