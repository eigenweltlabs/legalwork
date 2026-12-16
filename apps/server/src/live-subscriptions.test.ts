import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverSentEvents, syncPokeOf, type SyncPoke } from "@legalwork/types/sync-events";

import { syncEventStream } from "./app-sync-events.js";
import { changedFolder, changeLiveSubscriptions, liveWatchCount } from "./live-subscriptions.js";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function listen(config: ServerConfig) {
  const window = new AbortController();
  const events: SyncPoke[] = [];
  const body = syncEventStream(config, window.signal).body;
  if (!body) throw new Error("no body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const feed = serverSentEvents(data => { const poke = syncPokeOf(data); if (poke) events.push(poke); });
  const ended = (async () => { for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) feed(decoder.decode(chunk.value, { stream: true })); })();
  return { events, close: () => window.abort(), ended };
}

describe("live subscriptions", () => {
  test("a changed entry is announced with its folder; hidden folders are not", () => {
    expect(changedFolder("Contracts/draft.docx")).toBe("Contracts");
    expect(changedFolder("draft.docx")).toBe("");
    expect(changedFolder("Contracts\\2026\\a.pdf")).toBe("Contracts/2026");
    expect(changedFolder(".git/index")).toBeNull();
    expect(changedFolder("Contracts/.~lock.a.docx#")).toBeNull();
  });

  test("a watched project's file change reaches the window with its folder, and the watch ends with the stream", async () => {
    const root = await mkdtemp(join(tmpdir(), "live-subscriptions-"));
    const config = backOfficeTestConfig(root);
    const workspace: WorkspaceInfo = { id: "ws", path: root, name: "PERF-live", preset: "general", workspaceType: "local" };
    await mkdir(join(root, "Contracts"));
    const stream = listen(config);
    try {
      await settle(20);
      const connection = stream.events[0]?.connection ?? "";
      const options = { config, resolveWorkspace: async () => workspace, wikiRoot: async () => root };
      await expect(changeLiveSubscriptions(options, { connection: "closed", add: [{ id: "x", kind: "files", workspaceId: "ws" }] })).rejects.toThrow();
      const answer = await changeLiveSubscriptions(options, { connection, add: [{ id: "a", kind: "files", workspaceId: "ws" }, { id: "b", kind: "files", workspaceId: "ws" }] });
      expect(answer.watching).toEqual({ a: true, b: true });
      // Two screens on the same project share one watcher.
      expect(liveWatchCount(config)).toBe(1);
      await settle(100);
      await writeFile(join(root, "Contracts", "PERF-new.txt"), "x");
      await settle(1_000);
      const files = stream.events.filter(poke => poke.files);
      expect(files.length).toBeGreaterThan(0);
      expect(files.flatMap(poke => poke.scopes ?? [])).toContainEqual({ kind: "files", workspaceId: "ws", path: "Contracts" });

      await changeLiveSubscriptions(options, { connection, remove: ["a"] });
      expect(liveWatchCount(config)).toBe(1);
      stream.close();
      await stream.ended;
      expect(liveWatchCount(config)).toBe(0);
    } finally {
      stream.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
