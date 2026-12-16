import { useWorkdayRoute, useWorkdayActivity } from "./workday-activity";
import { useBackgroundWorkFlags } from "./background-work";
import { useSyncEventsLive } from "@/react-app/kernel/sync-events";
import { useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createLegalworkServerClient, isLoopbackLegalworkServerUrl, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import type { DesktopActivitySample } from "@legalwork/types/time-capture";

import { resolveLegalworkConnection } from "./legalwork-connection";
import { timeTrackingProfile } from "../domains/back-office/time-tracking-profile";

type Profile = Awaited<ReturnType<LegalworkServerClient["activityProfile"]>>;
export type DesktopCaptureStatus = { at: number; state: DesktopActivitySample["state"] | "failed" };
export const desktopCaptureKey = (profileId: string) => ["timekeeping-desktop-capture", profileId];

/** Mounted above both Settings and workspace routes. Native capture continues when the user leaves either. */
export function DesktopTimeActivityListener() {
  const native = Boolean(window.__LEGALWORK_ELECTRON__?.system?.sampleWorkdayDesktopActivity);
  const connection = useQuery({
    queryKey: ["timekeeping-desktop-connection"], queryFn: resolveLegalworkConnection,
    staleTime: 30_000, retry: false,
  });
  const refetchConnection = connection.refetch;
  useEffect(() => {
    if (!native) return;
    const refresh = () => { void refetchConnection(); };
    window.addEventListener("legalwork-server-settings-changed", refresh);
    return () => window.removeEventListener("legalwork-server-settings-changed", refresh);
  }, [native, refetchConnection]);
  const { normalizedBaseUrl, resolvedToken, resolvedHostToken } = connection.data ?? {};
  const client = useMemo(() => normalizedBaseUrl && resolvedHostToken && isLoopbackLegalworkServerUrl(normalizedBaseUrl)
    ? createLegalworkServerClient({ baseUrl: normalizedBaseUrl, token: resolvedToken, hostToken: resolvedHostToken }) : null,
    [normalizedBaseUrl, resolvedToken, resolvedHostToken]);
  const profile = useQuery(timeTrackingProfile(client));
  const route = useWorkdayRoute();
  const profileId = profile.data?.enabled && profile.data.workspaceActivity ? profile.data.profileId : null;
  const outsideWorkspace = useQuery({
    queryKey: ["workday-active-chats", client?.baseUrl, profileId], queryFn: ({ signal }) => client!.sessionInbox(signal),
    // Re-read when the server announces chat run changes (kernel/sync-events.ts); poll only while that line is down.
    enabled: Boolean(profileId && client && !route.mounted), refetchInterval: () => useSyncEventsLive.getState().live ? false : 10_000, refetchIntervalInBackground: true,
    staleTime: 0, gcTime: 0,
  });
  const runs = route.mounted || !outsideWorkspace.data ? route.agents : outsideWorkspace.data.sessions.flatMap(chat => {
    if (chat.status !== "busy") return [];
    const prior = route.agents.find(run => run.projectId === chat.workspaceId && run.stream === chat.sessionId);
    return [prior ?? { projectId: chat.workspaceId, stream: chat.sessionId, title: chat.sessionId }];
  });
  useWorkdayActivity(client, profileId, profile.refetch, route.workspace, runs);
  useDesktopTimeActivity(native ? client : null, profile.data);
  // Desktop activity is sampled every 15 s also while LegalWork is in the background: keep this window running.
  const capturing = Boolean(native && client && profile.data?.enabled && profile.data.desktopActivity);
  useEffect(() => {
    useBackgroundWorkFlags.getState().set("desktop-activity", capturing);
    return () => useBackgroundWorkFlags.getState().set("desktop-activity", false);
  }, [capturing]);
  return null;
}

/** Sample once per profile across windows; the window keeps running in the background while this is on (background-work.ts). */
export function useDesktopTimeActivity(client: LegalworkServerClient | null | undefined, profile: Profile | undefined) {
  const cache = useQueryClient();
  const profileId = profile?.enabled && profile.desktopActivity ? profile.profileId : undefined;
  const scope = profile?.scope, principal = profile?.principal, user = profile?.user;
  useEffect(() => {
    const system = window.__LEGALWORK_ELECTRON__?.system;
    const sample = system?.sampleWorkdayDesktopActivity;
    if (!client || !isLoopbackLegalworkServerUrl(client.baseUrl) || !profileId || !scope || !user ||
        principal === undefined || !sample) return;

    const controller = new AbortController();
    const { signal } = controller;
    const identity = { profileId, scope, principal, user };
    const statusKey = desktopCaptureKey(profileId);
    let busy = false;
    const tick = async () => {
      if (busy || signal.aborted) return;
      busy = true;
      try {
        const observation = await sample();
        if (signal.aborted) return;
        await client.recordDesktopTimeActivity(identity, observation, signal);
        if (!signal.aborted) cache.setQueryData<DesktopCaptureStatus>(statusKey, { at: observation.observedAt, state: observation.state });
      } catch {
        if (!signal.aborted) cache.setQueryData<DesktopCaptureStatus>(statusKey, { at: Date.now(), state: "failed" });
      } finally {
        busy = false;
      }
    };
    async function observe() {
      if (signal.aborted) return;
      const timer = window.setInterval(tick, 15_000);
      window.addEventListener("focus", tick);
      try {
        void tick();
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      } finally {
        window.clearInterval(timer);
        window.removeEventListener("focus", tick);
      }
    }
    // Older embedded browsers can omit Web Locks. The server also coalesces repeated observations.
    if (navigator.locks) void navigator.locks.request("legalwork.desktop-activity." + profileId, { signal }, observe).catch(() => {
      if (!signal.aborted) cache.setQueryData<DesktopCaptureStatus>(statusKey, { at: Date.now(), state: "failed" });
    });
    else void observe();
    return () => {
      controller.abort();
      cache.removeQueries({ queryKey: statusKey, exact: true });
    };
  }, [cache, client, profileId, scope, principal, user]);
}
