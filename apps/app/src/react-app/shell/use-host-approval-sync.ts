import { useEffect, useRef } from "react";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { refreshHostApprovals, type ApprovalWorkspace } from "./host-approval-feed";
import { onSyncPoke, useSyncEventsLive } from "@/react-app/kernel/sync-events";

const documentHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

type Source = { client: LegalworkServerClient; workspaces: readonly ApprovalWorkspace[] };
type Refresh = (...args: Parameters<typeof refreshHostApprovals>) => Promise<number | void>;

/**
 * One approvals feed per window: every mounted shell and chat adds its
 * workspaces, and one read serves all of them. While the window's sync
 * events are live, a read happens when the server announces approvals (and
 * on resync, focus, or a new consumer); the 5-second reconcile runs only while
 * a decision is pending (an expiry must not leave a stale decision on screen
 * if its event raced a discarded snapshot) or while the line is down.
 */
export function createHostApprovalFeed(refresh: Refresh = refreshHostApprovals, interval = 5000, live: () => boolean = () => useSyncEventsLive.getState().live) {
  const sources = new Set<Source>();
  let revision = 0, running = false, pending = false, waiting = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  const run = async () => {
    clearTimeout(timer);
    if (running) { pending = true; return; }
    if (!sources.size) return;
    running = true;
    const started = revision;
    try {
      // Group by client object: a fetch is shared only by consumers with the same credentials.
      const groups = new Map<LegalworkServerClient, Map<string, ApprovalWorkspace>>();
      for (const current of sources) {
        if (!current.workspaces.length) continue;
        let workspaces = groups.get(current.client);
        if (!workspaces) groups.set(current.client, workspaces = new Map());
        for (const workspace of current.workspaces) workspaces.set(JSON.stringify([workspace.id, workspace.workspaceType]), workspace);
      }
      const counts = await Promise.allSettled([...groups].map(([client, workspaces]) => refresh(client, [...workspaces.values()], () => revision === started && sources.size > 0)));
      // A failed read counts as "maybe waiting": keep reconciling until one succeeds.
      waiting = counts.some(result => result.status === "rejected" || result.value === undefined || result.value > 0);
    } finally {
      running = false;
      // A consumer that joined or changed while this read ran gets an immediate read of its own.
      const again = pending || revision !== started;
      pending = false;
      // A hidden window does not reconcile on the timer; it reads once when shown again.
      if (sources.size && (again || ((waiting || !live()) && !documentHidden()))) timer = setTimeout(() => { if (again || !documentHidden()) void run(); }, again ? 0 : interval);
    }
  };
  const start = () => {
    const unsubscribe = onSyncPoke((poke) => { if (poke.approvals || poke.resync) void run(); });
    // The line dropped: reconcile on the timer again until it is back.
    const unwatch = useSyncEventsLive.subscribe((state, previous) => { if (state.live !== previous.live && !state.live) void run(); });
    const focus = () => { void run(); };
    const shown = () => { if (!documentHidden()) void run(); };
    const target = typeof window === "undefined" ? undefined : window;
    target?.addEventListener("focus", focus);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", shown);
    stop = () => {
      clearTimeout(timer); timer = undefined; unsubscribe(); unwatch(); target?.removeEventListener("focus", focus);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", shown);
      stop = undefined;
    };
  };
  return {
    /** Adds a consumer and reads at once; the returned function removes it again. */
    add(source: Source) {
      // Each mount is its own entry, even when two mounts pass equal values.
      const ref = { ...source };
      sources.add(ref);
      revision++;
      if (!stop) start();
      void run();
      return () => { if (!sources.delete(ref)) return; revision++; if (!sources.size) stop?.(); };
    },
    get size() { return sources.size; },
  };
}

const feed = createHostApprovalFeed();

/** Feed host decisions into the same per-chat queue as engine permissions. */
export function useHostApprovalSync(client: LegalworkServerClient | null, workspaces: readonly ApprovalWorkspace[], sessionId: string | null) {
  const workspaceKey = JSON.stringify(workspaces.map(workspace => [workspace.id, workspace.workspaceType]));
  const latest = useRef({ client, workspaces });
  latest.current = { client, workspaces };
  useEffect(() => {
    if (!client || !latest.current.workspaces.length) return;
    return feed.add({ client, workspaces: latest.current.workspaces });
  }, [client, workspaceKey, sessionId]);
}
