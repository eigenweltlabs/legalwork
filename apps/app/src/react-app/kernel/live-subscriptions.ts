import { useEffect, useState } from "react";
import type { LiveSubscription, LiveSubscriptionRequest } from "@legalwork/types/sync-events";

import { syncEventsClient, useSyncEventsLive } from "./sync-events";

/**
 * Watches the window asks its server for while its sync stream is open: a
 * screen that shows a project's files or a wiki subscribes when it mounts and
 * unsubscribes when it goes away; the server then announces changes of what
 * is watched over the stream (`files`, `wiki` with the changed folder as
 * scope), and the screen re-reads only then. After the stream reconnects,
 * every current watch is sent again (the server forgot them with the old
 * stream) and the screen's catch-up read comes from the `resync` event.
 */

type Change = (request: LiveSubscriptionRequest) => Promise<{ watching: Record<string, boolean> }>;
type Entry = { subscription: LiveSubscription; setWatching: (watching: boolean) => void };

/** Changes within this window are sent as one request (a screen switch removes one watch and adds another). */
const BATCH_MS = 50;

export function createLiveSubscriptions(change: () => Change | null, schedule: (run: () => void, ms: number) => void = (run, ms) => { setTimeout(run, ms); }) {
  const entries = new Map<string, Entry>();
  let added = new Set<string>();
  let removed = new Set<string>();
  let registeredFor: string | null = null;
  let queued = false;

  const flush = async () => {
    queued = false;
    const { live, connection } = useSyncEventsLive.getState();
    const send = change();
    if (!live || !connection || !send) return;
    const fresh = registeredFor !== connection;
    const add = fresh ? [...entries.keys()] : [...added].filter(id => entries.has(id));
    const remove = fresh ? [] : [...removed].filter(id => !entries.has(id));
    added = new Set();
    removed = new Set();
    registeredFor = connection;
    if (!add.length && !remove.length) return;
    try {
      const { watching } = await send({ connection, add: add.flatMap(id => entries.get(id)?.subscription ?? []), ...(remove.length ? { remove } : {}) });
      for (const id of add) entries.get(id)?.setWatching(watching[id] === true);
    } catch {
      // The stream closed meanwhile: its resync sends everything again.
      if (useSyncEventsLive.getState().connection === connection) registeredFor = null;
      for (const id of add) entries.get(id)?.setWatching(false);
    }
  };
  const queue = () => {
    if (queued) return;
    queued = true;
    schedule(() => void flush(), BATCH_MS);
  };
  useSyncEventsLive.subscribe((state, previous) => {
    if (state.connection !== previous.connection) {
      for (const entry of entries.values()) entry.setWatching(false);
      if (state.connection && entries.size) queue();
    }
  });
  return {
    /** Watch while the returned function has not been called. */
    add(subscription: LiveSubscription, setWatching: (watching: boolean) => void) {
      entries.set(subscription.id, { subscription, setWatching });
      added.add(subscription.id);
      removed.delete(subscription.id);
      queue();
      return () => {
        if (!entries.delete(subscription.id)) return;
        added.delete(subscription.id);
        removed.add(subscription.id);
        queue();
      };
    },
    get size() { return entries.size; },
  };
}

const registry = createLiveSubscriptions(() => {
  const client = syncEventsClient();
  return client ? (request) => client.changeLiveSubscriptions(request) : null;
});

let nextId = 0;

/**
 * Keep a watch while the calling screen is mounted. Returns whether the
 * server currently watches it for this window: while it does not (stream not
 * open, older server, a folder the server cannot watch), the screen keeps its
 * own slower refresh.
 */
export function useLiveWatch(subscription: { kind: "files"; workspaceId: string } | { kind: "wiki"; wikiId: string } | null): boolean {
  const [watching, setWatching] = useState(false);
  const key = subscription ? JSON.stringify(subscription) : null;
  useEffect(() => {
    if (!subscription) return;
    const id = `w${++nextId}`;
    const stop = registry.add({ ...subscription, id }, setWatching);
    return () => { stop(); setWatching(false); };
  }, [key]);
  return watching;
}
