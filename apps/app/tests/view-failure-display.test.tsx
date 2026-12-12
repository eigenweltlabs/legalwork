import { beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import type { DynamicToolUIPart } from "ai";
import { MessageListProvider } from "../src/components/chat/message-list-provider";
import { getAssistantRenderGroups } from "../src/components/chat/utils";
import { ViewToolCard } from "../src/react-app/domains/views/view-tool-card";
import { ViewDraftPanel } from "../src/react-app/domains/views/view-panel";
import { syncViewGeneration } from "../src/react-app/domains/views/view-generation-sync";
import { useViewGenerationStore, viewGenerationId, type ViewDraftTab } from "../src/react-app/domains/views/view-generation";
import { usePanelTabStore } from "../src/react-app/domains/session/panel/panel-tab-store";
import { useSessionActivityStore } from "../src/react-app/domains/session/status/session-activity-store";
import type { LegalworkServerClient } from "../src/app/lib/legalwork-server";

// What the engine returns when a model sends the whole dashboard as one JSON string.
const rejected = 'Invalid arguments for tool "view_create":\n- input: Invalid input: expected object, received string\n\nArguments provided:\n{"input":"{\\"version\\":1,\\"title\\":\\"Fristen\\",\\"program\\":\\"root = Stack([head])\\"}"}\nUpdate the arguments and call the tool again.';
const context = { serverUrl: "local", workspaceId: "matter", sessionId: "session" };
const client = { baseUrl: "local" } as LegalworkServerClient;
const call = { type: "dynamic-tool", toolName: "view_create", toolCallId: "call", state: "input-streaming", input: { input: '{"version":1' } } satisfies DynamicToolUIPart;
const failed = { ...call, state: "output-error", errorText: rejected } satisfies DynamicToolUIPart;
const opened: ViewDraftTab[] = [];
const open = (tab: ViewDraftTab) => { opened.push(tab); usePanelTabStore.getState().openTab("workspace:matter", tab); };
const noop = () => {};

const dom = new Window({ url: "http://localhost" });
dom.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node,
  Event: dom.Event, MutationObserver: dom.MutationObserver, getComputedStyle: dom.getComputedStyle.bind(dom), requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

beforeEach(() => {
  opened.length = 0;
  useViewGenerationStore.setState({ entries: {}, savedResults: {} });
  usePanelTabStore.setState({ sessions: {} });
  useSessionActivityStore.setState({ statusesByWorkspaceId: {} });
});

function card(part: DynamicToolUIPart) {
  return renderToStaticMarkup(<MessageListProvider legalworkClient={client} workspaceId="matter" sessionId="session" showThinking={false} developerMode={false}
    onRevertToUserMessage={noop} onForkAtMessage={noop} onEditUserMessage={noop} displaySuggestions={false} providerConnectedCount={1} dispatchAction={noop} setPrompt={noop}>
    <ViewToolCard part={part} />
  </MessageListProvider>);
}
/** The tab reads live stores, which a server render cannot see. */
async function panel() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<ViewDraftPanel client={client} tab={opened[0]} sessionId="workspace:matter" />));
  const text = container.textContent ?? "";
  await act(async () => root.unmount());
  container.remove();
  return text;
}

test("a rejected view call shows one short line in the chat and never the agent's error or arguments", () => {
  const html = card(failed);
  expect(html).toContain("This preview could not be created.");
  expect(html).not.toContain("Invalid arguments");
  expect(html).not.toContain("Fristen");
  expect(html).not.toContain("Creating view");
  const update = card({ ...failed, toolName: "view_update", errorText: "Correct the dashboard program and retry the same tool and target." });
  expect(update).toContain("This change was not applied.");
  expect(update).not.toContain("Correct the dashboard program");
  const refused = card({ ...call, state: "output-available", output: JSON.stringify({ ok: false, code: "invalid_view_program", error: "data Read a named binding with Query(\"data\", {name:\"binding\"})." }) });
  expect(refused).toContain("This preview could not be created.");
  expect(refused).not.toContain("Query(");
});

test("the tab of a rejected attempt says the agent is recreating it while the chat works, then a short failure", async () => {
  await syncViewGeneration(context, call, open);
  expect(opened).toHaveLength(1);
  expect(opened[0].label).toBe("Dashboard");
  await syncViewGeneration(context, failed, open);
  useSessionActivityStore.setState({ statusesByWorkspaceId: { matter: { session: "responding" } } });
  const working = await panel();
  expect(working).toContain("The agent is recreating the preview…");
  expect(working).not.toContain("Invalid arguments");
  useSessionActivityStore.setState({ statusesByWorkspaceId: { matter: { session: "idle" } } });
  const ended = await panel();
  expect(ended).toContain("This preview could not be created.");
  expect(ended).not.toContain("Invalid arguments");
});

test("the agent's retry takes over the failed attempt's tab; another chat keeps its own", async () => {
  await syncViewGeneration(context, call, open);
  await syncViewGeneration(context, failed, open);
  await syncViewGeneration(context, { ...call, toolCallId: "retry", input: { input: { title: "Fristen", program: "root = " } } }, open);
  const retry = viewGenerationId("local", "session", "retry");
  const tabs = () => usePanelTabStore.getState().sessions["workspace:matter"].tabs.map(tab => tab.id);
  expect(opened).toHaveLength(1);
  expect(tabs()).toEqual([retry]);
  expect(usePanelTabStore.getState().sessions["workspace:matter"].panes[0].activeTabId).toBe(retry);

  await syncViewGeneration(context, { ...failed, toolCallId: "retry" }, open);
  await syncViewGeneration({ ...context, sessionId: "other" }, { ...call, toolCallId: "elsewhere" }, open);
  expect(opened).toHaveLength(2);
  expect(tabs()).toEqual([retry, viewGenerationId("local", "other", "elsewhere")]);
});

test("a failed attempt the agent retried disappears; the last failure stays when nothing followed", () => {
  const tool = (toolCallId: string) => ({ type: "dynamic-tool", toolName: "legalwork_task_list", toolCallId, state: "output-available", input: {}, output: "{}" }) satisfies DynamicToolUIPart;
  const refused = { ...call, toolCallId: "second", state: "output-available", output: JSON.stringify({ ok: false, code: "invalid_view_program", error: "Correct the dashboard program." }) } satisfies DynamicToolUIPart;
  const preview = { ...call, toolCallId: "third", state: "output-available", output: { status: "preview", owner: { kind: "workspace", id: "matter" }, input: { version: 1, title: "Fristen", mode: "dashboard", catalog: "legalwork-1", program: 'root = Text("Fristen")', queries: {} } } } satisfies DynamicToolUIPart;
  const kinds = (parts: DynamicToolUIPart[]) => getAssistantRenderGroups(parts, false).map(group => group.kind === "view" ? group.part.toolCallId : group.kind === "tools" ? `tools:${group.parts.length}` : group.kind);
  expect(kinds([tool("a"), tool("b"), failed, tool("c"), refused, preview])).toEqual(["tools:3", "third"]);
  expect(kinds([tool("a"), failed, tool("b"), refused])).toEqual(["tools:2", "second"]);
});
