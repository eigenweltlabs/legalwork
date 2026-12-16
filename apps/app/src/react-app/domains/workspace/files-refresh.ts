import { useSyncEventsLive } from "../../kernel/sync-events";

/** Without the server's sync events a shown folder is re-read this often (agent scripts and other apps change files too). */
export const FILES_FALLBACK_REFRESH_MS = 30_000;

/** While the sync events reach this window, a listed folder is re-read when the server says it changed (`files`), not on a timer. */
export function filesRefreshInterval(active: boolean, live: boolean): number | false {
  return active && !live ? FILES_FALLBACK_REFRESH_MS : false;
}

export function useFilesRefreshInterval(baseUrl: string | undefined, active: boolean): number | false {
  const live = useSyncEventsLive(state => state.live && state.baseUrl === baseUrl);
  return filesRefreshInterval(active, live);
}
