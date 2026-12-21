// Drags the Back Office and review grids' scrollbars fast: one large scroll step per frame, to the end and back.
// A browser frame runs the scroll event, then animation frames, then ResizeObserver callbacks, then paints; React's
// scheduler renders one commit per task and yields for the paint. happy-dom does none of this on its own, so the
// fixture drives frames itself and, like a browser, exposes the scroll event as `window.event` while it is dispatched
// (React derives the priority of a state update made in a native listener from it).
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const window = new Window({ url: "http://localhost", width: 1366, height: 768 });
window.document.write("<!doctype html><html><head></head><body></body></html>");

const frameCallbacks = new Map<number, FrameRequestCallback>();
let nextFrame = 1;
const requestAnimationFrame = (callback: FrameRequestCallback) => { frameCallbacks.set(nextFrame, callback); return nextFrame++; };
const cancelAnimationFrame = (id: number) => { frameCallbacks.delete(id); };
const runAnimationFrames = () => {
  const due = [...frameCallbacks.values()];
  frameCallbacks.clear();
  for (const callback of due) callback(performance.now());
};

/** ResizeObserver that reports each newly observed row once, in the frame after it mounted. */
const observers = new Set<FakeResizeObserver>();
class FakeResizeObserver {
  pending = new Set<Element>();
  constructor(private callback: (entries: { target: Element; borderBoxSize: { blockSize: number; inlineSize: number }[] }[]) => void) { observers.add(this); }
  observe(target: Element) { if (target.hasAttribute("data-index")) this.pending.add(target); }
  unobserve(target: Element) { this.pending.delete(target); }
  disconnect() { this.pending.clear(); observers.delete(this); }
  deliver() {
    const targets = [...this.pending].filter(target => target.isConnected);
    this.pending.clear();
    if (targets.length) this.callback(targets.map(target => ({ target, borderBoxSize: [{ blockSize: rowHeight, inlineSize: 1300 }] })));
  }
}
const runResizeObservers = () => { for (const observer of observers) observer.deliver(); };

Object.assign(window, { requestAnimationFrame, cancelAnimationFrame, ResizeObserver: FakeResizeObserver });
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
  Element: window.Element, Node: window.Node, Event: window.Event,
  MutationObserver: window.MutationObserver, ResizeObserver: FakeResizeObserver,
  getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame, cancelAnimationFrame,
  IS_REACT_ACT_ENVIRONMENT: false,
})) Object.defineProperty(globalThis, key, { value, configurable: true });

// Layout: a 1366×700 scroll area; measured Back Office rows are 36 px (the estimate is 33, as on a scaled display).
const rowHeight = 36;
const scrollArea = (element: Element) => element.matches(".bo-grid-scroll, [data-slot=table-container]");
Object.defineProperty(window.HTMLElement.prototype, "offsetHeight", {
  configurable: true, get(this: HTMLElement) { return this.hasAttribute("data-index") ? rowHeight : scrollArea(this) ? 700 : 0; },
});
const boundingRect = window.Element.prototype.getBoundingClientRect;
window.Element.prototype.getBoundingClientRect = function (this: Element) {
  return scrollArea(this) ? new window.DOMRect(0, 0, 1366, 700) : boundingRect.call(this);
};

