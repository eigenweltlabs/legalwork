import { describe, expect, test } from "bun:test";
import type { SyncScope } from "@legalwork/types/sync-events";

import { sessionAnnouncer } from "./engine-events.js";

function announcer(directories: Record<string, string> = {}) {
  const announced: Array<SyncScope | undefined> = [];
  let lookups = 0;
  const handle = sessionAnnouncer({
    workspaceOf: async directory => directory.startsWith("/projects/a") ? "ws-a" : undefined,
    directoryOf: async id => { lookups++; return directories[id]; },
    announce: scope => announced.push(scope),
  });
  return { handle, announced, lookups: () => lookups };
}

describe("engine session announcements", () => {
  test("a reconnect asks the windows to re-read once; run state changes are announced with chat, project and state", async () => {
    const { handle, announced } = announcer();
    await handle({ type: "server.connected", data: {} });
    await handle({ type: "session.execution.started", location: { directory: "/projects/a" }, data: { sessionID: "s1" } });
    await handle({ type: "session.status", location: { directory: "/projects/a" }, data: { sessionID: "s1", status: { type: "busy" } } });
    await handle({ type: "session.text.delta", location: { directory: "/projects/a" }, data: { sessionID: "s1", delta: "x" } });
    await handle({ type: "session.status", location: { directory: "/projects/a" }, data: { sessionID: "s1", status: { type: "idle" } } });
    expect(announced).toEqual([
      undefined,
      { kind: "session", sessionId: "s1", workspaceId: "ws-a", status: "busy" },
      // The repeated busy status and the streamed text are not announced.
      { kind: "session", sessionId: "s1", workspaceId: "ws-a", status: "idle" },
    ]);
  });

  test("the project of an event without a location is looked up once per chat", async () => {
    const { handle, announced, lookups } = announcer({ s2: "/projects/a/sub" });
    await handle({ type: "session.created", data: { sessionID: "s2" } });
    await handle({ type: "session.renamed", data: { sessionID: "s2", title: "t" } });
    await handle({ type: "session.deleted", data: { sessionID: "s3" } });
    expect(lookups()).toBe(2);
    expect(announced).toEqual([
      { kind: "session", sessionId: "s2", workspaceId: "ws-a" },
      { kind: "session", sessionId: "s2", workspaceId: "ws-a" },
      { kind: "session", sessionId: "s3" },
    ]);
  });
});
