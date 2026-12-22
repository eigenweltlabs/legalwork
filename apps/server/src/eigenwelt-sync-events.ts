import { LEGALWORK_CLIENT_HEADERS } from "./eigenwelt-endpoints.js";
import { pokeBackOffice, scheduleBackOfficeSync } from "./back-office/sync.js";
import { serverSentEvents, syncPokeOf, type SyncPoke } from "./sync-events.js";

import { readEigenweltConnection, runtimeDbPath } from "./eigenwelt-connection-store.js";
import { requireIntakeClient } from "./eigenwelt-intake.js";
import { ensureFreshPlatformToken } from "./eigenwelt-refresh.js";
import { notePlatformAnswer, notePlatformBusy, platformBusyMs } from "./platform-answer-timeout.js";
import { scheduleFirmHubSync } from "./firm-hub.js";
import { scheduleOrgPolicySync } from "./org-policy.js";
import { scheduleProjectSync, setProjectSyncPoked } from "./project-sync.js";
import { scheduleTaskSync } from "./task-records.js";
import { connectedTaskOrgId } from "./tasks-api.js";
import type { ServerConfig } from "./types.js";
import { pokeWikiSync, setWikiSyncPoked } from "./wiki/sync.js";

/**
 * Pokes from the firm: while this computer is signed in to a firm, it keeps
 * one server-sent event stream open to the platform (GET /api/sync/events).
 * A poke says only that projects, wikis, tasks or the policy of the firm changed; the rounds it
 * starts pull what changed, through the routes that check what this member
 * may see. The first poke on every connection is a resync (the platform
 * listens by then), so nothing from before, or from a dropped connection, is
 * missed. The platform ends each stream before the token it was opened with
 * runs out; this connects again, with a fresh one.
 *
 * A project poke names no project, and need not: its round asks the firm's
 * list what changed (with this member's access) and goes through only those.
 *
 * A resync is the costly poke: it re-reads everything of the firm, project by
 * project. So the one after the platform's own orderly end of a stream leaves
 * the projects out (nothing was missed), and a connection that keeps dropping
 * gets only so many catch-ups (resyncGate).
 *
 * While pokes come, the project and wiki sync timers only step in every few minutes.
 */

/** A poke starts a round this soon: pokes close together are one round. */
const POKE_DELAY_MS = 300;
/** Signed out, or no firm: look again this often. */
const IDLE_RETRY_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;
/**
 * The platform writes a comment line every 25 s. Nothing at all for this long
 * (four of them missed) means the connection died without closing (sleep, a
 * changed network, a captive portal): drop it and connect again instead of
 * waiting for TCP.
 */
const SILENCE_MS = 100_000;
/** A connection that lasted this long worked: the next follows at once. A shorter one backs off like a refused one. */
const STEADY_MS = 2 * 60_000;
/** Computers whose streams ended together (the platform restarted) come back spread over this long. */
const RECONNECT_SPREAD_MS = 5_000;
/** The stream is back this soon after a drop, as a rule: only a longer gap hands the rounds to the project sync's timer. */
const POKED_GRACE_MS = 2 * 60_000;
/**
 * The platform ended the last stream itself (it does after a quarter of an
 * hour) and the next one's resync came this soon: no time to miss a change,
 * so the resync does not walk through every project and wiki. Pokes, and
 * their own timers, still do.
 */
const SEAMLESS_MS = 30_000;
/**
 * A connection that keeps dropping brings a resync each time it opens. This
 * many catch up at once; more within the window wait for its end.
 */
const RESYNC_BURST = 2;
const RESYNC_WINDOW_MS = 10 * 60_000;

/** Per computer profile, the open stream: what its pokes start, and how to make it connect again now. */
const streams = new Map<string, { onPoke: OnPoke; reconnect: () => void; wake: () => void }>();

/**
 * `gapMs` comes with a stream's resync: how long before it the platform ended
 * the previous stream (Infinity when it did not: the first connection, a
 * dropped or silent one, a resync in the middle of a stream).
 */
type OnPoke = (poke: SyncPoke, gapMs?: number) => void;

/**
 * What a resync starts. `wait`: too many lately, catch up that much later
 * instead. `walk`: whether to walk through the projects and wikis too. A resync
 * without a gap is not the stream's (the firm's data moved): it always
 * catches up on everything now.
 */
export function resyncGate(now: () => number = Date.now): (gapMs?: number) => { wait: number } | { walk: boolean } {
  let recent: number[] = [];
  return (gapMs) => {
    const at = now();
    recent = recent.filter((each) => at - each < RESYNC_WINDOW_MS);
    const oldest = recent[0];
    if (gapMs !== undefined && oldest !== undefined && recent.length >= RESYNC_BURST) return { wait: oldest + RESYNC_WINDOW_MS - at };
    recent.push(at);
    return { walk: gapMs === undefined || gapMs > SEAMLESS_MS };
  };
}

function catchUp(config: ServerConfig): OnPoke {
  const gate = resyncGate();
  let later: ReturnType<typeof setTimeout> | null = null;
  // `whole`: through every project; else the project round takes those the firm's list says changed.
  const pull = (poke: SyncPoke, whole = false) => {
    if (poke.backOffice) void pokeBackOffice(config, poke.backOfficeContainers);
    if (poke.projects) scheduleProjectSync(config, POKE_DELAY_MS, false, undefined, !whole);
    if (poke.wikis) pokeWikiSync(config);
    if (poke.tasks) scheduleTaskSync(config, POKE_DELAY_MS);
    if (poke.policy) void scheduleOrgPolicySync(config, { force: true }).then(() => scheduleBackOfficeSync(config), () => scheduleBackOfficeSync(config));
    if (poke.hub) void scheduleFirmHubSync(config, { force: true });
  };
  const onPoke: OnPoke = (poke, gapMs) => {
    if (!poke.resync) return pull(poke);
    const plan = gate(gapMs);
    if ("wait" in plan) {
      later ??= setTimeout(() => {
        later = null;
        onPoke({ resync: true }, Infinity);
      }, plan.wait);
      later.unref?.();
      // What the poke names besides goes now.
      return pull(poke);
    }
    pull({ backOffice: true, projects: plan.walk || poke.projects, wikis: plan.walk || poke.wikis, tasks: true, policy: true, hub: true }, plan.walk);
  };
  return onPoke;
}