const errors: string[] = [];
const record = (...args: unknown[]) => {
  const text = args.map(arg => arg instanceof Error ? arg.message : String(arg)).join(" ");
  if (/Maximum update depth|Minified React error #185/.test(text)) errors.push(text);
};
for (const target of [console, window.console]) {
  const original = target.error.bind(target);
  target.error = (...args: unknown[]) => { record(...args); original(...args); };
}
window.addEventListener("error", event => record(Reflect.get(event, "error") ?? Reflect.get(event, "message")));

const { useEffect, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BackOfficeRecordSchema, defaultBackOfficeModel } = await import("@legalwork/types/back-office");
const { SavedReviewSchema } = await import("@legalwork/types/reviews");
const { RecordGrid } = await import("../../src/react-app/domains/back-office/record-grid");
const { BackOfficeTheme } = await import("../../src/react-app/domains/back-office/twenty-controls");
const { ReviewGrid } = await import("../../src/react-app/domains/reviews/review-grid");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");

/**
 * One task of React's scheduler (it posts them with setImmediate here): at most one render and commit, then it yields
 * for the paint. On a fast drag that render is long, so the next frame is due before any further task runs.
 */
const task = () => new Promise<void>(resolve => setImmediate(resolve));
const settle = async () => {
  for (let index = 0; index < 20; index++) { runAnimationFrames(); runResizeObservers(); await task(); }
  await new Promise(resolve => setTimeout(resolve, 200)); // the virtualizer's scroll end
  for (let index = 0; index < 20; index++) { runAnimationFrames(); runResizeObservers(); await task(); }
};

/** Something else in the window updates now and then while the user scrolls (live review progress, a query result). */
let backgroundUpdate = () => {};
function Background() {
  const [, setTick] = useState(0);
  useEffect(() => { backgroundUpdate = () => setTick(tick => tick + 1); return () => { backgroundUpdate = () => {}; }; }, []);
  return null;
}

/** Like dragging the scrollbar thumb: `step` px further on every frame, to the end and back. Returns the last row index rendered on the way. */
async function dragScrollbar(area: HTMLElement, rows: string, total: () => number, step = 400) {
  let frames = 0, deepest = 0;
  const frame = async (top: number) => {
    area.scrollTop = top;
    const event = new window.Event("scroll");
    Object.defineProperty(window, "event", { value: event, configurable: true, writable: true });
    try { area.dispatchEvent(event); } finally { Object.defineProperty(window, "event", { value: undefined, configurable: true, writable: true }); }
    runAnimationFrames();
    runResizeObservers();
    if (frames++ % 8 === 0) backgroundUpdate();
    await task();
    for (const row of area.querySelectorAll(rows)) deepest = Math.max(deepest, Number(row.getAttribute("data-index") ?? row.getAttribute("aria-rowindex")));
  };
  const end = () => Math.max(0, total() - 700);
  for (let top = step; top < end(); top += step) await frame(top);
  await frame(end());
  for (let top = end() - step; top > 0; top -= step) await frame(top);
  await frame(0);
  return deepest;
}

const host = document.createElement("div");
document.body.append(host);

try {
  // Back Office: 905 clients.
  const object = defaultBackOfficeModel().objects.find(object => object.id === "clients") ?? defaultBackOfficeModel().objects[0];
  const now = new Date().toISOString();
  const records = Array.from({ length: 905 }, (_, index) => BackOfficeRecordSchema.parse({
    id: crypto.randomUUID(), objectId: object.id, values: { name: `Client ${String(index).padStart(4, "0")}` },
    revision: 1, schemaRevision: 1, ownerId: "owner", archivedAt: null, createdAt: now, updatedAt: now,
  }));
  let root = createRoot(host);
  root.render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><BackOfficeTheme><Background /><RecordGrid columnScope="fast-scroll-fixture" object={object} records={records} views={[]}
    editable={false} finance userId="owner" archived={false} onArchivedChange={() => {}} onOpen={() => {}} onCreate={() => {}}
    onSave={async () => {}} onSaveView={async view => view} /></BackOfficeTheme></MemoryRouter></QueryClientProvider>);
  await settle();
  const grid = host.querySelector<HTMLElement>(".bo-grid-scroll");
  assert.ok(grid, "Back Office grid mounted");
  const backOfficeRow = (index: number) => grid.querySelector(`.bo-windowed-rows > [data-index="${index}"]`);
  assert.ok(backOfficeRow(0), "first client rendered before scrolling");
  const totalHeight = () => Number.parseFloat(grid.querySelector<HTMLElement>(".bo-windowed-rows")!.style.height) + 32;
  const deepestClient = await dragScrollbar(grid, ".bo-windowed-rows > [data-index]", totalHeight);
  await settle();
  const backOfficeErrors = errors.splice(0);
  const firstClient = Boolean(backOfficeRow(0));
  grid.scrollTop = totalHeight() - 700;
  grid.dispatchEvent(new window.Event("scroll"));
  await settle();
  const lastClient = Boolean(backOfficeRow(904));
  root.unmount();

  // Review grid: 900 documents, 12 questions.
  const review = SavedReviewSchema.parse({ id: "f09b7dc5-643b-4888-b660-38e05fe50b78", name: "Review", revision: 0, createdAt: 1, updatedAt: 1,
    settings: { mode: "llm", jev: null, llm: { providerId: "test", model: "test" } }, status: "complete", runId: null,
    columns: Array.from({ length: 12 }, (_, index) => ({ key: `q${index}`, kind: "text", label: `Question ${index}`, question: "Question", options: [] })),
    documents: Array.from({ length: 900 }, (_, index) => ({ id: `d${index}`, name: `Document ${index}`, path: `${index}.txt`, status: "ready", sourceHash: null, completedPages: 0, pageCount: 0 })),
    cells: [],
  });
  const noop = () => {};
  root = createRoot(host);
  root.render(<><Background /><ReviewGrid review={review} onSelect={noop} onEdit={noop} onSave={noop} onColumns={noop} onAdd={noop} busy={false} selectedDocuments={[]} onSelectDocuments={noop} /></>);
  await settle();
  const table = host.querySelector<HTMLElement>("[data-slot=table-container]");
  assert.ok(table, "review grid mounted");
  const reviewRow = (index: number) => table.querySelector(`tr[aria-rowindex="${index + 2}"]`);
  assert.ok(reviewRow(0), "first document rendered before scrolling");
  const deepestDocument = await dragScrollbar(table, "tr[aria-rowindex]", () => 56 + 900 * 45) - 2;
  await settle();
  const firstDocument = Boolean(reviewRow(0));
  root.unmount();

  assert.deepEqual({ backOffice: backOfficeErrors, review: errors }, { backOffice: [], review: [] }, "Fast scrolling must not exceed React's update depth");
  assert.ok(deepestClient >= 880, `Back Office: rows followed the drag to the end (deepest row ${deepestClient})`);
  assert.ok(firstClient, "Back Office: the first client is rendered after scrolling back to the top");
  assert.ok(lastClient, "Back Office: the last client is rendered at the bottom");
  assert.ok(deepestDocument >= 880, `Review grid: rows followed the drag to the end (deepest row ${deepestDocument})`);
  assert.ok(firstDocument, "Review grid: the first document is rendered after scrolling back to the top");
  console.log("Fast grid scrolling passed");
  process.exit(0);
} catch (error) {
  console.error(error);
  process.exit(1);
}
