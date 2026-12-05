import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { SessionInboxEntry } from "@legalwork/types/scheduled-tasks";
import type { ServerConfig, WorkspaceInfo } from "./types.js";
import { localSessionDatabasePath } from "./content-search.js";
import { openSqliteReadonly } from "./managed-opencode-db.js";
import { cachedCanonicalPath } from "./canonical-path-cache.js";

/** Read metadata, not transcripts. This also recovers activity missed while the UI was closed. */
export async function readSessionInbox(
  config: ServerConfig,
  workspaces: WorkspaceInfo[],
  automated: SessionInboxEntry[],
  signal?: AbortSignal,
): Promise<SessionInboxEntry[]> {
  const allowed = new Set(workspaces.map((workspace) => workspace.id));
  const automation = new Map(
    automated
      .filter((entry) => allowed.has(entry.workspaceId))
      .map((entry) => [entry.sessionId, entry]),
  );
  const path = localSessionDatabasePath(config);
  if (!existsSync(path)) return [...automation.values()];
  const db = await openSqliteReadonly(path);
  try {
    const stored = (path: string) =>
      process.platform === "win32" ? path.replaceAll("\\", "/") : path;
    // One query for all projects; canonical roots come from a short-lived cache.
    const roots = await Promise.all(workspaces.map(async (workspace) => {
      const root = workspace.opencode?.directory || workspace.directory || workspace.path;
      const canonical = await cachedCanonicalPath("real", root, (path) => realpath(path).catch(() => resolve(path)));
      return { workspace, directories: [...new Set([stored(root), stored(canonical)])] };
    }));
    signal?.throwIfAborted();
    const byDirectory = new Map<string, Array<Record<string, unknown>>>();
    const rows = db.all(
      `SELECT s.id, s.directory, s.time_updated,
      (SELECT MAX(COALESCE(json_extract(m.data, '$.time.completed'), m.time_created)) FROM session_message m
        WHERE m.session_id = s.id AND m.type='assistant') AS assistant_at
      FROM session_v2 s WHERE s.directory IN (SELECT value FROM json_each(?)) AND (s.time_archived IS NULL OR s.time_archived = 0)`,
      [JSON.stringify([...new Set(roots.flatMap((item) => item.directories))])],
    );
    for (const row of rows) {
      const list = byDirectory.get(String(row.directory)) ?? [];
      list.push(row);
      byDirectory.set(String(row.directory), list);
    }
    const sessions: SessionInboxEntry[] = [];
    for (const { workspace, directories } of roots) {
      for (const row of directories.flatMap((directory) => byDirectory.get(directory) ?? [])) {
        const sessionId = String(row.id);
        const run = automation.get(sessionId);
        sessions.push({
          workspaceId: workspace.id,
          sessionId,
          updatedAt: Number(row.time_updated),
          assistantAt: Number(row.assistant_at ?? 0),
          ...(run ? { automation: run.automation } : {}),
        });
        automation.delete(sessionId);
      }
    }
    // Delivery may have just created a chat before the engine commits its metadata.
    // Older missing/archived chats must not be resurrected by an automation record.
    return [
      ...sessions,
      ...[...automation.values()].filter((entry) => {
        // Existing native chats outside the allowed location (including archived
        // chats) cannot be revived by a recent automation record. Only a truly
        // not-yet-committed session receives the existing delivery grace period.
        if (
          db.all("SELECT id FROM session_v2 WHERE id=?", [entry.sessionId])
            .length
        )
          return false;
        return Date.now() - entry.updatedAt < 30_000;
      }),
    ];
  } finally {
    db.close();
  }
}
