import { useEffect, useRef } from "react";
import type { NavigateFunction } from "react-router-dom";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { isOfficeAddinRuntime } from "@/app/lib/runtime-env";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { onSyncPoke, useSyncEventsLive } from "@/react-app/kernel/sync-events";
import type { Platform } from "@/react-app/kernel/platform";
import { workspaceCalendarRoute } from "./workspace-routes";

/** Reminders from other devices come through the platform: asked for this often while the server announces local ones. */
const LIVE_RECONCILE_MS = 5 * 60_000;
const OFFLINE_POLL_MS = 60_000;

/**
 * Show due calendar reminders. The server announces when one comes due
 * ("reminders"); the window claims then, after a reconnect, and every five
 * minutes for reminders the platform holds. Changing screens does not claim.
 */
export function useCalendarReminderClaims(client: LegalworkServerClient | null, detached: boolean, platform: Platform, navigate: NavigateFunction) {
  const latest = useRef({ client, platform, navigate });
  latest.current = { client, platform, navigate };
  useEffect(() => {
    // The desktop app, which runs whenever the Office pane does, claims and shows reminders.
    if (!client || detached || isOfficeAddinRuntime()) return;
    let cancelled = false, running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const claim = async () => {
      clearTimeout(timer);
      if (running) return;
      running = true;
      try {
        const current = latest.current;
        const { reminders } = await (current.client ?? client).claimCalendarReminders();
        if (cancelled) return;
        for (const reminder of reminders) {
          const target = workspaceCalendarRoute(reminder.projectId);
          toast.info(`${reminder.title} · ${reminder.deadline.slice(0, 10)}`, { id: reminder.id, action: { label: t("calendar.title"), onClick: () => latest.current.navigate(target) } });
          void current.platform.notify(reminder.title, reminder.deadline.slice(0, 10), () => latest.current.navigate(target));
        }
      } catch { /* Retry after a server restart or while disconnected. */ }
      finally {
        running = false;
        // A hidden window claims when the server announces a due reminder, and once when shown again.
        if (!cancelled && document.visibilityState !== "hidden") timer = setTimeout(() => { if (document.visibilityState !== "hidden") void claim(); }, useSyncEventsLive.getState().live ? LIVE_RECONCILE_MS : OFFLINE_POLL_MS);
      }
    };
    const unsubscribe = onSyncPoke(poke => { if (poke.reminders || poke.resync) void claim(); });
    const shown = () => { if (document.visibilityState !== "hidden" && !running) void claim(); };
    document.addEventListener("visibilitychange", shown);
    void claim();
    return () => { cancelled = true; clearTimeout(timer); unsubscribe(); document.removeEventListener("visibilitychange", shown); };
  }, [client?.baseUrl, detached]);
}
