import { useSyncEventsLive } from "../kernel/sync-events";

/** While pushes are live, a lost one is repaired after this long. */
export const METADATA_RECONCILE_MS = 5 * 60_000;

/** Push updates replace frequent metadata polling; a slow reconciliation also covers external writers. */
export function useMetadataPolling(baseUrl: string | null | undefined, legacyInterval: number): number {
  const covered = useSyncEventsLive(state => state.live && state.metadata && state.baseUrl === baseUrl);
  return covered ? METADATA_RECONCILE_MS : legacyInterval;
}
