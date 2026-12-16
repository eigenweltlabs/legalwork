import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { BackOfficeStore } from "../../../server/src/back-office/store";
import { answerRecordQuery } from "./back-office-query";
import { openSqlite } from "../../../server/src/runtime-db";
import type { ProjectField } from "@legalwork/types/workspace";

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
const { MemoryRouter, useLocation } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../../src/app/lib/legalwork-server");
const { BackOfficePage } = await import("../../src/react-app/domains/back-office/back-office-page");
const { ProjectRecordValues } = await import("../../src/react-app/domains/workspace/project-record-values");
const { ProjectMatterClients } = await import("../../src/react-app/domains/workspace/project-matter-clients");
const { ProjectProperties } = await import("../../src/react-app/domains/workspace/project-properties");
const { setLocale } = await import("../../src/i18n");
setLocale("en");

const store = new BackOfficeStore(await openSqlite(":memory:"));
const actor = { userId: "owner", model: true, edit: true, finance: true };
const acme = store.saveRecord("local", actor, { objectId: "clients", revision: 0, values: { name: "Acme AG" } });
const matter = store.saveRecord("local", actor, { objectId: "matters", revision: 0, values: { name: "Acme ./. Beta", fileNumber: "12/2026", clients: [acme.id] } });
// Projects records come from their projects (project-records.ts on the server); here one is on this computer, one is not.
const here = store.saveRecord("local", actor, { id: crypto.randomUUID(), create: true, objectId: "projects", revision: 0, values: { name: "Kündigung", matters: [matter.id] } });
const elsewhere = store.saveRecord("local", actor, { id: crypto.randomUUID(), create: true, objectId: "projects", revision: 0, values: { name: "Vergleich", matters: [matter.id] } });
const workspaces = new Map([[here.id, "ws_here"]]);
let saves = 0;
const opened: string[] = [];
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  openRecordProject: async ({ projectId }: { projectId: string }) => { opened.push(projectId); workspaces.set(projectId, "ws_opened"); return { items: [], activeId: "ws_opened" }; },
  backOffice: async (path: string, options?: { body?: unknown }) => {
    if (path.startsWith("?")) return { scope: "local", directoryId: "local:fixture", model: store.model("local"), views: [], permissions: { ...actor, replicaId: "first" }, sync: { enabled: false, cursor: 0, pending: 0, error: null } };
    if (path.startsWith("/linked-projects/")) {
      const id = path.slice("/linked-projects/".length), record = store.raw("local", id);
      const projects = record?.objectId === "projects" ? [record] : store.records("local", actor, "projects").filter(project => Array.isArray(project.values.matters) && project.values.matters.includes(id));
      return { projects: projects.map(project => ({ id: project.id, name: String(project.values.name), workspaceId: workspaces.get(project.id) ?? null, canOpen: !workspaces.has(project.id) && project.id !== elsewhere.id })),
        ...(record?.objectId === "matters" ? { work: [
          { kind: "deadline", id: "d1", title: "Berufungsfrist", date: "2099-01-01", workspaceId: "ws_here", project: "Kündigung" },
          { kind: "task", id: "t1", title: "Klage prüfen", date: null, workspaceId: "ws_here", project: "Kündigung" },
        ] } : {}) };
    }
    if (path.startsWith("/native-linked/")) return { links: [] };
    const answer = answerRecordQuery(store, "local", actor, path, options?.body);
    if (answer) return answer;
    if (path === "/records" && options?.body) { saves++; return { record: store.saveRecord("local", actor, options.body) }; }
    throw new Error(`Unexpected request ${path}`);
  },
};
const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const host = document.createElement("div"); document.body.append(host);
const root = createRoot(host);
function Location() { const location = useLocation(); return <output aria-label="Location">{location.pathname + location.search}</output>; }
let renders = 0;
async function render(path: string, page = <BackOfficePage client={client} />) {
  await act(async () => { root.render(<QueryClientProvider client={cache}><MemoryRouter key={++renders} initialEntries={[path]}><Location />{page}</MemoryRouter></QueryClientProvider>); });
  for (let wait = 0; wait < 3; wait++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
}
const location = () => document.querySelector('output[aria-label="Location"]')?.textContent;
const text = () => document.body.textContent ?? "";
function buttons(label: string) { return [...document.querySelectorAll<HTMLButtonElement>("button")].filter(button => button.getAttribute("aria-label") === label || button.textContent?.trim() === label); }
function button(label: string) { const [element] = buttons(label); assert.ok(element, `Missing button ${label}: ${text().slice(-1200)}`); return element; }
async function click(label: string) { await act(async () => button(label).click()); await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); }

