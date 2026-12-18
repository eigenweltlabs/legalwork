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
const { EmailDraftSchema } = await import("@legalwork/types/email-draft");
const { CalendarEventDraftSchema } = await import("@legalwork/types/calendar-event-draft");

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

const draft = { id: "b26d21f3-85ad-4c9f-a6ec-5249b2da280a", workspaceId: "test",
  revision: "e24143f1-b8b9-4a44-a497-8a3f2b3772b7", path: ".legalwork/draft", updatedAt: 1 };
const mail = EmailDraftSchema.parse({ ...draft, to: "example@example.org", subject: "Draft subject",
  connectorTarget: { connectorId: "gmail", connectionId: "test-account" } });
const event = CalendarEventDraftSchema.parse({ ...draft, title: "Test meeting", sequence: 0,
  start: "2026-10-14", end: "2026-10-15", startInstant: "2026-10-14T00:00:00Z", endInstant: "2026-10-15T00:00:00Z",
  connectorTarget: { connectorId: "outlook-calendar", connectionId: "test-account", calendarId: "primary" } });
const gmail = { ...read, toolName: "legalwork_extension_call", toolCallId: "gmail",
  input: { extensionId: "gmail", action: "create_draft" }, output: { result: { draft: mail } } };

test("keeps live draft controls mounted through completion and expanding work, even in a mixed tool run", async () => {
  client.setQueryData(["email-draft", undefined, "test", mail.id], { draft: mail });
  client.setQueryData(["calendar-event-draft", undefined, "test", event.id], { draft: event });
  const messages: UIMessage[] = [work[0], { id: "drafts", role: "assistant", parts: [
    read, gmail, { ...read, toolName: "legalwork_calendar_event_draft", toolCallId: "calendar", output: { draft: event } },
    { ...read, toolCallId: "read-more" }, { type: "text", text: "Drafts are ready." },
  ] }];
  await render(messages, "streaming");
  const options = container.querySelector<HTMLButtonElement>('[aria-label="Email options"]')!;
  await act(async () => options.click());
  await render(messages, "ready");
  const outer = container.querySelector<HTMLButtonElement>("[data-turn-work]")!;
  expect(outer.getAttribute("aria-expanded")).toBe("false");
  expect(container.textContent).not.toContain("Checking the PDF");
  expect(container.querySelector("[data-tool-run-status]")).toBeNull();
  for (const expanded of [false, true, false]) {
    if (expanded !== (outer.getAttribute("aria-expanded") === "true")) await act(async () => outer.click());
    expect(container.querySelector('[aria-label="Email options"]')).toBe(options);
    expect(options.closest("[hidden]")).toBeNull();
    expect(options.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent?.match(/Save draft in Gmail/g)).toHaveLength(1);
    expect(container.textContent?.match(/Add to Outlook Calendar/g)).toHaveLength(1);
    expect(container.textContent).toContain("Drafts are ready.");
    if (expanded) expect(container.querySelectorAll("[data-tool-run-status]")).toHaveLength(2);
  }
});

test("a card alone with an answer needs no empty work section, including on a history load", async () => {
  client.setQueryData(["email-draft", undefined, "test", mail.id], { draft: mail });
  await render([{ id: "mail", role: "assistant", parts: [gmail] }, work[3]], "ready");
  expect(container.querySelector("[data-turn-work]")).toBeNull();
  expect(container.textContent).toContain("Save draft in Gmail");
});

test("shows widget failures, download buttons and tool failure indicators without opening work", async () => {
  await render([work[0], { id: "results", role: "assistant", parts: [
    { ...gmail, state: "output-error", errorText: "Draft failed" },
    { ...read, toolCallId: "download", toolName: "legalmemory_download_document",
      output: { filename: "Example.docx", download_url: "https://example.org/api/downloads/Ab3-_x9y8Z7w6V5u4T3s2R1q/Example.docx" } },
    { ...read, state: "output-error", errorText: "Sensitive diagnostics" },
    { ...read, toolCallId: "denied", state: "output-error", errorText: "The user rejected permission to use this specific tool call" },
  ] }, work[3]], "ready");
  expect(container.textContent).toContain("Could not create the email draft.");
  expect(container.textContent).toContain("Example.docx");
  expect(container.textContent).toContain("Permission denied");
  expect(container.textContent).toContain("1 failed action");
  expect(container.textContent).not.toContain("Sensitive diagnostics");
});

test("keeps an explicit LegalMemory graph visible without duplicating the automatic matter graph", async () => {
  const graph = { root_document: { document_id: "root", title: "Test matter" },
    related_documents: [{ document_id: "other", title: "Linked document" }] };
  const { parseLegalMemoryGraph } = await import("../src/lib/legalmemory-graph");
  client.setQueryData(["legalmemory-graph", "test", "root"], parseLegalMemoryGraph(graph));
  await render([work[0], work[1], { id: "graph", role: "assistant", parts: [
    { ...read, toolName: "legalmemory_find_related_documents", toolCallId: "graph", output: graph },
  ] }, work[3]], "ready");
  expect(container.textContent?.match(/Matter graph · Test matter/g)).toHaveLength(1);
  expect(container.textContent).toContain("Sources");
  await act(async () => container.querySelector<HTMLButtonElement>("[data-turn-work]")!.click());
  expect(container.textContent?.match(/Matter graph · Test matter/g)).toHaveLength(1);
});

test("keeps attachments outside progress and identifies failures caught inside execute", async () => {
  const messages: UIMessage[] = [
    { ...work[0], parts: [...work[0].parts, { type: "file", filename: "Result.pdf", mediaType: "application/pdf", url: "Result.pdf" }] },
    { id: "batch", role: "assistant", parts: [{ ...read, toolName: "execute",
      callProviderMetadata: { opencode: { failedTools: ["read", "write"] } } }] },
    work[3],
  ];
  await render(messages, "ready");
  expect(container.textContent).toContain("Result.pdf");
  expect(container.textContent).not.toContain("Checking the PDF");
  const outer = container.querySelector<HTMLButtonElement>("[data-turn-work]")!;
  expect(outer.getAttribute("aria-label")).toContain("2 failed actions");
  await act(async () => outer.click());
  expect(container.textContent?.match(/Result\.pdf/g)).toHaveLength(1);
  await act(async () => container.querySelector<HTMLButtonElement>("[data-tool-run-status]")!.click());
  expect(container.textContent).toContain("· Failed");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Copy message"]')!.click());
  expect(await navigator.clipboard.readText()).toBe("The totals match.");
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
    [...work, createSessionErrorUIMessage("answer", "Connection failed")],
    [...work, createSessionErrorUIMessage("answer", "Stopped", { stopped: true })],
  ]) {
    await render(turn, "ready");
    expect(container.querySelector("[data-turn-work]")).toBeNull();
    expect(container.textContent).toContain("Checking the PDF.");
  }
});
