import { watch, type FSWatcher } from "node:fs";
import { resolve, sep } from "node:path";
import { LiveSubscriptionRequestSchema, type LiveSubscription, type SyncScope } from "@legalwork/types/sync-events";

import { announceSyncChange, isSyncStreamOpen, onSyncStreamClosed } from "./app-sync-events.js";
import { ApiError } from "./errors.js";
import { workspaceContentPath } from "./project-storage.js";
import { addRoute, type Route } from "./routes/registry.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

/**
 * Watches a window asks for while its sync stream is open (POST /sync/subscriptions).
 *
 * A screen that shows a project's files or a wiki subscribes when it mounts
 * and unsubscribes when it goes away; the server keeps one file-system
 * watcher per watched project or wiki, however many windows and screens
 * watch it, and announces `files` / `wiki` changes with the changed folder
 * as scope. When the window's stream ends, its watches end with it.
 */

/** Changes close together become one announcement. */
const SETTLE_MS = 300;
/** More changed folders than this in one settle window are announced as "anything in the project". */
const MAX_FOLDERS = 20;

type Watched = {
  watcher: FSWatcher | null;
  owners: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  folders: Set<string> | null;
};

type State = {
  watches: Map<string, Watched>;
  /** connection -> subscription id -> watch key */
  connections: Map<string, Map<string, string>>;
};

const states = new WeakMap<ServerConfig, State>();

function stateOf(config: ServerConfig): State {
  let state = states.get(config);
  if (!state) {
    const created: State = { watches: new Map(), connections: new Map() };
    states.set(config, created);
    onSyncStreamClosed(connection => {
      const owned = created.connections.get(connection);
      if (!owned) return;
      created.connections.delete(connection);
      for (const [id, key] of owned) release(created, `${connection}:${id}`, key);
    });
    state = created;
  }
  return state;
}

function release(state: State, owner: string, key: string) {
  const watched = state.watches.get(key);
  if (!watched) return;
  watched.owners.delete(owner);
  if (watched.owners.size) return;
  watched.watcher?.close();
  if (watched.timer) clearTimeout(watched.timer);
  state.watches.delete(key);
}

/** A changed entry's folder, relative to the watched root with "/" separators ("" = the root). */
export function changedFolder(filename: string): string | null {
  const parts = filename.split(/[\\/]+/).filter(Boolean);
  // Hidden folders and files (.git, .opencode, .legalwork, editor swap files) are not shown in the Files panel.
  if (parts.some(part => part.startsWith("."))) return null;
  return parts.slice(0, -1).join("/");
}

function startWatch(root: string, onChange: (folder: string | undefined) => void, onError: () => void): FSWatcher | null {
  try {
    const watcher = watch(root, { recursive: true, persistent: false }, (_event, filename) => {
      if (!filename) { onChange(undefined); return; }
      const folder = changedFolder(String(filename));
      if (folder !== null) onChange(folder);
    });
    // A watcher that fails (folder removed, network drive gone) is closed; the window falls back to reading on its own.
    watcher.on("error", () => { watcher.close(); onError(); onChange(undefined); });
    return watcher;
  } catch {
    return null;
  }
}

function acquire(config: ServerConfig, state: State, owner: string, key: string, root: string, scope: (folder?: string) => { change: "files" | "wiki"; scope: SyncScope }): boolean {
  let watched = state.watches.get(key);
  if (!watched) {
    const created: Watched = { watcher: null, owners: new Set(), timer: null, folders: new Set() };
    const settle = () => {
      created.timer = null;
      const folders = created.folders;
      created.folders = new Set();
      if (folders === null || folders.size === 0 || folders.size > MAX_FOLDERS) {
        const { change, scope: unscoped } = scope();
        announceSyncChange(config, change, unscoped);
        return;
      }
      for (const folder of folders) {
        const { change, scope: one } = scope(folder);
        announceSyncChange(config, change, one);
      }
    };
    created.watcher = startWatch(root, folder => {
      if (folder === undefined) created.folders = null;
      else created.folders?.add(folder);
      created.timer ??= setTimeout(settle, SETTLE_MS);
      created.timer.unref?.();
    }, () => { created.watcher = null; });
    state.watches.set(key, created);
    watched = created;
  }
  watched.owners.add(owner);
  return watched.watcher !== null;
}

export type LiveSubscriptionOptions = {
  routes: Route[];
  config: ServerConfig;
  jsonResponse: (data: unknown, status?: number) => Response;
  readJsonBody: (request: Request) => Promise<Record<string, unknown>>;
  resolveWorkspace: (config: ServerConfig, id: string) => Promise<WorkspaceInfo>;
  wikiRoot: (wikiId: string) => Promise<string>;
};

/** Adds one window's watches and removes others; answers which of its watches are backed by a working watcher. */
export async function changeLiveSubscriptions(options: Omit<LiveSubscriptionOptions, "routes" | "jsonResponse" | "readJsonBody">, body: unknown) {
  const parsed = LiveSubscriptionRequestSchema.safeParse(body);
  if (!parsed.success) throw new ApiError(400, "invalid_subscription", "Invalid subscription request.");
  const { connection, add = [], remove = [] } = parsed.data;
  if (!isSyncStreamOpen(connection)) throw new ApiError(409, "sync_stream_closed", "The sync stream is not open; subscribe again after it reconnects.");
  const { config } = options;
  const state = stateOf(config);
  let owned = state.connections.get(connection);
  if (!owned) state.connections.set(connection, owned = new Map());
  for (const id of remove) {
    const key = owned.get(id);
    if (!key) continue;
    owned.delete(id);
    release(state, `${connection}:${id}`, key);
  }
  const watching: Record<string, boolean> = {};
  for (const subscription of add) {
    const { key, root, scope } = await target(options, subscription);
    const previous = owned.get(subscription.id);
    if (previous && previous !== key) release(state, `${connection}:${subscription.id}`, previous);
    owned.set(subscription.id, key);
    watching[subscription.id] = acquire(config, state, `${connection}:${subscription.id}`, key, root, scope);
  }
  return { watching };
}

async function target(options: Pick<LiveSubscriptionOptions, "config" | "resolveWorkspace" | "wikiRoot">, subscription: LiveSubscription) {
  if (subscription.kind === "files") {
    const workspace = await options.resolveWorkspace(options.config, subscription.workspaceId);
    const root = resolve(workspaceContentPath(workspace));
    const workspaceId = subscription.workspaceId;
    return {
      key: `files${sep}${root}`,
      root,
      scope: (folder?: string) => ({ change: "files" as const, scope: { kind: "files" as const, workspaceId, ...(folder === undefined ? {} : { path: folder }) } }),
    };
  }
  const root = resolve(await options.wikiRoot(subscription.wikiId));
  const wikiId = subscription.wikiId;
  return { key: `wiki${sep}${root}`, root, scope: () => ({ change: "wiki" as const, scope: { kind: "wiki" as const, wikiId } }) };
}

export function registerLiveSubscriptionRoutes(options: LiveSubscriptionOptions): void {
  addRoute(options.routes, "POST", "/sync/subscriptions", "client", async (ctx) =>
    options.jsonResponse(await changeLiveSubscriptions(options, await options.readJsonBody(ctx.request))));
}

/** How many watchers this server holds (tests and diagnostics). */
export function liveWatchCount(config: ServerConfig): number {
  return states.get(config)?.watches.size ?? 0;
}
