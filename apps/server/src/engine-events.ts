import type { OpenCodeClient } from "@opencode/client";
import type { SyncScope } from "@legalwork/types/sync-events";

import { announceSyncChange } from "./app-sync-events.js";
import { createEngineClient, workspaceEngineLocation } from "./engine-client.js";
import { pathWithin } from "./native-proxy-policy.js";
import { resolveWorkspaceOpencodeConnection } from "./opencode-connection.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

/**
 * One engine event subscription for the whole server.
 *
 * The engine client shares one upstream event stream between all of its
 * subscribers (and hands each late subscriber the stream's
 * `server.connected` first). Every window stream (`/opencode/api/event`) and
 * the server's own session watcher subscribe through the same client, so the
 * engine sees one subscription however many windows and projects are open.
 */
const sharedClients = new Map<string, OpenCodeClient>();
const MAX_SHARED_CLIENTS = 4;

export function sharedEngineEvents(config: ServerConfig, workspace: WorkspaceInfo): OpenCodeClient {
  const { baseUrl, authHeader } = resolveWorkspaceOpencodeConnection(config, workspace);
  const key = JSON.stringify([baseUrl ?? "", authHeader ?? ""]);
  const existing = sharedClients.get(key);
  if (existing) return existing;
  const client = createEngineClient(config, workspace);
  sharedClients.set(key, client);
  // A restarted engine gets a new address or password; forget the oldest.
  for (const old of sharedClients.keys()) {
    if (sharedClients.size <= MAX_SHARED_CLIENTS) break;
    sharedClients.delete(old);
  }
  return client;
}

/** Engine events after which a chat's listing, unread state or run state may differ. */
const SESSION_CHANGES = new Set([
  "session.status", "session.idle",
  "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.created", "session.deleted", "session.archived", "session.unarchived", "session.renamed", "session.moved",
  "session.inbox.delivered",
]);
const MAX_REMEMBERED_SESSIONS = 2_000;
const RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

/** Announce a change of one chat, or (without a scope) of any chat. */
type Announce = (scope?: SyncScope) => void;
/** The part of an engine event this module reads. */
type EngineEvent = { readonly type: string; readonly location?: { readonly directory: string }; readonly data?: unknown };

function eventSessionID(event: EngineEvent): string | undefined {
  const data = event.data;
  return typeof data === "object" && data !== null && "sessionID" in data && typeof data.sessionID === "string" ? data.sessionID : undefined;
}

function eventStatus(event: EngineEvent): SyncScope["status"] {
  if (event.type === "session.execution.started") return "busy";
  if (event.type === "session.idle" || event.type.startsWith("session.execution.")) return "idle";
  if (event.type !== "session.status") return undefined;
  const data = event.data;
  if (typeof data !== "object" || data === null || !("status" in data)) return undefined;
  const status: unknown = data.status;
  if (typeof status !== "object" || status === null || !("type" in status)) return undefined;
  return status.type === "busy" || status.type === "idle" || status.type === "retry" ? status.type : undefined;
}

/**
 * Turns the engine's session events into scoped `sessions` announcements for
 * the windows: which chat, in which project, and its run state. Repeated
 * status events of the same state are not announced again, so a running chat
 * causes a few announcements per turn, not one per streamed token.
 */
export function sessionAnnouncer(input: {
  workspaceOf: (directory: string) => Promise<string | undefined>;
  directoryOf: (sessionID: string) => Promise<string | undefined>;
  announce: Announce;
}) {
  const workspaces = new Map<string, string | null>();
  const statuses = new Map<string, SyncScope["status"]>();
  const remember = <T>(map: Map<string, T>, key: string, value: T) => {
    map.delete(key);
    map.set(key, value);
    if (map.size > MAX_REMEMBERED_SESSIONS) map.delete(map.keys().next().value ?? key);
  };
  const workspaceFor = async (sessionID: string, event: EngineEvent) => {
    if (workspaces.has(sessionID)) return workspaces.get(sessionID) ?? undefined;
    const directory = event.location?.directory ?? await input.directoryOf(sessionID).catch(() => undefined);
    const workspaceId = directory ? await input.workspaceOf(directory) : undefined;
    // An unknown chat (internal, or of a project not registered here) is announced without a project.
    remember(workspaces, sessionID, workspaceId ?? null);
    return workspaceId;
  };
  return async (event: EngineEvent) => {
    // (Re)connected: what changed while the stream was down is unknown, so the windows re-read once.
    if (event.type === "server.connected") { statuses.clear(); input.announce(); return; }
    if (!SESSION_CHANGES.has(event.type)) return;
    const sessionId = eventSessionID(event);
    if (!sessionId) { input.announce(); return; }
    const status = eventStatus(event);
    if (event.type === "session.status" && status && statuses.get(sessionId) === status) return;
    if (status) remember(statuses, sessionId, status);
    if (event.type === "session.deleted") { statuses.delete(sessionId); }
    const workspaceId = await workspaceFor(sessionId, event);
    input.announce({ kind: "session", sessionId, ...(workspaceId ? { workspaceId } : {}), ...(status ? { status } : {}) });
  };
}

const watchers = new WeakMap<ServerConfig, { stop: () => void }>();

/**
 * Keep the server's own engine subscription open (with growing pauses after
 * failures) and announce session changes to the windows, so they need not
 * poll the inbox or the run state. Started once per server; later calls are no-ops.
 */
export function watchEngineSessions(config: ServerConfig, workspace: WorkspaceInfo): void {
  if (watchers.has(config)) return;
  const controller = new AbortController();
  watchers.set(config, { stop: () => controller.abort() });
  const current = () => config.workspaces.find(item => item.id === workspace.id) ?? config.workspaces[0];
  const handle = sessionAnnouncer({
    workspaceOf: async directory => {
      for (const item of config.workspaces) {
        if (await pathWithin(workspaceEngineLocation(item).directory, directory).catch(() => false)) return item.id;
      }
      return undefined;
    },
    directoryOf: async sessionID => {
      const project = current();
      return project ? (await createEngineClient(config, project).session.get({ sessionID })).location.directory : undefined;
    },
    announce: scope => announceSyncChange(config, "sessions", scope),
  });
  void (async () => {
    let delay = RETRY_MS;
    while (!controller.signal.aborted) {
      const project = current();
      const started = Date.now();
      if (project && resolveWorkspaceOpencodeConnection(config, project).baseUrl) {
        try {
          for await (const event of sharedEngineEvents(config, project).event.subscribe({ signal: controller.signal })) {
            await handle(event).catch(() => undefined);
          }
        } catch { /* The engine stopped or restarts: try again below. */ }
      }
      if (controller.signal.aborted) return;
      delay = Date.now() - started > 60_000 ? RETRY_MS : Math.min(delay * 2, MAX_RETRY_MS);
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, delay);
        timer.unref?.();
        controller.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
  })();
}

/** Ends the server's own engine subscription (server stop). */
export function stopWatchingEngineSessions(config: ServerConfig): void {
  watchers.get(config)?.stop();
  watchers.delete(config);
}
