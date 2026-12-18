import assert from "node:assert/strict";
import { Window } from "happy-dom";
import type { UIMessage } from "ai";
import type { HistoryBatch } from "../../src/react-app/domains/session/surface/history-window";

const window = new Window({ url: "http://localhost" });
const document = window.document;
const highlights = new Map<string, Set<Range>>();
for (const [key, value] of Object.entries({
  window, document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Element: window.Element, Node: window.Node,
  Event: window.Event, KeyboardEvent: window.KeyboardEvent, NodeFilter: window.NodeFilter,
  ResizeObserver: window.ResizeObserver, MutationObserver: window.MutationObserver,
  CSS: { highlights }, Highlight: class extends Set<Range> { constructor(...ranges: Range[]) { super(ranges); } },
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });

const { act, useRef, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionNavigation } = await import("../../src/react-app/domains/session/surface/session-navigation");
const { useSearchNavigation } = await import("../../src/react-app/shell/search-navigation");
const { setLocale } = await import("../../src/i18n");
setLocale("en");
const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
const message = (id: string, text: string, role: UIMessage["role"] = "user"): UIMessage => ({ id, role, parts: [{ type: "text", text }] });
const paymentQuestion = "When is the first payment due?";
const live = [message("p1", "What is the payment schedule?"), message("a1", "A **notice** period. Another notice.", "assistant"), message("p2", paymentQuestion)];
const older = [message("old", "Old notice")];
const calls: string[] = [];
const readPage = async (cursor: string) => { calls.push(cursor); return { messages: older, count: 1 }; };
let jumped = "";
let paused = 0;
const pauseFollow = () => { paused++; };
const jumpToMessage = (id: string) => { jumped = id; return true; };
function Fixture() {
  const container = useRef<HTMLDivElement>(null);
  const [page, showPage] = useState<HistoryBatch>();
  const messages = page?.messages ?? live;
  return <>
    <div ref={container}>{messages.map(item => item.id === "a1"
      ? <div key={item.id} data-source-message-id="a1">
        <div data-message-role="assistant" data-message-id="a1:part:2"><div data-assistant-message-bubble="">A <b>notice</b> period.</div></div>
        <div data-message-role="assistant" data-message-id="a1:part:4"><div data-assistant-message-bubble="">Another notice.</div></div>
      </div>
      : <div key={item.id} data-message-role="user" data-message-id={item.id}><div data-user-message-bubble="">{item.parts[0].text}</div></div>)}</div>
    <SessionNavigation container={container} sessionId="s" workspaceId="w" messages={messages} live={live}
      history={{ readPage, showPage }} ready olderCursor="previous" pauseFollow={pauseFollow} jumpToMessage={jumpToMessage} />
  </>;
}
const key = (key: string, options: { ctrlKey?: boolean; shiftKey?: boolean; metaKey?: boolean } = {}) => act(async () => {
  (document.activeElement ?? document.body).dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
});
const settle = async () => {
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 12)); });
};
async function type(value: string) {
  const input = document.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await settle();
}
const count = () => document.querySelector('[role="status"]')?.textContent;
try {
  await act(async () => root.render(<Fixture />));
  assert.equal(document.querySelectorAll("nav button, [role=navigation] button").length, 2);
  const tick = document.querySelector<HTMLButtonElement>("[role=navigation] button")!;
  const second = document.querySelectorAll<HTMLButtonElement>("[role=navigation] button")[1];
  const prompts = document.querySelectorAll<HTMLElement>('[data-message-role="user"]');
  const transcript = prompts[0].parentElement!;
  transcript.getBoundingClientRect = () => new window.DOMRect(0, 0, 500, 200);
  const visibleTicks = async (firstTop: number, secondTop: number) => {
    prompts[0].getBoundingClientRect = () => new window.DOMRect(0, firstTop, 500, 40);
    prompts[1].getBoundingClientRect = () => new window.DOMRect(0, secondTop, 500, 40);
    await act(async () => {
      transcript.dispatchEvent(new window.Event("scroll"));
      await new Promise(resolve => window.requestAnimationFrame(resolve));
    });
    return [tick, second].map(button => button.hasAttribute("data-in-view"));
  };
  assert.deepEqual(await visibleTicks(-30, 190), [true, true]);
  assert.equal(document.querySelectorAll('[role=navigation] [aria-current="true"]').length, 1);
  assert.equal(document.querySelectorAll('[role=navigation] [tabindex="0"]').length, 1);
  assert.deepEqual(await visibleTicks(-40, 180), [false, true]);
  assert.deepEqual(await visibleTicks(-80, 200), [true, false]); // only a long reply is visible
  assert.deepEqual(await visibleTicks(0, 200), [true, false]);
  // Halfway between prompts both markers should grow equally, even though
  // the lower button owns the pointer and supplies the preview text.
  tick.getBoundingClientRect = () => new window.DOMRect(8, 100, 24, 10);
  await act(async () => {
    second.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, clientY: 110 }));
    await new Promise(resolve => window.requestAnimationFrame(resolve));
  });
  const proximity = (button: HTMLButtonElement) => Number(button.querySelector("span")!.style.getPropertyValue("--proximity"));
  assert.ok(proximity(tick) > 0);
  assert.equal(proximity(tick), proximity(second));
  assert.ok(document.querySelector(".lw-turn-preview")?.textContent?.includes(paymentQuestion));
  await act(async () => {
    second.dispatchEvent(new window.MouseEvent("click", { bubbles: true, clientY: 110, detail: 1 }));
  });
  await settle();
  assert.equal(jumped, "p2");
  assert.ok(document.querySelector(".lw-turn-preview[data-open]"));
  assert.ok(proximity(tick) > 0);
  assert.equal(proximity(tick), proximity(second));
  await act(async () => tick.focus());
  assert.ok(document.querySelector(".lw-turn-preview")?.textContent?.includes("Another notice"));
  await key("ArrowDown");
  assert.equal(document.activeElement, second);
  assert.ok(document.querySelector(".lw-turn-preview")?.textContent?.includes(paymentQuestion));
  await key("ArrowUp");
  await act(async () => tick.click());
  assert.equal(jumped, "p1");
  await settle();
  assert.equal(document.querySelector(".lw-turn-preview[data-open]"), null);
  await key("f", { ctrlKey: true, shiftKey: true });
  assert.equal(document.querySelector("input"), null);
  await key("f", { ctrlKey: true });
  await settle();
  assert.equal(calls.length, 0);
  await type("notice period");
  assert.equal(count(), "1/1");
  assert.equal(highlights.get("lw-chat-active")?.values().next().value?.toString(), "notice period");
  await type("NOTICE");
  assert.equal(count(), "1/3");
  await key("Enter"); await settle();
  assert.equal(count(), "2/3");
  assert.equal(highlights.get("lw-chat-hit")?.size, 1);
  assert.deepEqual(calls, ["previous", "previous"]);
  await key("Enter"); await settle();
  assert.equal(count(), "3/3");
  await key("Enter"); await settle();
  assert.equal(count(), "1/3");
  assert.ok(document.querySelector('[data-message-id="old"]'));
  await key("Enter", { shiftKey: true }); await settle();
  assert.equal(count(), "3/3");
  assert.ok(document.querySelector('[data-message-id="p1"]'));
  await key("Escape");
  assert.equal(highlights.size, 0);
  assert.equal(document.querySelector("input"), null);
  const query = "When is the payment due";
  await act(async () => useSearchNavigation.getState().setTarget({ kind: "sessions", workspaceId: "w", id: "s",
    title: "Test", excerpt: paymentQuestion, query, messageId: "p2", updatedAt: 1 }));
  await settle();
  assert.equal(document.querySelector("input")?.value, query);
  assert.equal(count(), "1/1");
  assert.equal(highlights.get("lw-chat-active")?.values().next().value?.toString(), "When is the first payment due");
  assert.equal(highlights.get("lw-chat-hit")?.size, 0);
  await type("payment");
  assert.equal(count(), "1/2");
  await type(query);
  assert.equal(count(), "0/0");
  await key("Escape");
  await act(async () => useSearchNavigation.getState().setTarget({ kind: "sessions", workspaceId: "w", id: "s",
    title: "Test", excerpt: "Another notice.", query: "notice another", messageId: "a1", updatedAt: 1 }));
  await settle();
  assert.equal(count(), "1/1");
  assert.equal(highlights.get("lw-chat-active")?.values().next().value?.toString(), "Another notice");
  await key("Escape");
  await act(async () => useSearchNavigation.getState().setTarget({ kind: "sessions", workspaceId: "w", id: "s",
    title: "Test", excerpt: "Old notice", query: "notice", messageId: "old", updatedAt: 1 }));
  await settle();
  assert.equal(document.querySelector("input")?.value, "notice");
  assert.equal(count(), "1/3");
  assert.ok(document.querySelector('[data-message-id="old"]'));
  assert.ok(paused > 0);
  await key("Escape");
  await key("f", { metaKey: true }); await settle();
  await type("nothing matches");
  assert.equal(count(), "0/0");
  console.log("Chat navigation passed");
} finally {
  await act(async () => root.unmount());
  await window.happyDOM.close();
}
