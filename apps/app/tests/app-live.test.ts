import { describe, expect, test } from "bun:test";
import { APP_BRIDGE, type AppBridgeAsk } from "@legalwork/types/apps";

import { addLiveApp, createAppAsker, liveApp, liveApps, whenLive, type LiveApp } from "../src/react-app/domains/apps/app-live";

const app = (appId: string, workspaceId: string, version = "1.0.0"): LiveApp => ({ appId, name: appId, version, draft: false, workspaceId, ask: async () => null });

describe("the apps running in a project", () => {
  test("are found by project, the newest mount of an app first, and gone once their frame is", () => {
    const stopOld = addLiveApp(app("intake", "ws_1", "1.0.0"));
    const stopNew = addLiveApp(app("intake", "ws_1", "1.1.0"));
    const stopOther = addLiveApp(app("deadlines", "ws_2"));
    expect(liveApps("ws_1").map((each) => each.version)).toEqual(["1.0.0", "1.1.0"]);
    expect(liveApp("ws_1", "intake")?.version).toBe("1.1.0");
    expect(liveApp("ws_1", "deadlines")).toBeNull();
    stopNew();
    expect(liveApp("ws_1", "intake")?.version).toBe("1.0.0");
    stopOld();
    stopOther();
    expect([liveApps("ws_1"), liveApps("ws_2")]).toEqual([[], []]);
  });

  test("an app that is just being opened is waited for, and not for ever", async () => {
    const coming = whenLive("ws_1", "intake", 1_000);
    const stop = addLiveApp(app("intake", "ws_1"));
    expect((await coming)?.appId).toBe("intake");
    stop();
    expect(await whenLive("ws_1", "intake", 20)).toBeNull();
    const cancelled = new AbortController();
    const waiting = whenLive("ws_1", "intake", 10_000, cancelled.signal);
    cancelled.abort();
    expect(await waiting).toBeNull();
  });
});

describe("questions to an app's frame", () => {
  test("go out numbered and are answered under their number", async () => {
    const posted: AppBridgeAsk[] = [];
    const asker = createAppAsker((message) => posted.push(message));
    const view = asker.ask("agent.view", {});
    const use = asker.ask("agent.use", { set: { Name: "Acme" } });
    expect(posted).toEqual([
      { lw: APP_BRIDGE, ask: 1, method: "agent.view", params: {} },
      { lw: APP_BRIDGE, ask: 2, method: "agent.use", params: { set: { Name: "Acme" } } },
    ]);
    // The second is answered first.
    expect(asker.receive({ lw: APP_BRIDGE, answer: 2, ok: false, error: "The field is read-only right now." })).toBe(true);
    expect(asker.receive({ lw: APP_BRIDGE, answer: 1, ok: true, result: { outline: "# Intake" } })).toBe(true);
    expect(await view).toEqual({ outline: "# Intake" });
    await expect(use).rejects.toThrow("read-only");
  });

  test("anything else a frame posts is not an answer, and an answer to nothing is dropped", () => {
    const asker = createAppAsker(() => undefined);
    expect(asker.receive({ lw: APP_BRIDGE, id: 1, method: "db.list", params: { objectId: "matters", archived: false } })).toBe(false);
    expect(asker.receive({ lw: APP_BRIDGE, notice: "ready" })).toBe(false);
    expect(asker.receive({ lw: APP_BRIDGE, answer: 1, ok: true })).toBe(false);
    expect(asker.receive({ lw: APP_BRIDGE, answer: 7, ok: true, result: null })).toBe(true);
  });

  test("a frame that does not answer, or is closed, ends the question", async () => {
    const slow = createAppAsker(() => undefined, 20);
    await expect(slow.ask("agent.view", {})).rejects.toThrow("did not answer in time");
    const closing = createAppAsker(() => undefined);
    const open = closing.ask("agent.view", {});
    closing.dispose();
    await expect(open).rejects.toThrow("was closed");
  });
});
