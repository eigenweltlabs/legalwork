import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { UIMessage } from "ai";
import type { LegalworkServerClient, LegalworkSessionSnapshot } from "../src/app/lib/legalwork-server";
import { projectMessage, projectSession } from "../src/app/lib/opencode-view";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  ResizeObserver: window.ResizeObserver, HTMLElement: window.HTMLElement, Element: window.Element, IS_REACT_ACT_ENVIRONMENT: true,
});
const { act, useCallback, useRef } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useSessionHistory } = await import("../src/react-app/domains/session/surface/use-session-history");
const { useSessionScrollController } = await import("../src/react-app/domains/session/surface/scroll-controller");
const { getSessionScrollState, useSessionScrollStore } = await import("../src/react-app/domains/session/surface/scroll-store");
const { snapshotToUIMessages } = await import("../src/react-app/domains/session/sync/usechat-adapter");
const { reconcileTranscriptMessages } = await import("../src/react-app/domains/session/sync/transcript-reconcile");
const { deriveRenderedSessionMessages } = await import("../src/react-app/domains/session/surface/session-render-state");

// A 492-message chat in pages of 140, as the server pages it.
const TOTAL = 492, PAGE = 140, ROW = 100, VIEWPORT = 500;
const session = projectSession({ id: "ses_send_scrolled_up", title: "Synthetic long chat", projectID: "project", location: { directory: "/fixture" }, cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 1, updated: 1 } });
const id = (index: number) => `msg_${String(index).padStart(4, "0")}`;
function snapshot(end: number, extra: UIMessage[] = []): LegalworkSessionSnapshot {
  const start = Math.max(0, end - PAGE);
  return {
    session, status: { type: "idle" }, todos: [],
    historyPage: { count: end - start, ...(start > 0 ? { olderCursor: `before:${start}` } : {}) },
    messages: Array.from({ length: end - start }, (_, offset) => projectMessage(session.id, {
      id: id(start + offset), type: "user", text: `Synthetic message ${start + offset}`, time: { created: start + offset + 1 },
    })).flat().concat(extra.map(message => ({
      info: { id: message.id, sessionID: session.id, role: "user", time: { created: TOTAL + 10 }, model: { providerID: "", modelID: "" }, modelID: "", providerID: "", agent: "", cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
      parts: [{ id: `${message.id}:text`, messageID: message.id, sessionID: session.id, type: "text", text: message.parts.map(part => part.type === "text" ? part.text : "").join("") }],
    }) as LegalworkSessionSnapshot["messages"][number])),
  };
}
const client = {
  baseUrl: "http://fixture",
  getSessionSnapshot: async (_workspaceId: string, _sessionId: string, options?: { cursor?: string }) => {
    const end = Number(options?.cursor?.split(":")[1] ?? TOTAL);
    return { item: snapshot(end) };
  },
} as unknown as LegalworkServerClient;

type View = { history: ReturnType<typeof useSessionHistory>; scroll: ReturnType<typeof useSessionScrollController>; container: HTMLDivElement };
let unmount = () => {};
afterEach(() => { unmount(); useSessionScrollStore.setState({ sessions: {} }); });

/**
 * The transcript wiring of SessionSurface for a regular chat: the virtual
 * history window, the scroll controller and the container's scroll handler.
 * Layout is synthetic: every rendered message is one 100 px row.
 */
async function mount(initial: { snapshot: LegalworkSessionSnapshot; live: UIMessage[] }) {
  let current: View | undefined;
  let state = initial;
  function Transcript(props: typeof initial) {
    const containerRef = useRef<HTMLDivElement>(null), contentRef = useRef<HTMLDivElement>(null);
    const history = useSessionHistory({ client, workspaceId: "project", sessionId: session.id, snapshot: props.snapshot, live: props.live, containerRef, virtual: true });
    const scroll = useSessionScrollController({ emptyWelcome: false, selectedSessionId: session.id, renderedMessages: history.messages, containerRef, contentRef });
    const jumpToLatest = useCallback(() => {
      if (history.endsLive) scroll.jumpToLatest("auto");
      else history.latest(() => scroll.jumpToLatest("auto"));
    }, [history.endsLive, history.latest, scroll.jumpToLatest]);
    if (containerRef.current) current = { history, scroll, container: containerRef.current };
    return (
      <div ref={layout(containerRef)} onScroll={event => { scroll.handleScroll(event); if (history.onScroll()) jumpToLatest(); }}>
        <div ref={contentRef}>{history.messages.map(message => <div key={message.id} data-message-id={message.id} />)}</div>
      </div>
    );
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = () => act(async () => root.render(<Transcript {...state} />));
  await render();
  await render();
  await settle();
  unmount = () => act(() => root.unmount());
  const view = () => { if (!current) throw new Error("not mounted"); return current; };
  return {
    view,
    update: async (next: Partial<typeof initial>) => { state = { ...state, ...next }; await render(); await settle(); },
    /** A wheel or scrollbar move by the user. */
    scrollTo: async (top: number) => {
      await act(async () => {
        view().scroll.markScrollGesture(view().container);
        view().container.scrollTop = top;
      });
      await settle();
    },
  };
}

/** Synthetic layout: scrollHeight follows the rendered rows, scrollTop clamps and fires a scroll event. */
function layout(ref: { current: HTMLDivElement | null }) {
  return (element: HTMLDivElement | null) => {
    ref.current = element;
    if (!element || "fixtureLayout" in element.dataset) return;
    element.dataset.fixtureLayout = "";
    let top = 0;
    const height = () => element.querySelectorAll("[data-message-id]").length * ROW;
    Object.defineProperty(element, "clientHeight", { configurable: true, get: () => VIEWPORT });
    Object.defineProperty(element, "scrollHeight", { configurable: true, get: height });
    Object.defineProperty(element, "scrollTop", {
      configurable: true, get: () => top,
      set: value => {
        const next = Math.max(0, Math.min(Number(value), height() - VIEWPORT));
        if (next === top) return;
        top = next;
        setTimeout(() => element.dispatchEvent(new window.Event("scroll")), 0);
      },
    });
  };
}

/** Lets scroll events, animation frames and history requests run. */
async function settle() {
  for (let round = 0; round < 6; round += 1) await act(() => new Promise(resolve => setTimeout(resolve, 20)));
}

const text = (messageId: string, role: UIMessage["role"], value: string): UIMessage => ({ id: messageId, role, parts: [{ type: "text", text: value, state: "done" }] });
const bottom = (container: HTMLDivElement) => container.scrollHeight - container.clientHeight;
const mode = () => getSessionScrollState(useSessionScrollStore.getState().sessions, session.id).mode;

/** The user's send, its answer streaming in and the snapshot that follows the turn. */
async function sendAndAnswer(chat: Awaited<ReturnType<typeof mount>>, live: UIMessage[], check: () => void) {
  const prompt = text("msg_9001", "user", "Reply OK.");
  await act(async () => chat.view().scroll.followOwnSend());
  await chat.update({ live: [...live, prompt] });
  check();
  for (const answer of ["O", "OK", "OK."]) {
    await chat.update({ live: [...live, prompt, text("msg_9002", "assistant", answer)] });
    check();
  }
  const done = snapshot(TOTAL, [prompt, text("msg_9002", "assistant", "OK.")]);
  await chat.update({ snapshot: done, live: snapshotToUIMessages(done) });
  check();
}

test("sending while scrolled up keeps the place, the loaded history and the jump control", async () => {
  const latest = snapshot(TOTAL), live = snapshotToUIMessages(latest);
  const chat = await mount({ snapshot: latest, live });
  expect(chat.view().container.scrollTop).toBe(bottom(chat.view().container));

  // Scroll up to the first message: every older page loads.
  for (let page = 0; page < 6 && chat.view().history.messages[0]?.id !== id(0); page += 1) {
    await chat.scrollTo(0);
    await act(() => chat.view().history.load("older"));
    await settle();
  }
  expect(chat.view().history.messages.map(message => message.id)).toEqual(Array.from({ length: TOTAL }, (_, index) => id(index)));
  await chat.scrollTo(1_500);
  const loadedHeight = chat.view().container.scrollHeight;
  expect(loadedHeight).toBe(TOTAL * ROW);
  expect(mode()).toBe("manual");

  await sendAndAnswer(chat, live, () => {
    const { container, history } = chat.view();
    expect(container.scrollTop).toBe(1_500);
    expect(history.browsing).toBe(true);
    expect(history.messages[0]?.id).toBe(id(0));
    expect(mode()).toBe("manual");
  });

  const { container, history } = chat.view();
  expect(history.messages).toHaveLength(TOTAL + 2);
  expect(history.messages.slice(-2).map(message => message.id)).toEqual(["msg_9001", "msg_9002"]);
  expect(container.scrollHeight).toBe(loadedHeight + 2 * ROW);
  expect(container.scrollTop).toBe(1_500);
});

test("scrolling after a new answer keeps older messages above it", async () => {
  // Each turn is a question, a system message the app does not show, and an
  // answer. The server's 140-message page counts the system messages too.
  const engine = (index: number) => ({ id: id(index), time: { created: index + 1 }, ...[
    { type: "user", text: `Question ${index}` },
    { type: "system", text: "Context" },
    { type: "assistant", content: [{ type: "text", text: `Answer ${index}` }] },
  ][index % 3] });
  const page = (end: number): LegalworkSessionSnapshot => ({
    session, status: { type: "idle" }, todos: [], historyPage: { count: PAGE, olderCursor: `before:${end - PAGE}` },
    messages: Array.from({ length: PAGE }, (_, offset) => projectMessage(session.id, engine(end - PAGE + offset))).flat(),
  });
  // The chat was open before the last turn; the snapshot after it updates the live cache.
  const before = page(TOTAL - 3), after = page(TOTAL);
  const cache = [before, after].reduce<UIMessage[]>((current, next) =>
    reconcileTranscriptMessages({ currentMessages: current, snapshotMessages: snapshotToUIMessages(next) }), []);
  const live = deriveRenderedSessionMessages({ transcriptState: cache, snapshot: after });
  const chat = await mount({ snapshot: after, live });

  const initialHeight = chat.view().container.scrollHeight;
  await chat.scrollTo(bottom(chat.view().container) - 1_000);
  const { history } = chat.view();
  expect(history.browsing).toBe(true);
  const ids = history.messages.map(message => message.id);
  expect(ids).toEqual(ids.toSorted());
  expect(ids.at(-1)).toBe(id(TOTAL - 1));
  expect(ids).toEqual(live.map(message => message.id));
  expect(chat.view().container.scrollHeight).toBe(initialHeight);
  expect(bottom(chat.view().container) - chat.view().container.scrollTop).toBe(1_000);

  // The next page overlaps the cached prefix. Each row must appear once.
  await act(() => history.load("older"));
  await settle();
  const paged = chat.view().history.messages.map(message => message.id);
  expect(paged[0]).toBe(id(TOTAL - 2 * PAGE));
  expect(paged).toEqual([...new Set(paged)].toSorted());
  expect(paged.at(-1)).toBe(id(TOTAL - 1));
});

test("sending at the end keeps following the answer", async () => {
  const latest = snapshot(TOTAL), live = snapshotToUIMessages(latest);
  const chat = await mount({ snapshot: latest, live });
  expect(mode()).toBe("stickyBottom");

  await sendAndAnswer(chat, live, () => {
    const { container } = chat.view();
    expect(container.scrollTop).toBe(bottom(container));
    expect(mode()).toBe("stickyBottom");
  });
  expect(chat.view().history.messages.slice(-2).map(message => message.id)).toEqual(["msg_9001", "msg_9002"]);
});

test("a downward wheel tick at the end cannot suppress the last update", async () => {
  const latest = snapshot(TOTAL), live = snapshotToUIMessages(latest);
  const chat = await mount({ snapshot: latest, live });
  const { scroll, container } = chat.view();
  scroll.markScrollGesture(container, 60);
  await chat.update({ live: [...live, text("msg_9001", "assistant", "Final line")] });
  expect(mode()).toBe("stickyBottom");
  expect(container.scrollTop).toBe(bottom(container));
});

test("queued bottom adjustments stop when the reader scrolls up", async () => {
  const latest = snapshot(TOTAL), live = snapshotToUIMessages(latest);
  const chat = await mount({ snapshot: latest, live });
  const { scroll, container } = chat.view();
  const target = bottom(container) - 350;
  await act(async () => {
    scroll.scrollToBottom("auto");
    scroll.markScrollGesture(container, -350);
    container.scrollTop = target;
    container.dispatchEvent(new window.Event("scroll"));
  });
  await settle();
  expect(mode()).toBe("manual");
  expect(container.scrollTop).toBe(target);
});
