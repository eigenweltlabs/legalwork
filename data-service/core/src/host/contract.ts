// What the firm-data code may know about the control plane, and who answers
// it: the host. Eigenwelt's platform is the host for the firms it hosts (its
// values come from its sign-in and database); a firm's own data service is
// the host there (its values come from the data token Eigenwelt signs and the
// directory Eigenwelt sends). Either installs itself with installDataHost().

/** The plan features firm-data routes are gated on. */
export const DATA_FEATURES = ["admin_hub", "settings_presets", "org_management", "premium_models", "intake", "org_policies"] as const;
export type DataFeature = (typeof DATA_FEATURES)[number];

/** Whether a feature named on the wire is one the firm-data code knows; others are dropped. */
export function isDataFeature(value: string): value is DataFeature {
  return DATA_FEATURES.some((feature) => feature === value);
}

/** What the firm's subscription allows, decided by the control plane. */
export type DataPlan = {
  /** A paying (or trialing) firm: the plan's data features are on. */
  entitled: boolean;
  features: readonly DataFeature[];
  /** The admin dashboard of the plan (team storage administration). */
  adminDashboard: boolean;
};

/** A signed-in member acting on the firm's data. */
export type DataCaller = {
  userId: string;
  orgId: string;
  orgName: string;
  /** "org:admin" | "org:member", current as of this request or token. */
  orgRole: string;
  /** Signed in on the platform's web pages, not through LegalWork. */
  browser: boolean;
  /** The admin rule of the route that resolved the caller. */
  isAdmin: boolean;
  plan: DataPlan;
};

/** A firm member as the directory knows them. */
export type DataMember = {
  userId: string;
  name: string | null;
  email: string | null;
  role: string;
};

/** Where the platform publishes a firm's calendar feed. */
export type CalendarFeedPlacement = { origin: string };

/** Who a request must come from before a route's database scope opens. */
export type DataRequestMode = "browser" | "member" | "desktop" | "intake" | "anonymous";

/** Whose team storage sign-in a connection is. */
export type ConnectorOwner = { orgId: string; userId: string };

/** Team storage sign-ins held by a connector broker (the platform's), if the host has one. */
export interface TeamStorageConnector {
  accessToken(owner: ConnectorOwner, provider: string, connectionId: string, forceRefresh: boolean): Promise<{ accessToken: string; expiresAt: string | null }>;
  connectionStatus(owner: ConnectorOwner, provider: string, connectionId: string): Promise<unknown>;
  startConnection(owner: ConnectorOwner, provider: string, flowId: string, connectionId?: string): Promise<unknown>;
}

/**
 * Everything the firm-data code asks of where it runs: who is calling, the
 * firm's members, whether the firm is served here, and the database scope of
 * a request. Each caller check keeps its route's credential, admin and error
 * rules wherever it runs.
 */
export interface DataHost {
  /** The tenant database scope of a firm-data route, after the caller's credential is checked. */
  withTenantRequest<Args extends unknown[], Result>(
    handler: (...args: Args) => Promise<Result>,
    mode?: DataRequestMode,
    preflight?: (...args: Args) => Result | undefined,
    onError?: (error: unknown, ...args: Args) => Result | Promise<Result>,
  ): (...args: Args) => Promise<Result>;
  /** A route that works across firms (a public link, a job); it authenticates the operation itself. */
  withServiceRequest<Args extends unknown[], Result>(
    handler: (...args: Args) => Promise<Result>,
    reason: string,
  ): (...args: Args) => Promise<Result>;

  /** Tasks, projects, wikis, Back Office, calendars: a member, admin only in a browser. */
  resolveIntakeCaller(req: Request): Promise<DataCaller>;
  /** Hub routes: a member of a firm whose plan has `requiredFeature`. */
  resolveHubCaller(req: Request, requiredFeature: DataFeature, options?: { allowDesktopAdmin?: boolean }): Promise<DataCaller>;
  /** Team storage routes: admins manage, members read; the sync feed needs LegalWork. */
  storageCaller(req: Request, write?: boolean, sync?: boolean): Promise<DataCaller>;
  /** The Policies page: a firm admin in a browser. */
  policyAdmin(req: Request, write?: boolean): Promise<DataCaller & { canManage: boolean }>;
  /** A member's LegalWork, never a browser. */
  policyMember(req: Request, secrets?: boolean): Promise<DataCaller>;
  /** A firm admin on the web pages, or the plain-text answer to send. */
  requireBrowserOrgAdmin(req: Request): Promise<{ userId: string; orgId: string } | Response>;
  /** Signed in on the web pages, not through LegalWork. */
  isBrowserRequest(req: Request): boolean;
  /** Refuses a browser write from another site. */
  requireSameOrigin(req: Request): void;

  /** The firm's members with a name and email each, as far as the host knows them. */
  loadOrgMembers(orgId: string): Promise<DataMember[]>;
  /** A member's current role, or null once they left the firm. */
  currentMemberRole(orgId: string, userId: string): Promise<string | null>;
  /** A directory read failed upstream; the answer is "try again", never "no". */
  isDirectoryUnavailable(error: unknown): boolean;

  /** Whether the firm's data is served here now and its plan allows it (jobs, public links). */
  firmIsActive(orgId: string): Promise<boolean>;
  /** Whether the firm's data is still served here, for requests that stay open. */
  firmDataServedHere(orgId: string): Promise<boolean>;
  /** Where the firm's data lives now when it moved to its own data service, else null. */
  relocatedFirmDataUrl(orgId: string): Promise<string | null>;
  /** Which database holds the firm's data here, when it can be swapped for another; else null. */
  firmDatasetId(orgId: string): Promise<string | null>;

  /** Records a new calendar subscription link and answers the origin it is published at. */
  placeCalendarFeed(req: Request, feed: { hash: string; orgId: string }): Promise<CalendarFeedPlacement>;
  /** Team storage sign-ins through a connector broker. */
  teamStorageConnector: TeamStorageConnector;
}
