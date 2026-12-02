// This data service as data-service-core's host (data-service/core/README.md):
// identity, role and plan come from the data token Eigenwelt signed; members,
// names and intake addresses from the directory Eigenwelt sends. Every caller
// check keeps the platform's credential, admin and error rules. Importing this
// file installs it (the server and the jobs do).

import { and, eq } from "drizzle-orm";
import { installDataHost, type DataCaller, type DataFeature, type DataHost, type DataMember, type DataRequestMode } from "@eigenweltlabs/data-service-core/host";
import { db } from "@eigenweltlabs/data-service-core/db/client";
import { withServiceDatabase, withTenantDatabase } from "@eigenweltlabs/data-service-core/db/context";
import { dataDirMembers, dataDirUsers } from "@eigenweltlabs/data-service-core/db/schema";
import { IntakeError } from "@eigenweltlabs/data-service-core/http/errors";
import { ConnectorError } from "@eigenweltlabs/data-service-core/team-storage/connector-error";
import { enforceHubRateLimit, HubAuthError } from "@eigenweltlabs/data-service-core/hub/errors";
import { OrgPolicyError } from "@eigenweltlabs/data-service-core/org-policy/service";
import type { DataTokenClaims } from "@eigenweltlabs/data-service-core/contract";
import { config } from "../config";
import { serviceState } from "../eigenwelt/state";
import { requestClaims } from "../auth/data-tokens";

const bearerOf = (req: Request) => req.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null;

function callerOf(claims: DataTokenClaims, isAdmin: boolean): DataCaller {
  return {
    userId: claims.sub,
    orgId: claims.org,
    orgName: claims.orgName,
    orgRole: claims.role,
    browser: claims.via === "browser",
    isAdmin,
    plan: { entitled: claims.plan.entitled, features: claims.plan.features as DataFeature[], adminDashboard: claims.plan.adminDashboard },
  };
}

const isOrgAdmin = (claims: DataTokenClaims) => claims.role === "org:admin";

// --- Request scope ------------------------------------------------------------

/** The tenant scope of a firm-data route: the firm and member the data token names. */
function withTenantRequest<Args extends unknown[], Result>(
  handler: (...args: Args) => Promise<Result>,
  mode: DataRequestMode = "member",
  preflight?: (...args: Args) => Result | undefined,
  onError?: (error: unknown, ...args: Args) => Result | Promise<Result>,
) {
  const run = async (...args: Args): Promise<Result> => {
    const rejection = preflight?.(...args);
    if (rejection !== undefined) return rejection;
    const request = args[0] instanceof Request ? args[0] : undefined;
    let identity: { orgId: string | null; userId: string | null } = { orgId: null, userId: null };
    if (mode !== "anonymous" && request) {
      const claims = await requestClaims(request);
      // A browser-only route takes only the platform pages' tokens, a desktop-only one only LegalWork's.
      if (claims && (mode !== "browser" || claims.via === "browser") && (mode !== "desktop" || claims.via === "desktop")) {
        identity = { orgId: claims.org, userId: claims.sub };
      }
    }
    return withTenantDatabase(identity, () => handler(...args));
  };
  if (!onError) return run;
  return (...args: Args): Promise<Result> => run(...args).catch((error: unknown) => onError(error, ...args));
}

function withServiceRequest<Args extends unknown[], Result>(
  handler: (...args: Args) => Promise<Result>,
  reason: string,
) {
  return (...args: Args): Promise<Result> => withServiceDatabase(reason, () => handler(...args));
}

// --- Callers -------------------------------------------------------------------

/** Tasks, projects, wikis, Back Office, calendars: a member, admin only in a browser. */
async function resolveIntakeCaller(req: Request): Promise<DataCaller> {
  if (bearerOf(req) === null) throw new IntakeError(401, "unauthorized", "unauthorized");
  const claims = await requestClaims(req);
  if (!claims) throw new IntakeError(401, "unauthorized", "invalid token");
  // THE invariant: admin only ever means "an admin, on the platform's pages".
  return callerOf(claims, claims.via === "browser" && isOrgAdmin(claims));
}

