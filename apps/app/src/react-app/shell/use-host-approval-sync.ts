import { useEffect, useRef } from "react";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { refreshHostApprovals, type ApprovalWorkspace } from "./host-approval-feed";
import { onSyncPoke } from "@/react-app/kernel/sync-events";

type Source = { client: LegalworkServerClient; workspaces: readonly ApprovalWorkspace[] };
type Refresh = typeof refreshHostApprovals;

/** One approvals feed per window: every mounted shell and chat adds its workspaces, and one loop reads for all of them. */
export function createHostApprovalFeed(refresh: Refresh = refreshHostApprovals, interval = 5000) {
  const sources = new Set<Source>();
  let revision = 0, running = false, pending = false;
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
      await Promise.allSettled([...groups].map(([client, workspaces]) => refresh(client, [...workspaces.values()], () => revision === started && sources.size > 0)));
    } finally {
      running = false;
      // A consumer that joined or changed while this read ran gets an immediate read of its own.
      const again = pending || revision !== started;
      pending = false;
      // Reconcile even while SSE is live: an expiry must not leave a stale
      // decision on screen if its event raced a discarded snapshot.
      if (sources.size) timer = setTimeout(() => void run(), again ? 0 : interval);
    }
  };
  const start = () => {
    const unsubscribe = onSyncPoke((poke) => { if (poke.approvals || poke.resync) void run(); });
    const focus = () => { void run(); };
    const target = typeof window === "undefined" ? undefined : window;
    target?.addEventListener("focus", focus);
    stop = () => { clearTimeout(timer); timer = undefined; unsubscribe(); target?.removeEventListener("focus", focus); stop = undefined; };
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
