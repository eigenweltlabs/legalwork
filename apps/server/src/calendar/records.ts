import { loadAttachedFile } from "../back-office/file-sync.js";
import { syncWork, syncWorkSignal } from "../sync-work.js";
import { scheduleBackOfficeSync } from "../back-office/sync.js";
import type { ServerConfig } from "../types.js";
import { calendarStore } from "./store.js";

const running = new Map<string, Promise<void>>();

/**
 * After a record sync (calendar entries are records, calendar/store.ts): the
 * firm's entries kept here and this computer's own go into the firm's
 * directory, deadline links of the old link table go into their fields,
 * refused changes become conflicts to decide, iCal files not on this
 * computer yet come down. One run at a time per computer.
 */
export function syncCalendarRecords(config: ServerConfig, options: { complete?: boolean; signal?: AbortSignal } = {}): Promise<void> {
  const key = config.configPath ?? "default";
  const signal = syncWorkSignal(config, options.signal);
  // The server's run ended: the next start's first record round.
  if (signal.aborted) return Promise.resolve();
  const current = running.get(key);
  if (current) return current;
  const run = syncNow(config, options.complete ?? false, signal).finally(() => running.delete(key));
  running.set(key, run);
  return syncWork(config, "calendar", run);
}

async function syncNow(config: ServerConfig, complete: boolean, stopping: AbortSignal): Promise<void> {
  const store = await calendarStore(config);
  if (store.scope === "local") return;
  // An entry the firm did not deliver is given up only after a whole read.
  const moved = store.rejoinHeld(complete && store.records.rebaseState(store.scope) === null) + store.adoptLocal() + store.migrateLinks();
  store.noteRefusals();
  for (const file of store.missingIcalFiles()) {
    // The server's run ended: the files left come at the next pass.
    if (stopping.aborted) break;
    await loadAttachedFile(config, store.scope, file).catch((error: unknown) =>
      console.warn("[calendar] An entry's iCal file could not be downloaded", error instanceof Error ? error.message : "unknown error"));
  }
  store.changed();
  if (moved) scheduleBackOfficeSync(config, undefined, stopping);
}
