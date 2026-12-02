// The firm-data code's one door to where it runs (./contract.ts). The host
// installs itself once per process, before the first request: Eigenwelt's
// platform for the firms it hosts, a firm's own data service there. Every
// function here asks the installed host at call time, so route modules may
// wrap their handlers when they load.

import type {
  CalendarFeedPlacement,
  ConnectorOwner,
  DataCaller,
  DataFeature,
  DataHost,
  DataMember,
  DataRequestMode,
  TeamStorageConnector,
} from "./contract.ts";

export type * from "./contract.ts";
export { DATA_FEATURES, isDataFeature } from "./contract.ts";

// Kept on the global object: a bundler that loads this module twice (one
// copy per route bundle) still shares one host.
declare global {
  var __eigenweltlabsDataServiceHost: DataHost | undefined;
}

/** Makes `host` answer for the firm-data code in this process. */
export function installDataHost(host: DataHost): void {
  globalThis.__eigenweltlabsDataServiceHost = host;
}

/** The installed host. */
export function dataHost(): DataHost {
  const host = globalThis.__eigenweltlabsDataServiceHost;
  if (!host) throw new Error("No firm-data host is installed: call installDataHost() before serving firm data.");
  return host;
}

export function withTenantRequest<Args extends unknown[], Result>(
  handler: (...args: Args) => Promise<Result>,
  mode: DataRequestMode = "member",
  preflight?: (...args: Args) => Result | undefined,
  onError?: (error: unknown, ...args: Args) => Result | Promise<Result>,
): (...args: Args) => Promise<Result> {
  return (...args: Args) => dataHost().withTenantRequest(handler, mode, preflight, onError)(...args);
}

export function withServiceRequest<Args extends unknown[], Result>(
  handler: (...args: Args) => Promise<Result>,
  reason: string,
): (...args: Args) => Promise<Result> {
  return (...args: Args) => dataHost().withServiceRequest(handler, reason)(...args);
}

export const resolveIntakeCaller = (req: Request): Promise<DataCaller> => dataHost().resolveIntakeCaller(req);
export const resolveHubCaller = (req: Request, requiredFeature: DataFeature, options?: { allowDesktopAdmin?: boolean }): Promise<DataCaller> =>
  dataHost().resolveHubCaller(req, requiredFeature, options);
export const storageCaller = (req: Request, write = false, sync = false): Promise<DataCaller> => dataHost().storageCaller(req, write, sync);
export const policyAdmin = (req: Request, write = false): Promise<DataCaller & { canManage: boolean }> => dataHost().policyAdmin(req, write);
export const policyMember = (req: Request, secrets = false): Promise<DataCaller> => dataHost().policyMember(req, secrets);
export const requireBrowserOrgAdmin = (req: Request): Promise<{ userId: string; orgId: string } | Response> => dataHost().requireBrowserOrgAdmin(req);
export const isBrowserRequest = (req: Request): boolean => dataHost().isBrowserRequest(req);
export const requireSameOrigin = (req: Request): void => dataHost().requireSameOrigin(req);

export const loadOrgMembers = (orgId: string): Promise<DataMember[]> => dataHost().loadOrgMembers(orgId);
export const currentMemberRole = (orgId: string, userId: string): Promise<string | null> => dataHost().currentMemberRole(orgId, userId);
export const isDirectoryUnavailable = (error: unknown): boolean => dataHost().isDirectoryUnavailable(error);

export const firmIsActive = (orgId: string): Promise<boolean> => dataHost().firmIsActive(orgId);
export const firmDataServedHere = (orgId: string): Promise<boolean> => dataHost().firmDataServedHere(orgId);
export const relocatedFirmDataUrl = (orgId: string): Promise<string | null> => dataHost().relocatedFirmDataUrl(orgId);
export const firmDatasetId = (orgId: string): Promise<string | null> => dataHost().firmDatasetId(orgId);

export const placeCalendarFeed = (req: Request, feed: { hash: string; orgId: string }): Promise<CalendarFeedPlacement> =>
  dataHost().placeCalendarFeed(req, feed);

export const teamStorageConnector: TeamStorageConnector = {
  accessToken: (owner: ConnectorOwner, provider: string, connectionId: string, forceRefresh: boolean) =>
    dataHost().teamStorageConnector.accessToken(owner, provider, connectionId, forceRefresh),
  connectionStatus: (owner: ConnectorOwner, provider: string, connectionId: string) =>
    dataHost().teamStorageConnector.connectionStatus(owner, provider, connectionId),
  startConnection: (owner: ConnectorOwner, provider: string, flowId: string, connectionId?: string) =>
    dataHost().teamStorageConnector.startConnection(owner, provider, flowId, connectionId),
};