/** Hub routes: a member of a firm whose plan has `requiredFeature`. */
async function resolveHubCaller(
  req: Request,
  requiredFeature: DataFeature,
  options: { allowDesktopAdmin?: boolean } = {},
): Promise<DataCaller> {
  if (bearerOf(req) === null) throw new HubAuthError(401, "unauthorized");
  const claims = await requestClaims(req);
  if (!claims) throw new HubAuthError(401, "invalid token");
  if (!claims.plan.features.includes(requiredFeature)) {
    throw new HubAuthError(403, `subscription feature ${requiredFeature} required`);
  }
  return callerOf(claims, (claims.via === "browser" || options.allowDesktopAdmin === true) && isOrgAdmin(claims));
}

/** Team storage routes: admins manage, members read; the sync feed needs LegalWork. */
async function storageCaller(req: Request, write = false, sync = false): Promise<DataCaller> {
  const claims = await requestClaims(req);
  // The credential-bearing synchronization feed goes to LegalWork only.
  if (sync && claims?.via !== "desktop") throw new HubAuthError(401, "desktop_token_required");
  const member = await resolveHubCaller(req, "admin_hub", { allowDesktopAdmin: true });
  const caller = { ...member, isAdmin: member.isAdmin && member.plan.adminDashboard };
  enforceHubRateLimit(caller, write ? "write" : sync ? "secret" : "read");
  if (write && !caller.isAdmin) throw new HubAuthError(403, "admin_required");
  return caller;
}

/** The Policies page: a firm admin on the platform's pages. LegalWork never edits the policy. */
async function policyAdmin(req: Request, write = false): Promise<DataCaller & { canManage: boolean }> {
  const claims = await requestClaims(req);
  if (!claims) throw new OrgPolicyError(401, "unauthorized");
  if (claims.via !== "browser") throw new OrgPolicyError(401, "browser_session_required");
  if (write) requirePlatformOrigin(req, () => new OrgPolicyError(403, "invalid_origin"));
  if (!isOrgAdmin(claims)) throw new OrgPolicyError(403, "org_policy_admin_required");
  const caller = callerOf(claims, true);
  enforceHubRateLimit(caller, write ? "write" : "read");
  return { ...caller, canManage: caller.plan.features.includes("org_policies") };
}

/** A member's LegalWork: never the platform's pages. */
async function policyMember(req: Request, secrets = false): Promise<DataCaller> {
  if (bearerOf(req) === null) throw new OrgPolicyError(401, "desktop_token_required");
  const claims = await requestClaims(req);
  if (!claims) throw new OrgPolicyError(401, "unauthorized");
  if (claims.via !== "desktop") throw new OrgPolicyError(401, "desktop_token_required");
  const caller = callerOf(claims, isOrgAdmin(claims));
  enforceHubRateLimit(caller, secrets ? "secret" : "read");
  return caller;
}

/** A firm admin on the platform's pages, or the plain-text answer to send. */
async function requireBrowserOrgAdmin(req: Request): Promise<{ userId: string; orgId: string } | Response> {
  const claims = await requestClaims(req);
  if (!claims || claims.via !== "browser") return new Response("unauthorized", { status: 401 });
  return isOrgAdmin(claims) ? { userId: claims.sub, orgId: claims.org } : new Response("forbidden", { status: 403 });
}

