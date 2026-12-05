import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSessionInbox } from "./session-inbox.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

test("one inbox read returns each project's own unarchived chats with their last answer", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-inbox-")));
  const previous = process.env.OPENCODE_DB;
  cleanups.push(async () => { if (previous === undefined) delete process.env.OPENCODE_DB; else process.env.OPENCODE_DB = previous; await rm(root, { recursive: true, force: true }); });
  process.env.OPENCODE_DB = join(root, "engine.db");
  const stored = (path: string) => process.platform === "win32" ? path.replaceAll("\\", "/") : path;
  const workspaces: WorkspaceInfo[] = await Promise.all(["a", "b", "c"].map(async name => {
    const path = join(root, name); await mkdir(path);
    return { id: `ws_${name}`, name, path, preset: "starter", workspaceType: "local" };
  }));
  const db = new Database(process.env.OPENCODE_DB);
  db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER, time_archived INTEGER)");
  db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT, time_created INTEGER)");
  const insert = db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)");
  insert.run("ses_a1", stored(workspaces[0]!.path), 10, null);
  insert.run("ses_a2", stored(workspaces[0]!.path), 11, 5);
  insert.run("ses_b1", stored(workspaces[1]!.path), 12, 0);
  insert.run("ses_x", stored(join(root, "unregistered")), 13, null);
  db.run("INSERT INTO session_message VALUES ('m1', 'ses_b1', 'assistant', ?, 1)", [JSON.stringify({ time: { completed: 42 } })]);
  db.close();
  const config: ServerConfig = { configPath: join(root, "server.json"), host: "127.0.0.1", port: 0, token: "fixture", hostToken: "host-fixture", approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [], workspaces, authorizedRoots: [root], readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false };
  const inbox = await readSessionInbox(config, workspaces, [{ workspaceId: "ws_c", sessionId: "ses_new", updatedAt: Date.now(), assistantAt: 0 }]);
  expect(inbox.map(entry => [entry.workspaceId, entry.sessionId, entry.assistantAt])).toEqual([
    ["ws_a", "ses_a1", 0], ["ws_b", "ses_b1", 42], ["ws_c", "ses_new", 0],
  ]);
});
