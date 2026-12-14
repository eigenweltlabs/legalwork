import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { BackOfficeStore } from "../../../server/src/back-office/store";
import { memoryBackOfficeAuditStorage } from "../../../server/src/back-office/audit-storage";
import { openSqlite } from "../../../server/src/runtime-db";
import { answerRecordQuery } from "./back-office-query";
import { defaultBackOfficeModel, externalSource, type BackOfficeActor, type BackOfficeExternal, type BackOfficeModel, type BackOfficeRecord } from "@legalwork/types/back-office";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
  Element: window.Element, Node: window.Node, Event: window.Event, PointerEvent: window.PointerEvent, MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const opened: string[] = [];
Object.defineProperty(window, "__LEGALWORK_ELECTRON__", { value: { shell: { openExternal: async (url: string) => { opened.push(url); } } }, configurable: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient, LegalworkServerError } = await import("../../src/app/lib/legalwork-server");
const { BackOfficePage } = await import("../../src/react-app/domains/back-office/back-office-page");
const { ExternalSettings } = await import("../../src/react-app/domains/back-office/external-settings");
const { externalLink } = await import("../../src/react-app/domains/back-office/external-details");
const { creatableRecordObject } = await import("../../src/react-app/domains/back-office/record-creation-values");
const { setLocale } = await import("../../src/i18n");
setLocale("en");

const admin: BackOfficeActor = { userId: "anna", model: true, edit: true, finance: true, admin: true };
const source: BackOfficeExternal = { key: "8a4f2c1e-3b5d-4e6f-9a7b-0c1d2e3f4a5b", system: "Kanzleisystem", kind: "http-json", runner: "computer", address: "http://192.168.1.20/v1" };
const plain = defaultBackOfficeModel();
const marked: BackOfficeModel = { ...plain, objects: plain.objects.map(object => object.id === "matters" ? { ...object, external: source } : object) };
const at = "2026-01-05T09:00:00.000Z";
const record = (id: string, name: string, sourceId: string | null): BackOfficeRecord => ({ id, objectId: "matters", values: { name, fileNumber: "12/26" }, sourceId, revision: 1, schemaRevision: 1,
  ownerId: "firm:external", createdAt: at, updatedAt: at, archivedAt: null, sharing: { entries: [{ kind: "firm", role: "edit" }], follows: false }, access: "org", members: [] });
const fromSystem = record(crypto.randomUUID(), "Muster ./. Beispiel", externalSource(source.key, "A-1"));
const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
store.receive("firm", { protocol: 1, model: marked, records: [fromSystem], views: [], cursor: 1, accepted: [], conflicts: [] }, admin);

type State = { objectId: string; revision: number; external: BackOfficeExternal | null; canChange: boolean; available: boolean; firmRunner: boolean; here: "not_needed" | "connected" | "not_connected";
  status: { lastUpdatedAt: string | null; count: number; heldRemovals: number | null; heldPass?: number | null; passActive: boolean; problem: { reason: string; at: string } | null } | null };
let state: State = { objectId: "matters", revision: 1, external: null, canChange: true, available: true, firmRunner: true, here: "not_needed", status: null };
let details: unknown = null, refuseNext = false, removalsChanged = false, runnerOff = false;
const sent: { path: string; method?: string; body?: unknown }[] = [];
const client = {
  ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
  backOffice: async (path: string, options?: { method?: string; body?: unknown }) => {
    if (path.includes("/external")) sent.push({ path, method: options?.method, body: options?.body });
    if (path === "/objects/matters/external" && options?.method === "PUT") {
      const body = Object(options.body);
      if (runnerOff) { runnerOff = false; throw new LegalworkServerError(409, "back_office_external_firm_runner_off", "Words of the server, in English"); }
      if (refuseNext) { refuseNext = false; throw new LegalworkServerError(422, "external_unreachable", "Words of the server, in English", { reason: "refused" }); }
      if (!body.accessKey && body.external && (!state.external || body.external.address !== state.external.address))
        throw new LegalworkServerError(400, "back_office_external_key", "Enter the access key.");
      state = { ...state, external: body.external && { ...body.external, key: source.key }, here: body.external ? "connected" : "not_needed",
        status: body.external ? { lastUpdatedAt: null, count: 0, heldRemovals: null, passActive: false, problem: null } : null };
    }
    if (path === "/objects/matters/external/key") state = { ...state, here: "connected" };
    if (path === "/objects/matters/external/removals") {
      if (removalsChanged) {
        removalsChanged = false;
        state = state.status ? { ...state, status: { ...state.status, heldRemovals: 5, heldPass: 8 } } : state;
        throw new LegalworkServerError(409, "conflict", "Words of the server, in English");
      }
      // The firm archives what this admin may read (4 of the 5); one more stays held for others.
      state = state.status ? { ...state, status: { ...state.status, heldRemovals: null, heldPass: null, problem: null } } : state;
      return { ...state, archived: 4 };
    }
    if (path.startsWith("/objects/matters/external")) return state;
    if (path === `/records/${fromSystem.id}/external`) return details;
    if (path.startsWith("?")) return { scope: "firm", directoryId: "firm:fixture", model: store.model("firm"), views: [], permissions: { ...admin, replicaId: "first" }, sync: { enabled: true, cursor: 0, pending: 0, error: null } };
    if (path === "/members") return { members: [] };
    if (path === "/projects" || path.startsWith("/linked-projects/")) return { projects: [] };
    if (path.startsWith("/native-linked/")) return { links: [] };
    if (path.startsWith("/records/") && path.endsWith("/sharing")) return { sharing: fromSystem.sharing, people: [], canChange: false };
    const answer = answerRecordQuery(store, "firm", admin, path, options?.body);
    if (answer) return answer;
    throw new Error(`Unexpected request ${path}`);
  },
};

const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const host = document.createElement("div"); document.body.append(host);
const root = createRoot(host);
const wait = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
let renders = 0;
async function render(page: React.ReactNode, path = "/back-office/matters") {
  cache.clear();
  await act(async () => { root.render(<QueryClientProvider client={cache}><MemoryRouter key={++renders} initialEntries={[path]}>{page}</MemoryRouter></QueryClientProvider>); });
  for (let step = 0; step < 4; step++) await wait();
}
const settings = (model: BackOfficeModel, team = true) => render(<ExternalSettings client={client} team={team} model={model}
  object={model.objects.find(object => object.id === "matters") ?? model.objects[0]} onChanged={async () => {}} />);
const text = () => document.body.textContent ?? "";
const dialog = () => document.querySelector('[role="dialog"]')?.textContent ?? "";
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("button")].map(item => item.getAttribute("aria-label") ?? item.textContent?.trim() ?? "");
function button(label: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => item.getAttribute("aria-label") === label || item.textContent?.trim() === label);
  assert.ok(found, `Missing button ${label}: ${text().slice(-1500)}`);
  return found;
}
async function click(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    element.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button: 0 }));
    element.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
    element.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true, button: 0 }));
    element.click();
  });
  await wait();
}
/** The input of the label that starts with `label`. */
async function type(label: string, value: string) {
  const element = [...document.querySelectorAll("label")].find(item => item.textContent?.startsWith(label))?.querySelector("input");
  assert.ok(element, `Missing field ${label}: ${dialog()}`);
  await act(async () => {
    element.focus();
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
    assert.ok(setter);
    setter.call(element, value);
    element.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
const alert = () => document.querySelector('[role="dialog"] [role="alert"]')?.textContent ?? "";

try {
  // Not connected, in this computer's own directory: connect checks every field, and the firm's server is not offered.
  await settings(plain, false);
  assert.ok(text().includes("Matters are kept in LegalWork."), text());
  await click(button("Connect a system"));
  assert.ok(dialog().includes("Needs your firm's record sync."), dialog());
  assert.ok(dialog().includes("It must not contain the access key, a user name or a password."), dialog());
  const firmRadio = [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find(item => item.closest("label")?.textContent?.includes("From your firm's server"));
  assert.ok(firmRadio && (firmRadio.getAttribute("aria-disabled") === "true" || firmRadio.hasAttribute("data-disabled")), "the firm's server needs a firm");
  await click(button("Connect"));
  assert.equal(alert(), "Enter the name of the system.");
  await type("Name of the system", "Kanzleisystem");
  await type("Address", "http://user:secret@192.168.1.20/v1");
  await click(button("Connect"));
  assert.equal(alert(), "Enter an address that starts with https:// or http://, without a user name, password, or anything after ? or #.");
  await type("Address", source.address);
  await click(button("Connect"));
  assert.equal(alert(), "Enter the access key.");
  await type("Access key", "made-up-key");
  // A failed test of the connection is said in the screen's own words (its language), not the server's.
  refuseNext = true;
  await click(button("Connect"));
  assert.equal(alert(), "The system refused the access key.");
  await click(button("Connect"));
  assert.deepEqual(sent.at(-1), { path: "/objects/matters/external", method: "PUT", body: { revision: 1,
    external: { system: "Kanzleisystem", kind: "http-json", runner: "computer", address: source.address }, accessKey: "made-up-key", alsoClients: false } });
  assert.ok(!dialog() && text().includes("Matters come from Kanzleisystem. Name and file number are kept up to date."), text());
  assert.ok(text().includes("Not updated yet.") && text().includes("This computer: Connected"), text());

  // Connected, each status.
  const status = (next: Partial<NonNullable<State["status"]>>, here: State["here"] = "connected") => {
    state = { ...state, external: source, here, status: { lastUpdatedAt: at, count: 1234, heldRemovals: null, passActive: false, problem: null, ...next } };
    return settings(marked);
  };
  await status({});
  assert.ok(/Last updated .+ · 1234 matters/.test(text()), text());
  // With clients from the system too, the matter's client comes from there.
  await settings({ ...marked, objects: marked.objects.map(object => object.id === "clients" ? { ...object, external: source } : object) });
  assert.ok(text().includes("Name, file number and client are kept up to date."), text());
  await status({ passActive: true });
  assert.ok(text().includes("Updating now…"), text());
  await status({ problem: { reason: "refused", at } });
  assert.ok(text().includes("The system refused the access key. (since "), text());
  await status({ problem: { reason: "unreachable", at } });
  assert.ok(text().includes("The system could not be reached. Check the address and that this computer is in your office network."), text());
  assert.ok(!buttons().some(label => label.startsWith("Remove")), "Remove only while removals are held");
  // Held removals: named, confirmed with what happens to them.
  await status({ heldRemovals: 3, heldPass: 7, problem: { reason: "removals_held", at } });
  assert.ok(text().includes("3 matters are no longer in Kanzleisystem. Nothing was removed."), text());
  assert.ok(!text().includes("A firm administrator who can open"), "an administrator has the button instead");
  await click(button("Remove 3 matters"));
  assert.ok(dialog().includes("3 matters are no longer in Kanzleisystem. They are archived in LegalWork, not deleted, and come back if Kanzleisystem lists them again."), dialog());
  // They changed meanwhile: said in the screen's words, and shown as they are now.
  removalsChanged = true;
  await click(button("Remove"));
  assert.deepEqual(sent.slice(-2), [{ path: "/objects/matters/external/removals", method: "POST", body: { heldPass: 7, heldRemovals: 3 } },
    { path: "/objects/matters/external", method: undefined, body: undefined }]);
  await wait();
  assert.equal(document.querySelector('[role="alert"]')?.textContent, "The records to remove changed. Look again.");
  await click(button("Remove 5 matters"));
  await click(button("Remove"));
  assert.deepEqual(sent.at(-1), { path: "/objects/matters/external/removals", method: "POST", body: { heldPass: 8, heldRemovals: 5 } });
  // The screen says what the answer archived, not what was asked.
  assert.ok(text().includes("4 matters were archived.") && !text().includes("5 matters were archived."), text());
  // From your firm's server: port 443 only and a key of at least 8 characters, checked before sending.
  await status({});
  await click(button("Change connection"));
  const firmChoice = [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find(item => item.closest("label")?.textContent?.includes("From your firm's server"));
  assert.ok(firmChoice);
  await click(firmChoice);
  assert.ok(dialog().includes("Starts with https:// and uses no port other than 443"), dialog());
  const before = sent.length;
  await type("Address", "https://records.example.test:8443/v1");
  await type("Access key", "made-up-key");
  await click(button("Save"));
  assert.equal(alert(), "Your firm's server calls only public https:// addresses on port 443. Check the address.");
  await type("Address", "https://records.example.test/v1");
  await type("Access key", "short7!");
  await click(button("Save"));
  assert.equal(alert(), "An access key has at least 8 characters.");
  assert.equal(sent.length, before);
  await click(button("Cancel"));
  // A problem the firm's server met is said for the firm's server.
  state = { ...state, external: { ...source, runner: "firm", address: "https://records.example.test/v1" }, here: "not_needed",
    status: { lastUpdatedAt: at, count: 1, heldRemovals: null, passActive: false, problem: { reason: "address", at } } };
  await settings(marked);
  assert.ok(text().includes("Your firm's server calls only public https:// addresses on port 443. Check the address. (since "), text());
  // The firm refuses runner firm (its host turned it off meanwhile): said in this screen's words.
  await click(button("Change connection"));
  await type("Access key", "made-up-access-key");
  runnerOff = true;
  await click(button("Save"));
  assert.equal(alert(), "Your firm's server does not call other systems. Choose the computers in your office.");
  await click(button("Cancel"));
  // Where the firm's server calls no other systems: the saved source says so in place of the address problem, and the change goes to the computers.
  state = { ...state, firmRunner: false };
  await settings(marked);
  assert.ok(text().includes("Your firm's server does not call other systems. Change this to the computers in your office.") && !text().includes("port 443"), text());
  await click(button("Change connection"));
  assert.ok(!dialog().includes("How does LegalWork reach it?") && !dialog().includes("From your firm's server") && !document.querySelector('[role="dialog"] [role="radio"]'), dialog());
  assert.ok(dialog().includes("Starts with https://, or with http:// for a system in your office network."), dialog());
  await type("Address", source.address);
  await type("Access key", "made-up-key");
  await click(button("Save"));
  assert.deepEqual(Object(sent.at(-1)?.body).external, { key: source.key, system: "Kanzleisystem", kind: "http-json", runner: "computer", address: source.address });
  // Without a firm the dialog stays as it is: both choices, the firm's server needing the firm's record sync.
  state = { ...state, external: null, status: null, here: "not_needed" };
  await settings(marked, false);
  await click(button("Connect a system"));
  assert.ok(dialog().includes("From your firm's server") && dialog().includes("Needs your firm's record sync."), dialog());
  await click(button("Cancel"));
  state = { ...state, firmRunner: true };
  // This computer without a key (also after the address was changed): its own key, any member.
  await status({}, "not_connected");
  assert.ok(text().includes("This computer: Not connected") && text().includes("If the address was changed, enter the access key again to keep this computer updating."), text());
  await click(button("Connect this computer"));
  await type("Access key", "made-up-key");
  await click(button("Connect"));
  assert.deepEqual(sent.at(-1), { path: "/objects/matters/external/key", method: "PUT", body: { accessKey: "made-up-key" } });
  assert.ok(text().includes("This computer: Connected"), text());
  // Without a key on this computer for the address, Change asks for it even with the address as it is.
  state = { ...state, here: "not_connected" };
  await settings(marked);
  await click(button("Change connection"));
  assert.ok(!dialog().includes("Leave it empty"), dialog());
  await click(button("Save"));
  assert.equal(alert(), "Enter the access key.");
  await click(button("Cancel"));
  state = { ...state, here: "connected" };
  await settings(marked);
  await click(button("Change connection"));
  assert.ok(dialog().includes("Leave it empty to keep the saved access key."), dialog());
  await click(button("Cancel"));
  // Changing the address asks for the key again.
  await click(button("Change connection"));
  await type("Address", "http://192.168.1.21/v1");
  assert.ok(dialog().includes("You changed the address. Enter the access key again."), dialog());
  await click(button("Save"));
  assert.equal(alert(), "Enter the access key.");
  await click(button("Cancel"));
  // Disconnect confirms with what becomes of the records.
  await click(button("Disconnect"));
  assert.ok(dialog().includes("Matters stay in LegalWork and become ordinary records you can edit. They are no longer updated."), dialog());
  await click([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(item => item.textContent?.trim() === "Disconnect") ?? button("Disconnect"));
  assert.deepEqual(sent.at(-1), { path: "/objects/matters/external", method: "PUT", body: { revision: 1, external: null } });
  assert.ok(text().includes("Matters are kept in LegalWork."), text());

  // A member sees it, may connect this computer, changes nothing else.
  state = { ...state, canChange: false, external: source, here: "not_connected", status: { lastUpdatedAt: at, count: 2, heldRemovals: 2, passActive: false, problem: { reason: "removals_held", at } } };
  await settings(marked);
  assert.ok(text().includes("A firm administrator connects, changes or disconnects the system."), text());
  for (const label of ["Change connection", "Disconnect", "Remove 2 matters"]) assert.ok(!buttons().includes(label), label);
  assert.ok(buttons().includes("Connect this computer") && buttons().includes("Update now"));
  // Held removals: the member learns who can remove them; in a person's own directory nobody else is meant.
  assert.ok(text().includes("2 matters are no longer in Kanzleisystem. Nothing was removed. A firm administrator who can open them can remove them."), text());
  await settings(marked, false);
  assert.ok(!text().includes("A firm administrator who can open"), text());
  // A firm's server from before: one line.
  state = { ...state, available: false };
  await settings(marked);
  assert.ok(text().includes("Your firm's server needs an update to connect other systems."), text());
  state = { ...state, available: true, canChange: true };

  // The panel: the chip, read-only fields from the system, its details as text, and one link opened outside the app.
  details = { system: "Kanzleisystem", fetchedAt: at, cached: false, details: [{ label: "Gegenstand", value: "<b>Erbrecht</b>" }], url: "https://kanzlei.example.test/akte/A-1", problem: null };
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${fromSystem.id}`);
  const panel = () => document.querySelector("aside.bo-detail")?.textContent ?? "";
  assert.ok(panel().includes("From Kanzleisystem") && panel().includes("Change this in Kanzleisystem."), panel());
  assert.ok(panel().includes("Details from Kanzleisystem") && panel().includes("<b>Erbrecht</b>") && panel().includes("As of "), panel());
  assert.equal(document.querySelector("aside.bo-detail b"), null, "values are text, never HTML");
  assert.equal(document.querySelector<HTMLTextAreaElement>("aside.bo-detail textarea")?.disabled, true, "the name is the system's");
  await click(button("Open in Kanzleisystem"));
  assert.deepEqual(opened, ["https://kanzlei.example.test/akte/A-1"]);
  // The last copy with the problem; no link that is not http(s).
  details = { ...details as object, cached: true, url: "javascript:alert(1)", problem: "unreachable" };
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${fromSystem.id}`);
  assert.ok(panel().includes("The system could not be reached.") && panel().includes("<b>Erbrecht</b>"), panel());
  assert.ok(!buttons().includes("Open in Kanzleisystem"));
  assert.equal(externalLink("file:///etc/passwd"), null);
  // A hundred rows and an unbroken value of 4,000 characters wrap and scroll inside the panel.
  details = { system: "Kanzleisystem", fetchedAt: at, cached: false, url: null, problem: null,
    details: Array.from({ length: 100 }, (_, index) => ({ label: `Feld ${index}`, value: index ? "kurz" : "x".repeat(4000) })) };
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${fromSystem.id}`);
  const values = [...document.querySelectorAll<HTMLElement>("aside.bo-detail .bo-external-details dd")];
  // A block across the panel, not a field row: heading and Refresh in one row, a direct child of the section.
  const block = document.querySelector<HTMLElement>('aside.bo-detail section[aria-label="Details from Kanzleisystem"]');
  assert.ok(block && !block.classList.contains("bo-property") && block.classList.contains("bo-native-links"), block?.className);
  const heading = [...block.children].find(child => child.classList.contains("bo-schema-heading"));
  assert.ok(heading?.querySelector("strong")?.textContent === "Details from Kanzleisystem" && [...heading.querySelectorAll("button")].some(item => item.textContent?.trim() === "Refresh"), heading?.outerHTML);
  assert.ok([...document.querySelectorAll<HTMLElement>("aside.bo-detail .bo-external-details dt")].every(label => label.className.includes("[overflow-wrap:break-word]")));
  assert.equal(values.length, 100);
  assert.ok(values.every(value => value.className.includes("[overflow-wrap:anywhere]") && value.className.includes("min-w-0")), values[0]?.className);
  assert.ok(document.querySelector(".bo-external-details")?.className.includes("overflow-y-auto"));
  assert.equal(values[0]?.textContent?.length, 4000);
  // This computer without a key: Connect.
  details = { system: "Kanzleisystem", fetchedAt: null, cached: true, details: [], url: null, problem: "not_connected" };
  await render(<BackOfficePage client={client} />, `/back-office/matters?record=${fromSystem.id}`);
  assert.ok(panel().includes("Connect this computer to Kanzleisystem to see details here."), panel());
  assert.ok([...document.querySelectorAll("aside.bo-detail button")].some(item => item.textContent?.trim() === "Connect"));

  // The table and pickers: nothing to add.
  assert.equal(creatableRecordObject({ ...{ model: store.model("firm") }, permissions: { ...admin, replicaId: "first" }, scope: "firm", directoryId: "firm:fixture", views: [], sync: { enabled: true, cursor: 0, pending: 0, error: null } }, "matters"), undefined);
  await render(<BackOfficePage client={client} />, "/back-office/matters");
  assert.ok(!buttons().some(label => label === "Add new" || label.startsWith("New ") || label === "Create" || label.startsWith("Create ")), buttons().join(" | "));
  // Empty: where new ones come from.
  store.receive("firm", { protocol: 1, model: marked, records: [{ ...fromSystem, revision: 2, archivedAt: at }], views: [], cursor: 2, accepted: [], conflicts: [] }, admin);
  await render(<BackOfficePage client={client} />, "/back-office/matters");
  assert.ok(text().includes("Matters come from Kanzleisystem. New ones are added in Kanzleisystem and usually appear within 15 minutes, or choose Update now in Settings."), text().slice(-800));
  assert.ok(!buttons().some(label => label === "Create" || label.startsWith("Create ")), buttons().join(" | "));

  console.log("Back Office external flow passed");
} finally {
  await act(async () => root.unmount());
}
process.exit(0);
