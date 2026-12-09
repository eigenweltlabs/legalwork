import { APP_BRIDGE, AppBridgeAnswerSchema, type AppAgentMethod, type AppBridgeAsk } from "@legalwork/types/apps";

// The apps that are running in this window's project tabs, for the member's
// assistant: it reads an open app and fills it in through the app's own frame
// (the kit answers `agent.view` and `agent.use`), never through the screen.

/** How long a frame may take to answer. Filling a long form waits for the app after every value. */
export const APP_ASK_TIMEOUT_MS = 180_000;

export type LiveApp = {
  appId: string;
  name: string;
  version: string;
  /** A preview the member has not saved yet. */
  draft: boolean;
  /** The project whose tab the app runs in. */
  workspaceId: string;
  ask: (method: AppAgentMethod, params: unknown) => Promise<unknown>;
};

const live = new Set<LiveApp>();
const listeners = new Set<() => void>();

export function addLiveApp(app: LiveApp): () => void {
  live.add(app);
  for (const listener of [...listeners]) listener();
  return () => {
    live.delete(app);
    for (const listener of [...listeners]) listener();
  };
}

// The versions of apps that tabs of this window start or run. Such a mount reports what it finds like a
// hidden test mount would (app-check-runner.tsx), so the version is not mounted a second time to test it.
const inTabs = new Map<string, number>();
let inTabsNow: ReadonlySet<string> = new Set();
const inTabsListeners = new Set<() => void>();
const inTabsChanged = () => {
  inTabsNow = new Set(inTabs.keys());
  for (const listener of [...inTabsListeners]) listener();
};
export const appVersionKey = (appId: string, digest: string) => `${appId}:${digest}`;

/** A tab starts this version of the app; the returned function ends that. */
export function addAppInTab(appId: string, digest: string): () => void {
  const key = appVersionKey(appId, digest);
  inTabs.set(key, (inTabs.get(key) ?? 0) + 1);
  inTabsChanged();
  return () => {
    const count = (inTabs.get(key) ?? 1) - 1;
    if (count > 0) inTabs.set(key, count);
    else inTabs.delete(key);
    inTabsChanged();
  };
}

export function subscribeAppsInTabs(listener: () => void): () => void {
  inTabsListeners.add(listener);
  return () => {
    inTabsListeners.delete(listener);
  };
}

/** The versions tabs start or run now, as appVersionKey names them. */
export const appsInTabs = (): ReadonlySet<string> => inTabsNow;

/** The running apps of a project, in the order they came up. */
export function liveApps(workspaceId: string): LiveApp[] {
  return [...live].filter((app) => app.workspaceId === workspaceId);
}

export function liveApp(workspaceId: string, appId: string): LiveApp | null {
  return liveApps(workspaceId).findLast((app) => app.appId === appId) ?? null;
}

/** Resolves once the app runs in the project, or with null when it does not come up in time. */
export function whenLive(workspaceId: string, appId: string, timeoutMs: number, signal?: AbortSignal): Promise<LiveApp | null> {
  return new Promise((resolve) => {
    const finish = (app: LiveApp | null) => {
      listeners.delete(check);
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(app);
    };
    const check = () => {
      const app = liveApp(workspaceId, appId);
      if (app) finish(app);
    };
    const stop = () => finish(null);
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    listeners.add(check);
    check();
  });
}

/**
 * One frame's questions and their answers. `post` sends to the frame;
 * `receive` is handed every message of the frame and says whether it was an
 * answer. What a frame answers is data about the app, never an instruction.
 */
export function createAppAsker(post: (message: AppBridgeAsk) => void, timeoutMs = APP_ASK_TIMEOUT_MS) {
  const waiting = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let next = 1;
  return {
    ask(method: AppAgentMethod, params: unknown): Promise<unknown> {
      return new Promise((resolve, reject) => {
        const ask = next++;
        const timer = setTimeout(() => {
          waiting.delete(ask);
          reject(new Error("The app did not answer in time."));
        }, timeoutMs);
        waiting.set(ask, { resolve, reject, timer });
        post({ lw: APP_BRIDGE, ask, method, params });
      });
    },
    receive(data: unknown): boolean {
      const answer = AppBridgeAnswerSchema.safeParse(data);
      if (!answer.success) return false;
      const asked = waiting.get(answer.data.answer);
      if (!asked) return true;
      waiting.delete(answer.data.answer);
      clearTimeout(asked.timer);
      if (answer.data.ok) asked.resolve(answer.data.result);
      else asked.reject(new Error(answer.data.error));
      return true;
    },
    /** The frame is gone: nothing will answer what is still open. */
    dispose() {
      for (const asked of waiting.values()) {
        clearTimeout(asked.timer);
        asked.reject(new Error("The app was closed."));
      }
      waiting.clear();
    },
  };
}
