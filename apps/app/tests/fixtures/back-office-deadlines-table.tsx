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
setLocale("en");

const store = new BackOfficeStore(await openSqlite(":memory:"));
const actor = { userId: "owner", model: true, edit: true, finance: true };
const matter = store.saveRecord("local", actor, { objectId: "matters", revision: 0, values: { name: "Acme ./. Beta" } });
const entry = store.saveRecord("local", actor, { objectId: "calendarEntries", revision: 0, values: {
  name: "Klageerwiderung", kind: "deadline", status: "active", start: "2026-12-20", day: "2026-12-20", timeZone: "Europe/Berlin", matters: [matter.id],
} });
// A view saved on the former virtual Deadlines table, in this browser.
const viewId = crypto.randomUUID();
const viewsKey = JSON.stringify(["native-views", "http://localhost", "local:fixture", "owner", "deadline"]);
localStorage.setItem(viewsKey, JSON.stringify([{ id: viewId, objectId: "deadline", name: "Due soon", type: "table", columns: ["name", "status", "due", "zone", "linked"],
  widths: {}, filters: { status: ["Active"], linked: "x" }, sortField: "due", sortDirection: "asc", groupField: null, dateField: "due", archived: false }]));
const saved: unknown[] = [];
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  backOffice: async (path: string, options?: { body?: unknown; method?: string }) => {
    if (path.startsWith("?")) return { scope: "local", directoryId: "local:fixture", model: store.model("local"), views: [], permissions: { ...actor, replicaId: "first" }, sync: { enabled: false, cursor: 0, pending: 0, error: null } };
    if (path === "/projects" || path.startsWith("/linked-projects/")) return { projects: [] };
    if (path === "/views" && options?.body) { saved.push(options.body); return { view: options.body }; }
    if (path === `/calendar-entries/${entry.id}/project`) return { workspaceId: "akte" };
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
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("button")];
function button(text: string) { const element = buttons().find(button => button.getAttribute("aria-label") === text || button.textContent?.trim() === text); assert.ok(element, `Missing button ${text}: ${document.body.textContent?.slice(-1300)}`); return element; }

// An old link to a row of the virtual Deadlines table opens the entry's record in Deadlines.
await act(async () => { root.render(<QueryClientProvider client={cache}><MemoryRouter initialEntries={[`/back-office/@deadlines?record=${encodeURIComponent(`deadline["akte","${entry.id}"]`)}`]}>
  <Routes><Route path="/back-office/*" element={<BackOfficePage client={client} />} /><Route path="/workspace/*" element={null} /></Routes><Location /></MemoryRouter></QueryClientProvider>); });
await wait(50);
assert.equal(location, "/back-office/calendarEntries?record=" + entry.id);
assert.ok(document.querySelector(".bo-object-header h1")?.textContent?.includes("Deadlines"), "The table is called Deadlines");
const headers = [...document.querySelectorAll(".bo-grid-header, [role=columnheader]")].map(cell => cell.textContent?.trim());
for (const label of ["Title", "Kind", "Status", "Date", "Assignee", "Project", "Matters", "Clients", "People", "Organisations"])
  assert.ok(headers.some(header => header?.includes(label)), `Missing column ${label}: ${headers.join(", ")}`);
for (const label of ["iCal", "iCal UID", "Calculation"]) assert.equal(headers.some(header => header === label), false, `Column ${label} is shown by default`);
const panel = document.querySelector("aside.bo-detail");
assert.ok(panel?.textContent?.includes("Acme ./. Beta"), "The record panel shows the entry's links");
// Made in a project's Calendar, shared through it: no Add, no Share.
assert.equal(buttons().some(item => item.textContent?.trim() === "Share"), false, "A calendar entry's sharing is not set by hand");
assert.equal(buttons().some(item => item.textContent?.trim() === "Create"), false, "A calendar entry is not made in Back Office");
// The view saved on the virtual table is now a view of Deadlines.
assert.equal(saved.length, 1);
assert.partialDeepStrictEqual(saved[0], { id: viewId, objectId: "calendarEntries", name: "Due soon", columns: ["name", "status", "day", "timeZone"],
  filters: { status: ["active"] }, sortField: "day", dateField: "day", expected: null });
assert.equal(localStorage.getItem(viewsKey), null);
// Open in calendar: the project's Calendar.
await act(async () => button("Open in calendar").click());
await wait();
assert.equal(location, "/workspace/akte/calendar");
await act(async () => root.unmount()); cache.clear(); store.close(); await window.happyDOM.close();
console.log("Deadlines table passed");
