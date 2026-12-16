import { EIGENWELT_BOOTSTRAP_PLATFORM_URL } from "@legalwork/types/eigenwelt-deployment";
import { queryOptions, useQuery } from "@tanstack/react-query";

import type {
  EigenweltEntitlements,
  EigenweltEntitlementsView,
  EigenweltFeature,
  LegalworkServerClient,
} from "../../../app/lib/legalwork-server";
import { desktopBridge } from "../../../app/lib/desktop";
import { isDesktopRuntime } from "../../../app/lib/runtime-env";
import { getReactQueryClient } from "../../infra/query-client";

/**
 * Read model for the connected Eigenwelt firm's subscription entitlements.
 * The server keeps ONE connection for the account, shared by every workspace
 * (the secret platformToken never reaches the app); this query surfaces the
 * app-safe view (entitlements + platformURL) so UI can gate features and link
 * out to billing. One cache entry for all workspaces, so a sign-in or sign-out
 * from one workspace shows in every other one at once.
 */

const EIGENWELT_ENTITLEMENTS_ROOT = ["eigenwelt-entitlements"] as const;
let lastAccessErrorRefreshAt = 0;
/** The next account read asks the server to reconnect now (see `reconnectEigenweltIfOffline`). */
let reconnectRequested: "user" | "network" | null = null;
let onlineListenerInstalled = false;

/**
 * Offline, the server waits between token refreshes (up to 60 s). When the
 * network is back (the browser's `online` event) or the user needs the
 * platform (opens the account, presses "Try again", sends a message), ask it
 * to try now. The server allows one such attempt per 5 s; online this does nothing.
 */
export function reconnectEigenweltIfOffline(reason: "user" | "network" = "user") {
  const queryClient = getReactQueryClient();
  const view = queryClient.getQueryData<EigenweltEntitlementsView>(EIGENWELT_ENTITLEMENTS_ROOT);
  if (!view?.offline && !view?.reconnecting) return;
  reconnectRequested = reconnectRequested === "network" ? "network" : reason;
  void queryClient.invalidateQueries({ queryKey: EIGENWELT_ENTITLEMENTS_ROOT });
}

function listenForNetworkBack() {
  if (onlineListenerInstalled || typeof window === "undefined") return;
  onlineListenerInstalled = true;
  window.addEventListener("online", () => reconnectEigenweltIfOffline("network"));
}

export const requestsStartupKey = ["startup-requests-account"] as const;
export const startupModelRoutingKey = ["startup-model-routing"] as const;

export function requestsStartupOptions() {
  return queryOptions({
    queryKey: requestsStartupKey,
    queryFn: () => desktopBridge.startupRequestsAccount(),
    enabled: isDesktopRuntime(),
    staleTime: Infinity,
    retry: false,
  });
}

export function supportAccountQueryOptions() {
  return queryOptions({
    queryKey: ["support-account"],
    queryFn: () => desktopBridge.startupSupport(false),
    enabled: isDesktopRuntime(),
    retry: false,
  });
}

export function eigenweltEntitlementsQueryKey() {
  return EIGENWELT_ENTITLEMENTS_ROOT;
}

/** Refetch after a sign-in re-connects the firm (entitlements may have changed). */
export function invalidateEigenweltEntitlements() {
  const queryClient = getReactQueryClient();
  void queryClient.resetQueries({ queryKey: requestsStartupKey });
  void queryClient.resetQueries({ queryKey: startupModelRoutingKey });
  void queryClient.invalidateQueries({ queryKey: EIGENWELT_ENTITLEMENTS_ROOT });
  void queryClient.invalidateQueries({ queryKey: supportAccountQueryOptions().queryKey });
}

/** Live and saved errors can describe the same failure repeatedly. Refresh
 * once per short interval so transcript renders cannot cause a request loop. */
export function refreshEigenweltEntitlementsAfterAccessError() {
  const now = Date.now();
  if (now - lastAccessErrorRefreshAt < 20_000) return;
  lastAccessErrorRefreshAt = now;
  void getReactQueryClient().invalidateQueries(
    { queryKey: EIGENWELT_ENTITLEMENTS_ROOT },
    { cancelRefetch: false },
  );
}

/** True when the firm's plan grants a specific gated feature. */
export function hasEigenweltFeature(
  entitlements: EigenweltEntitlements | null | undefined,
  feature: EigenweltFeature,
): boolean {
  return Boolean(entitlements?.features?.includes(feature));
}

/** Billing/upgrade URL for the connected platform (falls back to the prod host). */
export function eigenweltBillingUrl(platformURL: string | null | undefined): string {
  const base = (platformURL ?? EIGENWELT_BOOTSTRAP_PLATFORM_URL).replace(/\/+$/, "");
  return `${base}/billing`;
}

export function eigenweltEntitlementsQueryOptions(input: {
  client: LegalworkServerClient | null;
  workspaceId: string | null;
  enabled?: boolean;
}) {
  listenForNetworkBack();
  return queryOptions({
    queryKey: eigenweltEntitlementsQueryKey(),
    enabled: Boolean(input.enabled !== false && input.client && input.workspaceId),
    staleTime: 20_000,
    // Force a platform refresh: a valid 15-minute access token must not keep
    // serving the previous subscription after the gateway revokes access.
    refetchOnWindowFocus: true,
    // Offline, the server waits between refresh attempts and reconnects by itself
    // when the network is back; this local read only shows it within 5 s.
    refetchInterval: (query) => query.state.data?.offline ? 5_000 : query.state.data?.reconnecting ? 15_000 : 5 * 60_000,
    queryFn: async (): Promise<EigenweltEntitlementsView> => {
      if (!input.client || !input.workspaceId) {
        // The cache entry is shared: a read started with another caller's
        // options that has no client must not turn a signed-in view into "signed out".
        return getReactQueryClient().getQueryData<EigenweltEntitlementsView>(EIGENWELT_ENTITLEMENTS_ROOT)
          ?? { entitlements: null, account: null, platformURL: null, connected: false };
      }
      const reconnect = reconnectRequested;
      reconnectRequested = null;
      const view = await input.client.eigenweltEntitlements(input.workspaceId, { refresh: true, ...(reconnect ? { reconnect } : {}) });
      // Re-read the current local identity after refresh, including sign-out or a revoked feature.
      if (isDesktopRuntime() && input.client.hasHostAccess)
        void getReactQueryClient().invalidateQueries({ queryKey: requestsStartupKey });
      return view;
    },
  });
}

export function useEigenweltEntitlements(input: Parameters<typeof eigenweltEntitlementsQueryOptions>[0]) {
  return useQuery(eigenweltEntitlementsQueryOptions(input));
}
