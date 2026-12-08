import { expect, test } from "bun:test";
import type { ManagedEngineSettings } from "../managed-engine-settings.js";
import { registerManagedFolderPermissions } from "./managed-folder-permissions.js";
import { nativePluginTestRuntime } from "./native-plugin-test-support.js";

test("native approvals are inherited live by nested helpers, with denials and unrelated chats preserved", async () => {
  const runtime = nativePluginTestRuntime("/fixture/matter");
  const settings: ManagedEngineSettings = { id: "matter", directory: "/fixture/matter", configuration: { permissions: [{ action: "fixture.review", resource: "*", effect: "ask" }] },
    sharedConfiguration: {}, projectPermissionApprovals: [], providerActivation: {} };
  runtime.sessions.set("parent", {});
  runtime.sessions.set("child", { parentID: "parent" });
  runtime.sessions.set("nested", { parentID: "child" });
  const hook = await registerManagedFolderPermissions(runtime.ctx, async () => settings);
  const evaluate = async (sessionID: string, resource = "same-document.pdf", effect: "allow" | "ask" | "deny" = "ask") => {
    const event = { sessionID, action: "fixture.review", resources: [resource], effect };
    await runtime.hook("permission", "evaluate", event);
    return event.effect;
  };
  try {
    expect(await evaluate("nested")).toBe("ask");
    runtime.sessions.set("parent", { permissions: [{ action: "fixture.review", resource: "same-document.pdf", effect: "allow" }] });
    expect(await evaluate("nested")).toBe("allow");
    expect(await evaluate("unrelated")).toBe("ask");
    expect(await evaluate("nested", "other-document.pdf")).toBe("ask");
    expect(await evaluate("nested", "same-document.pdf", "deny")).toBe("deny");
    runtime.sessions.set("child", { parentID: "parent", permissions: [{ action: "fixture.review", resource: "*", effect: "deny" }] });
    expect(await evaluate("nested")).toBe("deny");
    runtime.sessions.set("child", { parentID: "parent" });
    runtime.sessions.set("parent", {});
    expect(await evaluate("nested")).toBe("ask");
  } finally { await hook.dispose(); await runtime.close(); }
});

test("nothing is allowed while the project's agents are missing", async () => {
  const runtime = nativePluginTestRuntime("/fixture/matter");
  const settings: ManagedEngineSettings = { id: "matter", directory: "/fixture/matter", configuration: { permissions: [{ action: "fixture.review", resource: "*", effect: "ask" }] },
    sharedConfiguration: {}, projectPermissionApprovals: [], providerActivation: {} };
  runtime.sessions.set("chat", { permissions: [{ action: "fixture.review", resource: "document.pdf", effect: "allow" }] });
  let closed: string | undefined = "The project is closed.";
  const hook = await registerManagedFolderPermissions(runtime.ctx, async () => settings, () => closed);
  const evaluate = async (effect: "allow" | "ask") => {
    const event: { sessionID: string; action: string; resources: string[]; effect: "allow" | "ask" | "deny"; message?: string } = { sessionID: "chat", action: "fixture.review", resources: ["document.pdf"], effect };
    await runtime.hook("permission", "evaluate", event);
    return [event.effect, event.message];
  };
  try {
    // Also what the engine's stock agent allows by itself, and what the chat was allowed before.
    expect(await evaluate("allow")).toEqual(["deny", "The project is closed."]);
    expect(await evaluate("ask")).toEqual(["deny", "The project is closed."]);
    closed = undefined;
    expect(await evaluate("ask")).toEqual(["allow", undefined]);
  } finally { await hook.dispose(); await runtime.close(); }
});