/** Signed in on the platform's pages: their data token says so. */
function isBrowserRequest(req: Request): boolean {
  // The routes that ask have resolved the caller first, so the claims are settled.
  const token = bearerOf(req);
  if (!token) return false;
  const [, payload] = token.split(".");
  try { return JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8")).via === "browser"; } catch { return false; }
}

function requirePlatformOrigin(req: Request, error: () => Error): void {
  const origin = req.headers.get("origin");
  const state = serviceState();
  if (origin !== null && origin !== state?.platformOrigin) throw error();
}

/**
 * Refuses a browser write from any site but the platform's pages. A bearer
 * token is never sent by a browser on its own, so this only narrows who may
 * hold one.
 */
function requireSameOrigin(req: Request): void {
  requirePlatformOrigin(req, () => new HubAuthError(403, "invalid_origin"));
}

// --- Directory -------------------------------------------------------------------

/** The firm's members with a name and email each, as Eigenwelt last sent them. */
async function loadOrgMembers(orgId: string): Promise<DataMember[]> {
  return db
    .select({ userId: dataDirMembers.userId, name: dataDirUsers.name, email: dataDirUsers.email, role: dataDirMembers.role })
    .from(dataDirMembers)
    .leftJoin(dataDirUsers, eq(dataDirUsers.userId, dataDirMembers.userId))
    .where(eq(dataDirMembers.orgId, orgId))
    .orderBy(dataDirUsers.name, dataDirMembers.userId);
}

/** A member's role as of the last directory, or null once they left the firm. */
async function currentMemberRole(orgId: string, userId: string): Promise<string | null> {
  const [row] = await db
    .select({ role: dataDirMembers.role })
    .from(dataDirMembers)
    .where(and(eq(dataDirMembers.orgId, orgId), eq(dataDirMembers.userId, userId)))
    .limit(1);
  return row?.role ?? null;
}

/** The directory is local: a read never waits on Eigenwelt. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function isDirectoryUnavailable(_error: unknown): boolean {
  return false;
}

/** This data service serves its one firm, while the firm's plan is active. */
async function firmIsActive(orgId: string): Promise<boolean> {
  const state = serviceState();
  return state !== null && state.orgId === orgId && state.status === "active" && state.plan.entitled;
}

/** Whether this data service serves the firm now: not once it was disconnected. */
async function firmDataServedHere(orgId: string): Promise<boolean> {
  const state = serviceState();
  return state !== null && state.orgId === orgId && state.status === "active";
}

/** The ID made with this data service's database: it stays with the data, through restarts, restores and new approvals. */
async function firmDatasetId(orgId: string): Promise<string | null> {
  const state = serviceState();
  return state !== null && state.orgId === orgId ? state.datasetId ?? null : null;
}

/** The firm's data is here. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
async function relocatedFirmDataUrl(_orgId: string): Promise<string | null> {
  return null;
}

// --- Calendar feeds ---------------------------------------------------------------

/** Subscription links point at this data service. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
async function placeCalendarFeed(_req: Request, _feed: { hash: string; orgId: string }): Promise<{ origin: string }> {
  return { origin: config.publicUrl() };
}

// --- Team storage through the connector broker -----------------------------------

function brokerUnavailable(): never {
  throw new ConnectorError(409, "connector_unavailable",
    "Team sign-in through Eigenwelt's connector is not available at the firm's own data service. Connect members with their own sign-in.");
}

const teamStorageConnector: DataHost["teamStorageConnector"] = {
  accessToken: async (..._args: unknown[]): Promise<{ accessToken: string; expiresAt: string | null }> => brokerUnavailable(),
  connectionStatus: async (..._args: unknown[]): Promise<never> => brokerUnavailable(),
  startConnection: async (..._args: unknown[]): Promise<never> => brokerUnavailable(),
};

export const dataServiceHost: DataHost = {
  withTenantRequest,
  withServiceRequest,
  resolveIntakeCaller,
  resolveHubCaller,
  storageCaller,
  policyAdmin,
  policyMember,
  requireBrowserOrgAdmin,
  isBrowserRequest,
  requireSameOrigin,
  loadOrgMembers,
  currentMemberRole,
  isDirectoryUnavailable,
  firmIsActive,
  firmDataServedHere,
  relocatedFirmDataUrl,
  firmDatasetId,
  placeCalendarFeed,
  teamStorageConnector,
};

installDataHost(dataServiceHost);