/**
 * The firm's data is somewhere else now (its own data service, a new address
 * of it, or the platform again): everything syncs there at once, and the
 * stream leaves the old place, or its wait after failing there, for the new one.
 */
export function followFirmData(config: ServerConfig): void {
  const stream = streams.get(runtimeDbPath(config));
  (stream?.onPoke ?? catchUp(config))({ resync: true });
  stream?.reconnect();
}

/**
 * The platform is reachable again after an outage: a stream waiting out its
 * backoff connects now (its first poke is a resync, which catches up projects,
 * tasks, policy and hub). An open stream is left alone.
 */
export function wakeSyncEvents(config: ServerConfig): void {
  streams.get(runtimeDbPath(config))?.wake();
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/** Keep the stream open while the server runs; returns the stop function. */
export function startSyncEvents(
  config: ServerConfig,
  options: { fetch?: typeof fetch; onPoke?: OnPoke; silenceMs?: number } = {},
): () => void {
  const stop = new AbortController();
  const onPoke = options.onPoke ?? catchUp(config);
  const key = runtimeDbPath(config);
  // One attempt: the stream, or the wait after it. A reconnect ends it early.
  let attempt = new AbortController();
  let woken = false;
  let open = false;
  // When the platform itself ended the last stream; null after any other end.
  let endedAt: number | null = null;
  let unpoked: ReturnType<typeof setTimeout> | null = null;
  const entry = {
    onPoke,
    reconnect: () => { woken = true; attempt.abort(); },
    wake: () => { if (!open) { woken = true; attempt.abort(); } },
  };
  streams.set(key, entry);
  void (async () => {
    let backoff = 1_000;
    while (!stop.signal.aborted) {
      attempt = new AbortController();
      woken = false;
      const signal = AbortSignal.any([stop.signal, attempt.signal]);
      const connection = await readEigenweltConnection(config).catch(() => null);
      if (!connection || connectedTaskOrgId(connection) === null) {
        await sleep(IDLE_RETRY_MS, signal);
        continue;
      }
      await ensureFreshPlatformToken(config).catch(() => null);
      const openedAt = Date.now();
      const before = endedAt;
      endedAt = null;
      let resynced = false;
      let heard = false;
      const silent = new AbortController();
      const silenceMs = options.silenceMs ?? SILENCE_MS;
      let silence = setTimeout(() => silent.abort(), silenceMs);
      const alive = () => {
        clearTimeout(silence);
        silence = setTimeout(() => silent.abort(), silenceMs);
      };
      let address = "";
      try {
        const client = requireIntakeClient(await readEigenweltConnection(config));
        const url = `${client.platformURL}/api/sync/events`;
        address = url;
        const response = await (options.fetch ?? fetch)(url, {
          headers: { ...LEGALWORK_CLIENT_HEADERS, Authorization: `Bearer ${client.platformToken}`, Accept: "text/event-stream" },
          signal: AbortSignal.any([signal, silent.signal]),
        });
        notePlatformAnswer(url);
        if (response.status === 429) notePlatformBusy(url, response.headers.get("retry-after"));
        if (!response.ok || !response.body) throw new Error(`sync events: HTTP ${response.status}`);
        open = true;
        if (unpoked) clearTimeout(unpoked);
        unpoked = null;
        setProjectSyncPoked(config, true);
        setWikiSyncPoked(config, true);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const feed = serverSentEvents((data) => {
          heard = true;
          const poke = syncPokeOf(data);
          if (!poke) return;
          if (!poke.resync) return onPoke(poke);
          // Only a connection's first resync follows the last stream's end.
          onPoke(poke, resynced || before === null ? Infinity : Date.now() - before);
          resynced = true;
        });
        alive();
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          alive();
          feed(decoder.decode(chunk.value, { stream: true }));
        }
        endedAt = Date.now();
      } catch {
        // Dropped, refused, unreachable or silent: connect again, backing off unless it had worked.
      } finally {
        clearTimeout(silence);
        if (open) {
          unpoked = setTimeout(() => { setProjectSyncPoked(config, false); setWikiSyncPoked(config, false); }, POKED_GRACE_MS);
          unpoked.unref?.();
        }
        open = false;
      }
      // Told to follow the firm's data elsewhere: connect there now, without backing off.
      const steady = heard && Date.now() - openedAt >= STEADY_MS;
      backoff = steady || woken ? 1_000 : Math.min(backoff * 2, MAX_BACKOFF_MS);
      // Told it is busy (429): not before the time it named.
      if (!woken) await sleep(Math.max(steady ? backoff + Math.random() * RECONNECT_SPREAD_MS : backoff, platformBusyMs(address)), signal);
    }
  })();
  return () => {
    stop.abort();
    if (unpoked) clearTimeout(unpoked);
    setProjectSyncPoked(config, false);
    setWikiSyncPoked(config, false);
    if (streams.get(key) === entry) streams.delete(key);
  };
}
