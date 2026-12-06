import type { EigenweltEntitlementsView, LegalworkServerClient } from "@/app/lib/legalwork-server";

import { useQuery } from "@tanstack/react-query";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { requestsStartupOptions, useEigenweltEntitlements } from "../connections/eigenwelt-entitlements";

export function requestsAccount(
  client: Pick<LegalworkServerClient, "hasHostAccess"> | null,
  view?: EigenweltEntitlementsView,
) {
  return client?.hasHostAccess && view?.connected && view.entitlements?.features.includes("client_mcp")
    ? view.account
    : null;
}

export function useRequestsAccess(client: LegalworkServerClient | null, workspaceId: string) {
  const local = useQuery(requestsStartupOptions());
  const firm = useEigenweltEntitlements({ client, workspaceId });
  if (isDesktopRuntime() && !local.isError) {
    return {account: (!client || client.hasHostAccess) ? local.data ?? null : null, checking: local.isPending};
  }
  return {account: requestsAccount(client, firm.data), checking: firm.isPending};
}

export function useRequestsAvailable(client: LegalworkServerClient | null, workspaceId: string): boolean {
  return Boolean(useRequestsAccess(client, workspaceId).account);
}
