import { scheduleBackOfficeSync } from "./back-office/sync.js";
import { serverSentEvents, syncPokeOf, type SyncPoke } from "./sync-events.js";

import { readEigenweltConnection, runtimeDbPath } from "./eigenwelt-connection-store.js";
import { requireIntakeClient } from "./eigenwelt-intake.js";
import { ensureFreshPlatformToken } from "./eigenwelt-refresh.js";
import { notePlatformAnswer } from "./platform-answer-timeout.js";
import { scheduleFirmHubSync } from "./firm-hub.js";
import { scheduleOrgPolicySync } from "./org-policy.js";
import { scheduleProjectSync, setProjectSyncPoked } from "./project-sync.js";
import { scheduleTaskSync } from "./task-sync.js";
import { connectedTaskOrgId } from "./tasks-api.js";
import type { ServerConfig } from "./types.js";

/**
 * Pokes from the firm: while this computer is signed in to a firm, it keeps
 * one server-sent event stream open to the platform (GET /api/sync/events).
 * A poke says only that projects, tasks or the policy of the firm changed; the rounds it
 * starts pull what changed, through the routes that check what this member
 * may see. The first poke on every connection is a resync (the platform
 * listens by then), so nothing from before, or from a dropped connection, is
 * missed. The platform ends each stream before the token it was opened with
 * runs out; this connects again, with a fresh one.
 *
 * While pokes come, the project sync's timer only steps in every few minutes.
 */

/** A poke starts a round this soon: pokes close together are one round. */
const POKE_DELAY_MS = 300;
/** Signed out, or no firm: look again this often. */
const IDLE_RETRY_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;
/**
 * The platform writes a comment line every 25 s. Nothing at all for this long
 * means the connection died without closing (sleep, a changed network, a
 * captive portal): drop it and connect again instead of waiting for TCP.
 */
const SILENCE_MS = 60_000;

/** Per computer profile, the open stream: what its pokes start, and how to make it connect again now. */
const streams = new Map<string, { onPoke: (poke: SyncPoke) => void; reconnect: () => void; wake: () => void }>();

function catchUp(config: ServerConfig): (poke: SyncPoke) => void {
  return (poke) => {
    if (poke.backOffice || poke.resync) scheduleBackOfficeSync(config);
    if (poke.projects || poke.resync) scheduleProjectSync(config, POKE_DELAY_MS);
    if (poke.tasks || poke.resync) scheduleTaskSync(config, POKE_DELAY_MS);
    if (poke.policy || poke.resync) void scheduleOrgPolicySync(config, { force: true }).then(() => scheduleBackOfficeSync(config), () => scheduleBackOfficeSync(config));
    if (poke.hub || poke.resync) void scheduleFirmHubSync(config, { force: true });
  };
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
  options: { fetch?: typeof fetch; onPoke?: (poke: SyncPoke) => void; silenceMs?: number } = {},
): () => void {
  const stop = new AbortController();
  const onPoke = options.onPoke ?? catchUp(config);
  const key = runtimeDbPath(config);
  // One attempt: the stream, or the wait after it. A reconnect ends it early.
  let attempt = new AbortController();
  let woken = false;
  let open = false;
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
      let heard = false;
      const silent = new AbortController();
      const silenceMs = options.silenceMs ?? SILENCE_MS;
      let silence = setTimeout(() => silent.abort(), silenceMs);
      const alive = () => {
        clearTimeout(silence);
        silence = setTimeout(() => silent.abort(), silenceMs);
      };
      try {
        const client = requireIntakeClient(await readEigenweltConnection(config));
        const url = `${client.platformURL}/api/sync/events`;
        const response = await (options.fetch ?? fetch)(url, {
          headers: { Authorization: `Bearer ${client.platformToken}`, Accept: "text/event-stream" },
          signal: AbortSignal.any([signal, silent.signal]),
        });
        notePlatformAnswer(url);
        if (!response.ok || !response.body) throw new Error(`sync events: HTTP ${response.status}`);
        open = true;
        setProjectSyncPoked(config, true);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const feed = serverSentEvents((data) => {
          heard = true;
          const poke = syncPokeOf(data);
          if (poke) onPoke(poke);
        });
        alive();
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          alive();
          feed(decoder.decode(chunk.value, { stream: true }));
        }
      } catch {
        // Dropped, refused, unreachable or silent: connect again, backing off unless it had worked.
      } finally {
        clearTimeout(silence);
        open = false;
        setProjectSyncPoked(config, false);
      }
      // Told to follow the firm's data elsewhere: connect there now, without backing off.
      backoff = heard || woken ? 1_000 : Math.min(backoff * 2, MAX_BACKOFF_MS);
      if (!woken) await sleep(backoff, signal);
    }
  })();
  return () => {
    stop.abort();
    if (streams.get(key) === entry) streams.delete(key);
  };
}
