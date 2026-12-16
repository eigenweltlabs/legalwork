import { describe, expect, test } from "bun:test";
import { serverSentEvents, syncPokeOf, type SyncPoke } from "@legalwork/types/sync-events";

import { announceSyncChange, isSyncStreamOpen, onSyncStreamClosed, syncEventStream } from "./app-sync-events.js";
import type { ServerConfig } from "./types.js";
import { notifySandboxSettingsChange, SANDBOX_DEFAULT_ID, sandboxSessionId } from "./agent-sandbox/settings.js";

function configAt(configPath: string): ServerConfig {
  return { configPath } as ServerConfig;
}

/** Open a window's stream and collect its events. */
function listen(config: ServerConfig) {
  const window = new AbortController();
  const events: SyncPoke[] = [];
  const raw: SyncPoke[] = [];
  const body = syncEventStream(config, window.signal).body;
  if (!body) throw new Error("no body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const feed = serverSentEvents((data) => {
    const poke = syncPokeOf(data);
    if (!poke) return;
    raw.push(poke);
    // Most tests compare what changed; revision and stream id have their own test.
    const { rev: _rev, connection: _connection, ...changed } = poke;
    events.push(changed);
  });
  const ended = (async () => {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      feed(decoder.decode(chunk.value, { stream: true }));
    }
  })();
  return { events, raw, close: () => window.abort(), ended };
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("app sync events", () => {
  test("sandbox changes notify windows even when they do not originate in an HTTP request", async () => {
    const config = configAt("/tmp/app-sync-events-sandbox.json");
    const stream = listen(config);
    try {
      await notifySandboxSettingsChange(config, SANDBOX_DEFAULT_ID);
      await settle(400);
      expect(stream.events).toEqual([{ resync: true, metadata: true }, { sandbox: true }]);
      await notifySandboxSettingsChange(config, sandboxSessionId("project", "chat"));
      await settle(400);
      expect(stream.events.at(-1)).toEqual({ sandbox: true });
      expect(stream.events).toHaveLength(3);
    } finally { stream.close(); await stream.ended; }
  });

  test("a window hears a resync first, then changes, close together as one", async () => {
    const config = configAt("/tmp/app-sync-events-a.json");
    const stream = listen(config);
    await settle(10);
    expect(stream.events).toEqual([{ resync: true, metadata: true }]);

    announceSyncChange(config, "projects");
    announceSyncChange(config, "tasks");
    announceSyncChange(config, "projects");
    await settle(400);
    expect(stream.events).toEqual([{ resync: true, metadata: true }, { projects: true, tasks: true }]);

    announceSyncChange(config, "tasks");
    await settle(400);
    expect(stream.events.at(-1)).toEqual({ tasks: true });
    stream.close();
    await stream.ended;
  });

  test("only the windows of the same server hear it, and a closed one no more", async () => {
    const mine = configAt("/tmp/app-sync-events-b.json");
    const other = listen(configAt("/tmp/app-sync-events-c.json"));
    const closed = listen(mine);
    const open = listen(mine);
    await settle(10);
    closed.close();
    await closed.ended;

    announceSyncChange(mine, "tasks");
    await settle(400);
    expect(open.events).toEqual([{ resync: true, metadata: true }, { tasks: true }]);
    expect(closed.events).toEqual([{ resync: true, metadata: true }]);
    expect(other.events).toEqual([{ resync: true, metadata: true }]);
    open.close();
    other.close();
    await Promise.all([open.ended, other.ended]);
  });

  test("events carry a growing revision, the stream id on resync, and the scope of what changed", async () => {
    const config = configAt("/tmp/app-sync-events-scoped.json");
    const stream = listen(config);
    await settle(10);
    const connection = stream.raw[0]?.connection;
    expect(typeof connection).toBe("string");
    expect(isSyncStreamOpen(connection ?? "")).toBe(true);

    announceSyncChange(config, "sessions", { kind: "session", workspaceId: "w", sessionId: "s1", status: "idle" });
    announceSyncChange(config, "sessions", { kind: "session", workspaceId: "w", sessionId: "s2", status: "busy" });
    announceSyncChange(config, "sessions", { kind: "session", workspaceId: "w", sessionId: "s1", status: "idle" });
    announceSyncChange(config, "files", { kind: "files", workspaceId: "w", path: "a" });
    await settle(400);
    expect(stream.events.at(-1)).toEqual({ sessions: true, files: true, scopes: [
      { kind: "session", workspaceId: "w", sessionId: "s1", status: "idle" },
      { kind: "session", workspaceId: "w", sessionId: "s2", status: "busy" },
      { kind: "files", workspaceId: "w", path: "a" },
    ] });

    // One unscoped announcement of a kind in the batch: the kind goes without scopes (anything may have changed).
    announceSyncChange(config, "sessions", { kind: "session", sessionId: "s3" });
    announceSyncChange(config, "sessions");
    announceSyncChange(config, "files", { kind: "files", workspaceId: "w", path: "" });
    await settle(400);
    expect(stream.events.at(-1)).toEqual({ sessions: true, files: true, scopes: [{ kind: "files", workspaceId: "w", path: "" }] });

    const revisions = stream.raw.map(poke => poke.rev ?? -1);
    expect(revisions).toEqual([...revisions].sort((a, b) => a - b));
    expect(new Set(revisions).size).toBe(revisions.length);

    const closed: string[] = [];
    const stop = onSyncStreamClosed(id => closed.push(id));
    stream.close();
    await stream.ended;
    stop();
    expect(closed).toEqual([connection ?? ""]);
    expect(isSyncStreamOpen(connection ?? "")).toBe(false);
  });
});