try {
  // A matter lists its projects: the one here opens it, the other says where it is.
  await render(`/back-office/matters?record=${matter.id}`);
  const panel = () => document.querySelector("aside.bo-detail")?.textContent ?? "";
  const properties = [...document.querySelectorAll("aside.bo-detail .bo-property")];
  const field = (name: string) => properties.find(row => row.querySelector("label")?.textContent === name);
  assert.ok(field("Projects")?.textContent?.includes("Kündigung"), panel());
  assert.ok(field("Tasks and deadlines")?.textContent?.includes("Berufungsfrist"), panel());
  assert.ok(panel().includes("Kündigung") && panel().includes("Vergleich"), panel());
  assert.ok(panel().includes("Not on this computer"));
  // Under Tasks and deadlines: the work of its project here, each naming it; the one not here in one line.
  assert.ok(panel().includes("Berufungsfrist") && panel().includes("Kündigung · 2099-01-01"), panel());
  assert.ok(panel().includes("Not on this computer: Vergleich"), panel());
  await click("Klage prüfen");
  assert.equal(location(), "/workspace/ws_here/tasks");
  await render(`/back-office/matters?record=${matter.id}`);
  await click("Berufungsfrist");
  assert.equal(location(), "/workspace/ws_here/calendar");
  await render(`/back-office/matters?record=${matter.id}`);
  await click("Kündigung");
  assert.equal(location(), "/workspace/ws_here/project");
  await render(`/back-office/matters?record=${matter.id}`);
  await click("Vergleich");
  assert.equal(location(), `/back-office/projects?record=${elsewhere.id}`, "A project not on this computer opens its record, never a dead link");

  // The Projects table: no Create, no add row, no archive; its record says where the project is.
  await render(`/back-office/projects?record=${elsewhere.id}`);
  assert.equal(buttons("Create").length, 0);
  assert.equal(buttons("Add New").length, 0);
  assert.equal(buttons("Record options").length, 0, "A project's record is archived with its project only");
  assert.ok(panel().includes("This project is not on this computer."));
  await render(`/back-office/projects?record=${here.id}`);
  await click("Open project");
  assert.equal(location(), "/workspace/ws_here/project");

  // A project not here that I may edit: Open project sets it up here and shows it.
  const automatic = store.saveRecord("local", actor, { id: crypto.randomUUID(), create: true, objectId: "projects", revision: 0, values: { name: "Automatisch", matters: [matter.id] }, sharing: { entries: [], follows: true } });
  await act(async () => cache.invalidateQueries({ queryKey: ["back-office"] }));
  await render(`/back-office/projects?record=${automatic.id}`);
  await click("Open project");
  assert.deepEqual(opened, [automatic.id]);
  assert.equal(location(), "/workspace/ws_opened/project");

  // Another matter for a project that follows its matters asks first; Cancel keeps it as it was.
  const other = store.saveRecord("local", actor, { objectId: "matters", revision: 0, values: { name: "Zweite Akte" } });
  await act(async () => cache.invalidateQueries({ queryKey: ["back-office"] }));
  await render(`/back-office/projects?record=${automatic.id}`);
  const matterField = (projectId: string) => ({ id: "matter", label: "Matters", type: "backoffice" as const, objectId: "matters", multiple: true, value: { directoryId: "local:fixture", recordIds: [matter.id] } });
  const added: unknown[] = [];
  const addMatter = async (projectId: string) => {
    await render("/workspace/ws_opened/project", <ProjectProperties client={client} projectId={projectId} fields={[matterField(projectId)]} onSave={async (_id, value) => { added.push(value); }} />);
    await click("Edit Matters: Acme ./. Beta");
    const search = [...document.querySelectorAll<HTMLInputElement>("input")].find(item => item.getAttribute("aria-label")?.startsWith("Search"));
    assert.ok(search, text().slice(-800));
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set; assert.ok(setter);
      search.focus(); setter.call(search, "Zweite"); search.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    for (let wait = 0; wait < 3; wait++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  };
  // Project Home: a project that follows its matters asks once; Cancel saves nothing, Add matter saves it.
  await addMatter(automatic.id);
  assert.ok(text().includes("Add another matter?"), text().slice(-800));
  await click("Cancel");
  assert.deepEqual(added, []);
  await addMatter(automatic.id);
  await click("Add matter");
  assert.deepEqual(added, [{ directoryId: "local:fixture", recordIds: [matter.id, other.id] }]);
  // One that does not follow: no question.
  await addMatter(here.id);
  assert.ok(!text().includes("Add another matter?"));
  assert.equal(added.length, 2);
  // Removing a matter: no question.
  await render("/workspace/ws_opened/project", <ProjectProperties client={client} projectId={automatic.id} fields={[{ ...matterField(automatic.id), value: { directoryId: "local:fixture", recordIds: [matter.id, other.id] } }]} onSave={async (_id, value) => { added.push(value); }} />);
  await click("Remove Zweite Akte from Matters");
  assert.ok(!text().includes("Add another matter?"));
  assert.deepEqual(added.at(-1), { directoryId: "local:fixture", recordIds: [matter.id] });

  // A field the firm adds to the projects type shows on Project Home and is saved in the record.
  const model = store.model("local");
  store.saveModel("local", actor, { ...model, objects: model.objects.map(object => object.id === "projects"
    ? { ...object, fields: [...object.fields, { id: "caseNumber", label: "Court case number", type: "text", protected: false, required: false, visibility: "normal", options: [], multiple: false }] } : object) }, model.revision);
  await act(async () => cache.invalidateQueries({ queryKey: ["back-office"] }));
  const details: ProjectField[] = [{ id: "matter", label: "Matters", type: "backoffice", objectId: "matters", multiple: true, value: { directoryId: "local:fixture", recordIds: [matter.id] } }];
  await render("/workspace/ws_here/project", <><ProjectRecordValues client={client} projectId={here.id} fields={details} /><ProjectMatterClients client={client} projectId={here.id} fields={details} /></>);
  assert.ok(text().includes("Court case number"), text());
  assert.ok(!text().includes("Project type"), "Shipped fields the project's details do not use stay out of sight");
  // The matter's own fields, read-only, with a way to the matter.
  assert.ok(text().includes("File number: 12/2026") && text().includes("Acme AG"));
  await click("Edit Court case number");
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>('input[aria-label="Court case number"], textarea[aria-label="Court case number"]');
  assert.ok(input, text().slice(-800));
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set; assert.ok(setter);
    setter.call(input, "3 O 12/26"); input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await click("Save");
  assert.equal(store.raw("local", here.id)?.values.caseNumber, "3 O 12/26");
  await click("Acme ./. Beta");
  assert.equal(location(), `/back-office/matters?record=${matter.id}`);
  console.log("Back Office projects flow passed");
} finally { await act(async () => root.unmount()); cache.clear(); store.close(); await window.happyDOM.close(); }
