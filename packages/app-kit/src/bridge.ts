import type { AppIssue, AppLogEntry } from "@legalwork/types/apps";
import { strings } from "./i18n";
import { APP_BRIDGE, ISSUE_MESSAGE_MAX } from "./protocol";
import { AppError, ConflictError, appErrorCode } from "./sdk/errors";
import { type BridgeMethod, type BridgeParams, type BridgeResults, type DataArea, changedAreas, conflictDetails, isAppContext, isObject, readResult, toAppRecord } from "./sdk/wire";
import type { AppContext } from "./types";

// The frame's side of the bridge: the only way an app reaches anything.
// Requests go to the parent window and are answered by id; the parent also
// sends events. Nothing here touches `window` until it is used, so the kit
// can be imported where there is none.

export type { AppIssue };
export type HostEvent = { event: "db.changed"; areas: DataArea[] } | { event: "context.changed"; context: AppContext };
type Notice = { notice: "ready" } | { notice: "issue"; issue: AppIssue } | { notice: "title"; title: string } | { notice: "log"; entries: AppLogEntry[] };

const REQUEST_TIMEOUT_MS = 30_000;

type Pending = { resolve: (result: unknown) => void; reject: (error: AppError) => void; timer: ReturnType<typeof setTimeout> };
const pending = new Map<number, Pending>();
const eventListeners = new Set<(event: HostEvent) => void>();
let nextId = 1;
let connected = false;

/** What the app did through the bridge, as whoever watches it reads it: a finished call, or a problem it reported. */
export type BridgeActivity =
  | { call: BridgeMethod; params: unknown; ok: true; result: unknown }
  | { call: BridgeMethod; params: unknown; ok: false; error: AppError }
  | { issue: AppIssue };
const watchers = new Set<(activity: BridgeActivity) => void>();
/** A question LegalWork puts to the frame (the assistant using the app); the answer goes back under the same number. */
type AskHandler = (method: string, params: unknown) => Promise<unknown>;
let askHandler: AskHandler | null = null;

/** Calls that are waiting for LegalWork's answer. */
export function pendingRequests(): number {
  return pending.size;
}

export function watchBridge(watcher: (activity: BridgeActivity) => void): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}

function tell(activity: BridgeActivity): void {
  for (const watcher of [...watchers]) watcher(activity);
}

export function onAsk(handler: AskHandler): void {
  askHandler = handler;
}

async function answer(ask: number, method: string, params: unknown): Promise<void> {
  try {
    if (!askHandler) throw new Error("This app is not ready to be used yet.");
    post({ answer: ask, ok: true, result: await askHandler(method, params) });
  } catch (error) {
    post({ answer: ask, ok: false, error: (error instanceof Error ? error.message : String(error)).slice(0, ISSUE_MESSAGE_MAX) });
  }
}

function post(message: Record<string, unknown>): void {
  window.parent.postMessage({ lw: APP_BRIDGE, ...message }, "*");
}

function bridgeError(error: unknown): AppError {
  if (!isObject(error)) return new AppError("unknown", "LegalWork could not do this.");
  const code = appErrorCode(error.code);
  const message = typeof error.message === "string" && error.message ? error.message : "LegalWork could not do this.";
  const conflict = code === "conflict" ? conflictDetails(error.details) : null;
  return conflict ? new ConflictError(message, toAppRecord(conflict.record), conflict.fields, error.details) : new AppError(code, message, error.details);
}

function onMessage(event: MessageEvent): void {
  if (event.source !== window.parent) return;
  const data: unknown = event.data;
  if (!isObject(data) || data.lw !== APP_BRIDGE) return;
  if (typeof data.id === "number" && typeof data.ok === "boolean") {
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    clearTimeout(request.timer);
    if (data.ok) request.resolve(data.result);
    else request.reject(bridgeError(data.error));
  } else if (typeof data.ask === "number" && typeof data.method === "string") void answer(data.ask, data.method, data.params);
  else if (data.event === "db.changed") emit({ event: "db.changed", areas: changedAreas(data.areas) });
  else if (data.event === "context.changed" && isAppContext(data.context)) emit({ event: "context.changed", context: data.context });
}

function emit(event: HostEvent): void {
  for (const listener of [...eventListeners]) listener(event);
}

/** Starts listening to the parent window. The runtime calls it once, when its script loads. */
export function connect(): void {
  if (connected) return;
  connected = true;
  window.addEventListener("message", onMessage);
}

export function onHostEvent(listener: (event: HostEvent) => void): () => void {
  eventListeners.add(listener);
  return () => eventListeners.delete(listener);
}

/** One call to LegalWork. Rejects with an AppError: the host's, or `unavailable` when no answer comes. */
export function request<M extends BridgeMethod>(method: M, params: BridgeParams[M]): Promise<BridgeResults[M]> {
  return new Promise<unknown>((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new AppError("unavailable", strings().timeout));
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    try {
      post({ id, method, params });
    } catch (error) {
      // postMessage refuses what cannot be copied, for example a function among the values.
      pending.delete(id);
      clearTimeout(timer);
      reject(new AppError("bad_request", error instanceof Error ? error.message : String(error)));
    }
  }).then((result) => {
    try {
      return readResult[method](result);
    } catch (error) {
      throw new AppError("unknown", error instanceof Error ? error.message : String(error));
    }
  }).then((result) => {
    tell({ call: method, params, ok: true, result });
    return result;
  }, (error: unknown) => {
    const failure = error instanceof AppError ? error : new AppError("unknown", error instanceof Error ? error.message : String(error));
    tell({ call: method, params, ok: false, error: failure });
    throw failure;
  });
}

/** A notice needs no answer. */
export function notify(notice: Notice): void {
  if (notice.notice === "issue") tell({ issue: notice.issue });
  post(notice);
}
