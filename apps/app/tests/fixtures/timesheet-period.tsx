import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { defaultBackOfficeModel } from "@legalwork/types/back-office";
import { TimesheetCommandSchema, TimesheetWindowSchema, timesheetInWindow, type TimeEntry, type TimesheetState, type TimesheetWindow } from "@legalwork/types/timesheet";
import type { CaptureAction, CaptureProposal, CaptureState } from "@legalwork/types/time-capture";
import type { BackOfficeDirectory } from "../../src/react-app/domains/back-office/api";
import { answerFromRecords } from "./back-office-query";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><body><div id='root'></div></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, CSS: window.CSS,
  localStorage: window.localStorage, sessionStorage: window.sessionStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
  DOMRect: window.DOMRect, DOMParser: window.DOMParser, Element: window.Element, Node: window.Node, NodeFilter: window.NodeFilter,
  Event: window.Event, PointerEvent: window.PointerEvent, MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });

const { mock } = await import("bun:test");
mock.module("../../src/react-app/domains/session/sidebar/assistant-avatar-animation", () => ({ assistantAvatarAnimations: {} }));
mock.module("../../src/react-app/domains/session/sidebar/assistant-avatar-assets", () => ({
  assistantAvatarImages: {}, assistantAvatarIcon: () => "flower",
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient, LegalworkServerError } = await import("../../src/app/lib/legalwork-server");
const { TimesheetWorkspace } = await import("../../src/react-app/domains/back-office/timesheet-workspace");
const { WorkspaceHeaderTarget } = await import("../../src/react-app/domains/back-office/time-workspace-header");
const { BackOfficeTheme } = await import("../../src/react-app/domains/back-office/twenty-controls");
const { usePanelTabStore } = await import("../../src/react-app/domains/session/panel/panel-tab-store");

// Synthetic data: a week (9 to 15 March 2026) seen on Wednesday, entries inside, outside and on its edges.
const day = "2026-03-11";
const uuid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const entry = (id: string, date: string, extra: Partial<TimeEntry> = {}): TimeEntry => ({
  id, date, status: "confirmed", revision: 1, workerId: "anna", authorId: "anna", matterId: "matter", clientId: "client",
  narrative: "Work " + id, activity: "RES", billable: true, workedMinutes: 30, billableMinutes: 30, hourlyRate: 300, currency: "EUR",
  source: "manual", history: [], ...extra,
});
const proposal = (n: number, extra: Partial<CaptureProposal> = {}): CaptureProposal => ({
  key: uuid(n), digest: String(n).repeat(64), source: "calendar", projectId: null, matterId: "matter", date: day, activity: "RES",
  narrative: "Proposal " + n, startAt: day + "T0" + n + ":00:00Z", endAt: day + "T0" + n + ":30:00Z", workedMinutes: 30, dismissed: false, ...extra,
});
const proposals = [
  proposal(1), // booked on 2 March under its request id
  proposal(2), // booked on 20 February under another request id, by its digest
  proposal(3, { versions: ["8".repeat(64)] }), // booked on 1 April by an earlier version
  proposal(4), // not booked: booked during the test
  proposal(5), // booked for another person only
  proposal(8, { digest: "e".repeat(64) }), // booked for Anna by Ben on 4 May, by its digest
];
const openDrafts: CaptureState["drafts"] = {
  [uuid(6)]: { date: day, values: { workflow: true, narrative: "Draft booked in January" } },
  [uuid(7)]: { date: day, values: { workflow: true, narrative: "Draft still open" } },
};
const billed = entry("billed", "2026-03-10", { status: "invoiced", narrative: "Billed work" });
const whole: TimesheetState = {
  userId: "anna", scope: "local", canManage: true, canReview: true, policies: [], products: [], projects: [],
  invoices: [{ id: "invoice-7", number: 7, entries: [billed], total: 150, currency: "EUR", issuedAt: "2026-03-10T12:00:00Z", clientId: "client" }],
  supportsInvoiceDrafts: true, supportsInvoiceCreation: true,
  matters: [{ id: "matter", name: "Synthetic matter", reference: "", clientIds: ["client"] }],
  clients: [{ id: "client", name: "Synthetic client", billingAddress: "Fixture Lane 1" }],
  people: [{ id: "anna", name: "Anna" }, { id: "ben", name: "Ben", canRecordTimeFor: true }],
  entries: [
    billed, entry("before", "2026-03-08"), entry("first", "2026-03-09", { workedMinutes: 45 }), entry("inside", day, { billableMinutes: 42 }),
    entry("last", "2026-03-15", { workedMinutes: 12 }), entry("after", "2026-03-16"), entry("declined", day, { status: "declined" }),
    entry("pending", "2026-03-12", { status: "pending", authorId: "ben" }),
    entry("reviewed", day, { workerId: "ben", authorId: "ben", status: "submitted" }),
    entry("p1", "2026-03-02", { groupId: uuid(1), source: "suggestion", proposalDigest: "9".repeat(64) }),
    entry("p2", "2026-02-20", { groupId: uuid(12), source: "suggestion", proposalDigest: "2".repeat(64) }),
    entry("p3", "2026-04-01", { groupId: uuid(13), source: "suggestion", proposalDigest: "8".repeat(64) }),
    entry("p5", "2026-03-20", { groupId: uuid(5), workerId: "ben", status: "submitted" }),
    entry("d6", "2026-01-05", { groupId: uuid(6) }),
    entry("p8", "2026-05-04", { groupId: uuid(18), authorId: "ben", source: "suggestion", proposalDigest: "e".repeat(64) }),
    ...Array.from({ length: 200 }, (_, index) => entry("filler-" + index, new Date(Date.UTC(2025, 0, index + 1)).toISOString().slice(0, 10))),
  ],
  delegatedEntries: [
    { ...entry("delegated-in", "2026-03-10"), workerId: "ben", groupId: uuid(20), createdAt: "2026-03-10T08:00:00Z" },
    { ...entry("delegated-out", "2026-03-20"), workerId: "ben", groupId: uuid(21), createdAt: "2026-03-20T08:00:00Z" },
  ],
  adjustments: [],
  invoiceDraft: undefined,
};
const directory: BackOfficeDirectory = {
  scope: "local", directoryId: "period-fixture", model: defaultBackOfficeModel(), views: [],
  permissions: { finance: true, edit: true, model: true, userId: "anna" },
  sync: { enabled: false, cursor: 0, pending: 0, error: null },
};

type Answer = { window?: TimesheetWindow; entries: number };
/** old: a server without windows; refuse-*: a firm that refuses those windows; fail-bookings: the bookings read fails once. */
type Mode = "old" | "windowed" | "no-invoices" | "refuse-bookings" | "refuse-periods" | "fail-bookings" | "fail-periods" | "echo-empty" | "echo-other";
async function run(mode: Mode) {
  const windows = mode !== "old";
  let failures = mode.startsWith("fail-") ? 1 : 0;
  let state = structuredClone(whole);
  // Each run opens the default workspace layout: Entries in front of Invoices.
  localStorage.clear();
  usePanelTabStore.setState({ sessions: {} });
  const drafts = structuredClone(openDrafts);
  const answers: Answer[] = [], registered: unknown[] = [];
  let holdPeriods = false;
  const client = {
    ...createLegalworkServerClient({ baseUrl: "http://localhost" }),
    backOffice: async (path: string, options?: { body?: unknown }) => {
      if (path === "/query") return answerFromRecords([], options?.body);
      if (path === "/time-members") return { members: [] };
      assert.ok(path.startsWith("/timesheet?"), path);
      const query = new URLSearchParams(path.slice("/timesheet?".length));
      if (options?.body) {
        const command = TimesheetCommandSchema.parse(options.body);
        assert.equal(command.type, "create");
        if (command.type === "create") delete drafts[command.requestId];
        if (command.type === "create") state = { ...state, entries: [...state.entries, entry("booked", command.entry.date, {
          ...command.entry, groupId: command.requestId, source: command.source ?? "manual", proposalDigest: command.proposalDigest })] };
        return state;
      }
      const list = (field: string) => query.get(field)?.split(",");
      const asked = query.has("from") || query.has("groupIds") || query.has("proposalDigests") ? TimesheetWindowSchema.parse({
        from: query.get("from") ?? undefined, to: query.get("to") ?? undefined, groupIds: list("groupIds"), proposalDigests: list("proposalDigests"),
      }) : undefined;
      const bookingsRead = Boolean(asked?.groupIds || asked?.proposalDigests);
      if ((mode === "refuse-bookings" && bookingsRead) || (mode === "refuse-periods" && asked))
        throw new LegalworkServerError(400, "intake_invalid_request", "Unrecognized key groupIds");
      if ((mode === "fail-bookings" ? bookingsRead : mode === "fail-periods" && asked?.from) && failures-- > 0) throw new LegalworkServerError(503, "back_office_unavailable", "The firm's server is not reachable.");
      // The computer's windowed read answers what the whole read answers for the window (timesheet-window.test.ts).
      const answer = windows && asked ? timesheetInWindow(state, asked) : state;
      if (holdPeriods && asked?.from) await new Promise(() => {});
      answers.push({ window: asked, entries: answer.entries.length });
      // A firm that takes the lists but echoes a window without them, or with other ones, answering everything.
      // A firm that answers a read of bookings with no invoices, by the rule.
      if (bookingsRead && mode === "no-invoices") return { ...answer, invoices: [] };
      if (bookingsRead && mode === "echo-empty") return { ...state, window: {} };
      if (bookingsRead && mode === "echo-other") return { ...state, window: { groupIds: [uuid(99)] } };
      return answer;
    },
    calendarOccurrences: async () => ({ occurrences: [] }),
    connectorSavedStatus: async () => ({ configured: false, requiresSignIn: false, connectors: [] }),
    privateWorkday: async (context: { date: string }, action?: CaptureAction): Promise<CaptureState> => {
      if (action?.type === "draft-patch") drafts[action.key] = { date: action.date, proposalDigest: action.proposalDigest,
        values: { ...drafts[action.key]?.values ?? action.initial, ...action.changes }, revision: (drafts[action.key]?.revision ?? 0) + 1 };
      return {
      settings: { calendar: true, tasks: false, aiSuggestions: false, intervalMinutes: 0 }, modelReady: false, connections: [], guidelines: [],
      status: { type: "ready" }, proposals: proposals.filter(item => item.date === context.date),
      drafts: Object.fromEntries(Object.entries(drafts).filter(([, draft]) => draft.date === context.date)),
      };
    },
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const header = document.body.appendChild(document.createElement("header"));
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<QueryClientProvider client={cache}>
    <MemoryRouter initialEntries={["/time?date=" + day + "&range=week"]}><BackOfficeTheme>
      <WorkspaceHeaderTarget.Provider value={header}>
        <TimesheetWorkspace client={client} directory={directory} page="timesheets" onSaveView={async () => {}} renderRecords={(_, register) => { if (register) registered.push(register.invoices); return null; }} />
      </WorkspaceHeaderTarget.Provider>
    </BackOfficeTheme></MemoryRouter>
  </QueryClientProvider>));
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  const until = async (check: () => unknown, message: string) => {
    for (let attempt = 0; attempt < 100 && !check(); attempt++) await settle();
    assert.ok(check(), message);
  };
  const entriesPane = () => document.querySelector('[data-workspace-tab="entries"]');
  const shownProposals = () => [...document.querySelectorAll<HTMLElement>("[data-proposal-id]")].map(item => item.dataset.proposalId).sort();
  const view = () => ({
    rows: [...entriesPane()?.querySelectorAll("[data-time-row]") ?? []].map(row => row.getAttribute("data-time-row") + ": " + row.textContent),
    totals: entriesPane()?.querySelector(".bo-time-summary")?.textContent,
    values: [...entriesPane()?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea") ?? []].map(item => item.value),
    text: entriesPane()?.textContent,
    proposals: shownProposals(),
  });
  const ready = () => entriesPane()?.querySelector(".bo-time-summary") && !entriesPane()?.querySelector(".bo-loading") &&
    shownProposals().length > 0 && view().values.includes("Draft still open");
  if (mode.startsWith("fail-")) {
    const failed = () => (mode === "fail-bookings" ? entriesPane() : document)?.querySelector<HTMLElement>('[role="alert"]');
    await until(failed, "a failed read is shown with its retry");
    assert.match(failed()?.textContent ?? "", /not reachable.*Try again/);
    await act(async () => failed()?.querySelector("button")?.click());
  }
  await until(ready, "the week, its proposals and its open draft are shown");
  assert.equal(document.querySelector('[role="alert"]'), null, "no error is shown");
  for (let i = 0; i < 10; i++) await settle();
  const week = view();
  const before = answers.length;

  // Book the open proposal from the timeline.
  await act(async () => document.querySelector<HTMLButtonElement>(`[data-proposal-id="${uuid(4)}"]`)?.click());
  await until(() => document.querySelector(`[data-time-proposal="${uuid(4)}"]`), "the proposal opens");
  await act(async () => document.querySelector(`[data-time-proposal="${uuid(4)}"]`)?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
  await until(() => !shownProposals().includes(uuid(4)) && entriesPane()?.querySelector('[data-time-row="booked"]'), "the booked proposal moves to the entries");
  for (let i = 0; i < 10; i++) await settle();
  const booked = view();

  // Day view of the same date while new period reads do not answer: the cached week's booking is cut into it.
  const button = (label: string) => [...header.querySelectorAll("button")].find(item => item.textContent?.trim() === label);
  let day_: ReturnType<typeof view> | undefined;
  if (mode === "windowed") {
    await act(async () => button("Day")?.click());
    await until(ready, "the day loads");
    await act(async () => button("Week")?.click());
    await until(ready, "the week is shown again");
    holdPeriods = true;
    await act(async () => button("Day")?.click());
    await until(() => ready() && entriesPane()?.querySelector('[data-time-row="booked"]'), "the day shows the booking without a new read");
    day_ = view();
    holdPeriods = false;
  }
  const daily = answers.slice(0, before);
  const invoices = document.querySelector<HTMLButtonElement>('[data-panel-tab-id="timekeeping:invoices"] button[aria-pressed]');
  const wholeReads = () => answers.filter(answer => !answer.window).length;
  const wholeBefore = wholeReads();
  await act(async () => invoices?.click());
  await until(() => wholeReads() > wholeBefore, "opening Invoices reads the whole timesheet");
  // The Invoices pane's register is given the whole timesheet's invoices.
  await until(() => registered.length, "the Invoices pane lists the issued invoices");
  for (let i = 0; i < 10; i++) await settle();
  const invoiceView = JSON.stringify(registered.at(-1));
  await act(async () => root.unmount());
  header.remove();
  cache.clear();
  return { week, booked, day: day_, daily, wholeBefore, invoiceView };
}

const old = await run("old"), windowed = await run("windowed");
assert.deepEqual(windowed.week, old.week, "the week shows the same rows, totals, open draft and proposals");
assert.deepEqual(old.week.proposals, [uuid(4), uuid(5)], "proposals booked on other dates are marked as booked");
assert.ok(old.week.rows.some(row => row.startsWith("first:")) && old.week.rows.some(row => row.startsWith("last:")));
assert.ok(!old.week.rows.some(row => /^(before|after|declined|p1|d6):/.test(row)));
assert.ok(!old.week.values.includes("Draft booked in January"), "a draft booked on another date is not reopened");
assert.deepEqual(windowed.booked, old.booked, "after a booking both show the same");
assert.equal(windowed.invoiceView, old.invoiceView, "the Invoices pane shows the same");
assert.equal(JSON.parse(old.invoiceView).length, 1, "the issued invoice is listed");
assert.ok(old.week.rows.some(row => row.startsWith("billed:")), "the ledger shows the invoiced entry");
assert.ok(windowed.day?.rows.some(row => row.startsWith("booked:")));
// The daily views never read the whole timesheet: their answers hold the period's entries and the bookings asked for.
assert.equal(windowed.wholeBefore, 0);
const weekAnswer = windowed.daily.find(answer => answer.window?.from === "2026-03-09");
assert.equal(weekAnswer?.entries, 7, "the week's own, pending and reviewed entries");
const bookingsAnswer = windowed.daily.find(answer => answer.window?.groupIds);
assert.equal(bookingsAnswer?.entries, 6, "the entries of the proposals and drafts booked on other dates");
assert.ok(windowed.daily.every(answer => answer.entries <= 7), "no daily answer holds more than its period or its bookings");
// A firm that refuses a window is read whole for that part; a failed read is retried; each shows what the whole read shows.
for (const mode of ["no-invoices", "refuse-bookings", "refuse-periods", "fail-bookings", "fail-periods", "echo-empty", "echo-other"] as const) {
  const result = await run(mode);
  assert.deepEqual(result.week, old.week, mode + ": the week shows the same");
  assert.deepEqual(result.booked, old.booked, mode + ": after a booking both show the same");
  assert.equal(result.invoiceView, old.invoiceView, mode + ": the Invoices pane shows the same");
}
await window.happyDOM.abort();
console.log("Timesheet period reads passed");
// The held period read never answers; end here instead of waiting for it.
process.exit(0);
