import { afterAll, afterEach, expect, test } from "bun:test";
import type { UIMessage } from "ai";
import { Window } from "happy-dom";
import type { ThreadStatus } from "../src/lib/messages";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, DOMParser: window.DOMParser,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,
  getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
});
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { MemoryRouter } = await import("react-router-dom");
const { MessageList } = await import("../src/components/chat/message-list");
const { MessageListProvider } = await import("../src/components/chat/message-list-provider");
const { createSessionErrorUIMessage } = await import("../src/react-app/domains/session/sync/usechat-adapter");

const read = {
  type: "dynamic-tool", toolName: "read", toolCallId: "read-1",
  state: "output-available", input: { path: "example.pdf" }, output: "Document text",
} satisfies UIMessage["parts"][number];
const work: UIMessage[] = [
  { id: "intro", role: "assistant", parts: [{ type: "text", text: "Checking the PDF." }], metadata: { opencode: { created: 1_000 } } },
  { id: "read", role: "assistant", parts: [read] },
  { id: "update", role: "assistant", parts: [{ type: "text", text: "Checking the totals." }, { ...read, toolCallId: "read-2" }] },
  { id: "answer", role: "assistant", parts: [{ type: "text", text: "The totals match." }], metadata: { opencode: { created: 80_000, completedAt: 85_000 } } },
];

const noop = () => {};
const container = document.body.appendChild(document.createElement("div"));
const client = new QueryClient();
const root = createRoot(container);
async function render(messages: UIMessage[], status: ThreadStatus) {
  await act(async () => root.render(
    <QueryClientProvider client={client}><MemoryRouter>
      <MessageListProvider workspaceId="test" sessionId="chat" showThinking={false} developerMode={false}
        displaySuggestions={false} providerConnectedCount={1} dispatchAction={noop} setPrompt={noop}
        onRevertToUserMessage={noop} onForkAtMessage={noop} onEditUserMessage={noop}>
        <MessageList messages={messages} status={status} />
      </MessageListProvider>
    </MemoryRouter></QueryClientProvider>,
  ));
}

afterEach(async () => {
  await act(async () => root.render(null));
  client.clear();
});
afterAll(async () => {
  await act(async () => root.unmount());
  await window.happyDOM.close();
});

test("opening completed work leaves tool groups closed and remembers independent choices", async () => {
  await render(work, "streaming");
  expect(container.querySelector("[data-turn-work]")).toBeNull();
  expect(container.textContent).toContain("Checking the totals.");
  await render(work, "ready");
  expect(container.querySelectorAll("[data-turn-work]")).toHaveLength(1);
  const outer = container.querySelector<HTMLButtonElement>("[data-turn-work]")!;
  expect(outer.getAttribute("aria-label")).toBe("Worked for 1m 24s");
  expect(outer.getAttribute("aria-expanded")).toBe("false");
  expect(container.textContent).not.toContain("Checking the");
  expect(container.querySelector("[data-tool-run-status]")).toBeNull();
  expect(container.textContent).toContain("The totals match.");

  const groups = () => [...container.querySelectorAll<HTMLButtonElement>("[data-tool-run-status]")];
  const expanded = () => groups().map(button => button.getAttribute("aria-expanded"));
  await act(async () => outer.click());
  expect(container.textContent).toContain("Checking the totals.");
  expect(expanded()).toEqual(["false", "false"]);
  await act(async () => groups()[0]!.click());
  expect(expanded()).toEqual(["true", "false"]);
  expect(container.textContent).not.toContain("Document text");
  await act(async () => outer.click());
  expect(outer.getAttribute("aria-expanded")).toBe("false");
  expect(groups()[0]!.closest("[hidden]")).not.toBeNull();
  await act(async () => outer.click());
  expect(groups()[0]!.closest("[hidden]")).toBeNull();
  expect(expanded()).toEqual(["true", "false"]);
  const copy = container.querySelectorAll<HTMLButtonElement>('[aria-label="Copy message"]');
  expect(copy).toHaveLength(1);
  await act(async () => copy[0]!.click());
  expect(await navigator.clipboard.readText()).toBe("The totals match.");
  await render([...work, { id: "next", role: "user", parts: [{ type: "text", text: "Check another file" }] }], "streaming");
  expect(container.textContent).toContain("Worked for 1m 24s");
});

test("splits a single message at its last tool and never invents elapsed time", async () => {
  await render([{ id: "combined", role: "assistant", parts: work.flatMap(item => item.parts) }], "ready");
  expect(container.querySelector("[data-turn-work]")?.getAttribute("aria-label")).toBe("Work details");
  expect(container.textContent).not.toContain("Checking the");
  expect(container.textContent).toContain("The totals match.");
  await render(work.slice(-1), "ready");
  expect(container.querySelector("[data-turn-work]")).toBeNull();
});

test.each(["submitted", "retrying"] satisfies ThreadStatus[])("leaves progress visible while %s", async status => {
  await render(work, status);
  expect(container.querySelector("[data-turn-work]")).toBeNull();
  expect(container.textContent).toContain("Checking the totals.");
  expect(container.querySelector("[data-tool-run-status]")).not.toBeNull();
});

test("stopped runs, pending tools and turns missing the final reply stay visible", async () => {
  const pending: UIMessage = { id: "running", role: "assistant", parts: [
    { type: "dynamic-tool", toolName: "question", toolCallId: "q", state: "input-available", input: {} },
  ] };
  for (const turn of [
    work.slice(0, -1), [pending, ...work],
    [...work, createSessionErrorUIMessage("answer", "Stopped", { stopped: true })],
  ]) {
    await render(turn, "ready");
    expect(container.querySelector("[data-turn-work]")).toBeNull();
    expect(container.textContent).toContain("Checking the PDF.");
  }
});
