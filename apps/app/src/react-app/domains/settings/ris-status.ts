import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { useSyncEventsLive } from "@/react-app/kernel/sync-events";
import { t } from "@/i18n";

export function risStatusQuery(client: Pick<LegalworkServerClient, "baseUrl" | "risStatus"> | null | undefined) {
  return { queryKey: ["settings", "ris", client?.baseUrl], enabled: Boolean(client),
    queryFn: () => { if (!client) throw new Error(t("ris.unavailable")); return client.risStatus(); },
    // Re-read on open and focus; on a timer only while the server's sync line is down.
    staleTime: 15_000, gcTime: 0, refetchInterval: () => useSyncEventsLive.getState().live ? 5 * 60_000 : 15_000, retry: false };
}
