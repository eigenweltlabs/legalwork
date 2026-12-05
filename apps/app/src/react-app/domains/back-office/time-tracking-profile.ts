import { queryOptions } from "@tanstack/react-query";
import { isLoopbackLegalworkServerUrl, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { calendarClientScope } from "../calendar/calendar-cache";
import { useSyncEventsLive } from "../../kernel/sync-events";

export function timeTrackingProfile(client: LegalworkServerClient | null | undefined) {
  return queryOptions({
    queryKey: ["time-tracking-profile", ...calendarClientScope(client ?? null)],
    enabled: Boolean(client && isLoopbackLegalworkServerUrl(client.baseUrl)),
    queryFn: () => client!.activityProfile(),
    // Re-read on policy / Back Office announcements and on resync (kernel/sync-events.ts); poll only while that line is down.
    staleTime: 30_000, refetchInterval: () => useSyncEventsLive.getState().live ? false : 30_000, retry: false,
  });
}
