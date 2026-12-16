/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { LauncherAction } from "@legalwork/types/desktop-ipc";

const browser = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: browser, document: browser.document, navigator: browser.navigator,
  HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { act, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { HashRouter } = await import("react-router-dom");
const { useLauncherHandoff } = await import("../src/react-app/launcher/use-launcher-handoff");
const { useComposerStateStore } = await import("../src/react-app/domains/session/surface/composer-state-store");

async function receive(action: LauncherAction, server = "local") {
  const calls: string[] = [];
  const id = crypto.randomUUID();
  browser.location.hash = "/home?launcher=" + id;
  Object.assign(browser, {
    __LEGALWORK_ELECTRON__: {
      invokeDesktop: async (method: string, request: string) => {
        calls.push(method);
        expect(request).toBe(id);
        return { server, action };
      },
    },
  });
  function Shell() {
    useLauncherHandoff({
      server: "local", ready: true,
      openResult: result => calls.push(result.id),
      openAssistant: async () => { calls.push("assistant"); return "today"; },
    });
    return null;
  }
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<StrictMode><HashRouter><Shell /></HashRouter></StrictMode>));
    await act(async () => { await Bun.sleep(15); });
    return calls;
  } finally {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(browser, "__LEGALWORK_ELECTRON__");
  }
}

test("a question becomes one unsent draft and an existing draft is preserved", async () => {
  useComposerStateStore.setState({ sessions: {}, queuedDrafts: {} });
  expect(await receive({ kind: "assistant", question: "First question" })).toEqual(["launcherTake", "assistant"]);
  expect(useComposerStateStore.getState().sessions.today.draft).toBe("First question");
  expect(await receive({ kind: "assistant", question: "Second question" })).toEqual(["launcherTake", "assistant"]);
  expect(useComposerStateStore.getState().sessions.today.draft).toBe("First question");
  expect(useComposerStateStore.getState().queuedDrafts).toEqual({});
});

test("navigation drops a stale server and forwards a matching file to existing search navigation", async () => {
  const result: LauncherAction = { kind: "result", result: { id: "file", kind: "files", workspaceId: "p", title: "Test", excerpt: "", updatedAt: 0 } };
  expect(await receive(result, "stale")).toEqual(["launcherTake"]);
  expect(await receive(result)).toEqual(["launcherTake", "file"]);
  expect(await receive({ kind: "recording", id: "a b" })).toEqual(["launcherTake"]);
  expect(browser.location.hash).toBe("#/recorder?recording=a%20b");
});
