import { randomUUID } from "node:crypto";
import { settleBackgroundWork } from "./background-work.js";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { EigenweltAccountIdentity, EigenweltDataAccess, EigenweltEntitlements } from "./eigenwelt-auth.js";
import {
  eigenweltPlatformUrl,
  parseEigenweltAccountIdentity,
  parseEigenweltEntitlements,
  validateEigenweltPlatformUrl,
} from "./eigenwelt-auth.js";
import type { ServerConfig } from "./types.js";
import { ensureDir } from "./utils.js";
import { eigenweltConnectionPlatformUrl, validateEigenweltDataUrl } from "./eigenwelt-endpoints.js";
import { invalidateConnectorCredentials } from "./connectors/credential-cache.js";

/**
 * The connected Eigenwelt firm account. Like the paid manifest it unlocks, it
 * is ONE record shared by every workspace: a sign-in from any workspace serves
 * all of them. The tokens are Bearer secrets for the platform APIs and NEVER
 * leave the server: `platformToken` is the short-lived access token;
 * `refreshToken` is the long-lived, rotating refresh token traded for fresh
 * access tokens (see eigenwelt-refresh.ts). Only entitlements + platformURL +
 * a `connected` flag are exposed to the app.
 */

/** The single row's key in the `workspace_id` column (never a workspace id). */
const ACCOUNT_ROW_ID = "eigenwelt-account";

const eigenweltConnections = sqliteTable("eigenwelt_connections", {
  workspaceId: text("workspace_id").primaryKey(),
  entitlementsJson: text("entitlements_json"),
  accountJson: text("account_json"),
  platformUrl: text("platform_url"),
  regionalRouteJson: text("regional_route_json"),
  dataAccessJson: text("data_access_json"),
  platformToken: text("platform_token"),
  refreshToken: text("refresh_token"),
  refreshRequestId: text("refresh_request_id"),
  refreshError: text("refresh_error"),
  platformTokenExpiresAt: integer("platform_token_expires_at"),
  updatedAt: integer("updated_at").notNull(),
});

type EigenweltConnectionRow = {
  entitlementsJson: string | null;
  accountJson: string | null;
  platformUrl: string | null;
  regionalRouteJson: string | null;
  dataAccessJson: string | null;
  platformToken: string | null;
  refreshToken: string | null;
  refreshRequestId: string | null;
  refreshError: string | null;
  platformTokenExpiresAt: number | null;
};

type UpsertValue = {
  workspaceId: string;
  entitlementsJson: string | null;
  accountJson: string | null;
  platformUrl: string | null;
  regionalRouteJson: string | null;
  dataAccessJson: string | null;
  platformToken: string | null;
  refreshToken: string | null;
  refreshRequestId: string | null;
  refreshError: string | null;
  platformTokenExpiresAt: number | null;
  updatedAt: number;
};

type EigenweltConnectionDb = {
  close: () => void;
  get: (workspaceId: string) => EigenweltConnectionRow | undefined;
  upsert: (value: UpsertValue) => void;
  updateIfCurrent: (value: UpsertValue, expected: RefreshSnapshot) => boolean;
  claimRequest: (refreshToken: string, requestId: string) => string | null;
};

export type EigenweltConnection = {
  /** Routing destination; platformURL remains the stable local account identity. */
  regionalPlatformURL?: string | null;
  dataAccess?: EigenweltDataAccess | null;
  entitlements: EigenweltEntitlements | null;
  account: EigenweltAccountIdentity | null;
  platformURL: string | null;
  platformToken: string | null;
  refreshToken: string | null;
  refreshRequestId: string | null;
  refreshError: string | null;
  platformTokenExpiresAt: number | null;
};

/** App-safe view of a connection: entitlements + platformURL, never a token. */
export type EigenweltEntitlementsView = {
  entitlements: EigenweltEntitlements | null;
  account: EigenweltAccountIdentity | null;
  platformURL: string | null;
  /**
   * Whether the firm is signed in with an Eigenwelt account — true when a
   * (secret) token is stored. This is the source of truth for "logged in",
   * INDEPENDENT of how many models the gateway serves, so the app can show the
   * connection even when the platform returns zero models.
   */
  connected: boolean;
  /** A temporary refresh failure; the saved account/plan is still connected. */
  reconnecting?: boolean;
  /** The last refresh could not reach the platform at all: the plan shown is the last known one. */
  offline?: boolean;
};

/** The refresh error recorded when the platform could not be reached or did not answer in time. */
export const EIGENWELT_UNREACHABLE = "network_or_timeout";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type RefreshSnapshot = { refreshToken: string; refreshRequestId: string };

const CREATE_TABLE_SQL =
  "CREATE TABLE IF NOT EXISTS eigenwelt_connections (workspace_id TEXT PRIMARY KEY NOT NULL, entitlements_json TEXT, account_json TEXT, platform_url TEXT, platform_token TEXT, refresh_token TEXT, platform_token_expires_at INTEGER, updated_at INTEGER NOT NULL)";

// Columns added after the table's first release. SQLite has no ADD COLUMN IF
// NOT EXISTS, so each ALTER runs best-effort (throws "duplicate column" once the
// column exists — ignored).
const MIGRATION_COLUMNS = [
  "ALTER TABLE eigenwelt_connections ADD COLUMN regional_route_json TEXT",
  "ALTER TABLE eigenwelt_connections ADD COLUMN refresh_token TEXT",
  "ALTER TABLE eigenwelt_connections ADD COLUMN platform_token_expires_at INTEGER",
  "ALTER TABLE eigenwelt_connections ADD COLUMN account_json TEXT",
  "ALTER TABLE eigenwelt_connections ADD COLUMN refresh_request_id TEXT",
  "ALTER TABLE eigenwelt_connections ADD COLUMN refresh_error TEXT",
  "ALTER TABLE eigenwelt_connections ADD COLUMN data_access_json TEXT",
];

// Earlier builds kept one connection per workspace, so the paid models came
// and went with the workspace that happened to be active. Keep the most
// recently written row (the latest sign-in, refresh or sign-out) as the
// account's, then drop the rest. The DELETE only runs once the copy succeeded.
const ACCOUNT_ROW_MIGRATION = [
  `INSERT OR IGNORE INTO eigenwelt_connections (workspace_id, entitlements_json, account_json, platform_url, platform_token, refresh_token, platform_token_expires_at, updated_at) SELECT '${ACCOUNT_ROW_ID}', entitlements_json, account_json, platform_url, platform_token, refresh_token, platform_token_expires_at, updated_at FROM eigenwelt_connections WHERE workspace_id <> '${ACCOUNT_ROW_ID}' ORDER BY updated_at DESC LIMIT 1`,
  `DELETE FROM eigenwelt_connections WHERE workspace_id <> '${ACCOUNT_ROW_ID}'`,
];

type ConnectionLocation = Pick<ServerConfig, "configPath">;

export function runtimeDbPath(config: ConnectionLocation): string {
  const override = process.env.LEGALWORK_RUNTIME_DB?.trim();
  if (override) return resolve(override);
  const configPath = config.configPath?.trim();
  const configDir = configPath ? dirname(configPath) : join(homedir(), ".config", "legalwork");
  return join(configDir, "runtime.sqlite");
}

async function openDb(path: string): Promise<EigenweltConnectionDb> {
  await ensureDir(dirname(path));
  if (typeof process.versions.bun === "string") {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const sqlite = new Database(path, { create: true });
    sqlite.run("PRAGMA busy_timeout = 5000");
    sqlite.run(CREATE_TABLE_SQL);
    for (const sql of MIGRATION_COLUMNS) {
      try {
        sqlite.run(sql);
      } catch {
        // column already exists
      }
    }
    try {
      for (const sql of ACCOUNT_ROW_MIGRATION) sqlite.run(sql);
    } catch {
      // copy failed: the legacy rows stay, and the next open retries
    }
    const db = drizzle(sqlite);
    return {
      close: () => sqlite.close(),
      get: (workspaceId) =>
        db
          .select()
          .from(eigenweltConnections)
          .where(eq(eigenweltConnections.workspaceId, workspaceId))
          .get(),
      upsert: (value) => {
        const { workspaceId, updatedAt, ...set } = value;
        db
          .insert(eigenweltConnections)
          .values(value)
          .onConflictDoUpdate({
            target: eigenweltConnections.workspaceId,
            set: { ...set, updatedAt },
          })
          .run();
      },
      updateIfCurrent: (value, expected) => {
        const { workspaceId, ...set } = value;
        return db.update(eigenweltConnections).set(set).where(and(
          eq(eigenweltConnections.workspaceId, workspaceId),
          eq(eigenweltConnections.refreshToken, expected.refreshToken),
          eq(eigenweltConnections.refreshRequestId, expected.refreshRequestId),
        )).returning({ id: eigenweltConnections.workspaceId }).get() !== undefined;
      },
      claimRequest: (refreshToken, requestId) => {
        const row = db.update(eigenweltConnections).set({
          refreshRequestId: sql`coalesce(${eigenweltConnections.refreshRequestId}, ${requestId})`,
        }).where(and(eq(eigenweltConnections.workspaceId, ACCOUNT_ROW_ID),
          eq(eigenweltConnections.refreshToken, refreshToken)))
          .returning({ requestId: eigenweltConnections.refreshRequestId }).get();
        return row?.requestId ?? null;
      },
    };
  }
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(path);
  sqlite.exec("PRAGMA busy_timeout = 5000");
  sqlite.exec(CREATE_TABLE_SQL);
  for (const sql of MIGRATION_COLUMNS) {
    try {
      sqlite.exec(sql);
    } catch {
      // column already exists
    }
  }
  try {
    for (const sql of ACCOUNT_ROW_MIGRATION) sqlite.exec(sql);
  } catch {
    // copy failed: the legacy rows stay, and the next open retries
  }
  const get = sqlite.prepare(
    "SELECT entitlements_json AS entitlementsJson, account_json AS accountJson, platform_url AS platformUrl, regional_route_json AS regionalRouteJson, data_access_json AS dataAccessJson, platform_token AS platformToken, refresh_token AS refreshToken, refresh_request_id AS refreshRequestId, refresh_error AS refreshError, platform_token_expires_at AS platformTokenExpiresAt FROM eigenwelt_connections WHERE workspace_id = ?",
  );
  const upsert = sqlite.prepare(
    "INSERT INTO eigenwelt_connections (workspace_id, entitlements_json, account_json, platform_url, regional_route_json, data_access_json, platform_token, refresh_token, refresh_request_id, refresh_error, platform_token_expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id) DO UPDATE SET entitlements_json = excluded.entitlements_json, account_json = excluded.account_json, platform_url = excluded.platform_url, regional_route_json = excluded.regional_route_json, data_access_json = excluded.data_access_json, platform_token = excluded.platform_token, refresh_token = excluded.refresh_token, refresh_request_id = excluded.refresh_request_id, refresh_error = excluded.refresh_error, platform_token_expires_at = excluded.platform_token_expires_at, updated_at = excluded.updated_at",
  );
  const update = sqlite.prepare(
    "UPDATE eigenwelt_connections SET entitlements_json = ?, account_json = ?, platform_url = ?, regional_route_json = ?, data_access_json = ?, platform_token = ?, refresh_token = ?, refresh_request_id = ?, refresh_error = ?, platform_token_expires_at = ?, updated_at = ? WHERE workspace_id = ? AND refresh_token = ? AND refresh_request_id = ?",
  );
  const claim = sqlite.prepare(
    "UPDATE eigenwelt_connections SET refresh_request_id = coalesce(refresh_request_id, ?) WHERE workspace_id = ? AND refresh_token = ? RETURNING refresh_request_id",
  );
  return {
    close: () => sqlite.close(),
    get: (workspaceId) => {
      const row = get.get(workspaceId);
      if (!isRecord(row)) return undefined;
      return {
        entitlementsJson: typeof row.entitlementsJson === "string" ? row.entitlementsJson : null,
        accountJson: typeof row.accountJson === "string" ? row.accountJson : null,
        platformUrl: typeof row.platformUrl === "string" ? row.platformUrl : null,
        regionalRouteJson: typeof row.regionalRouteJson === "string" ? row.regionalRouteJson : null,
        dataAccessJson: typeof row.dataAccessJson === "string" ? row.dataAccessJson : null,
        platformToken: typeof row.platformToken === "string" ? row.platformToken : null,
        refreshToken: typeof row.refreshToken === "string" ? row.refreshToken : null,
        refreshRequestId: typeof row.refreshRequestId === "string" ? row.refreshRequestId : null,
        refreshError: typeof row.refreshError === "string" ? row.refreshError : null,
        platformTokenExpiresAt:
          typeof row.platformTokenExpiresAt === "number" ? row.platformTokenExpiresAt : null,
      };
    },
    upsert: (value) => {
      upsert.run(
        value.workspaceId,
        value.entitlementsJson,
        value.accountJson,
        value.platformUrl,
        value.regionalRouteJson,
        value.dataAccessJson,
        value.platformToken,
        value.refreshToken,
        value.refreshRequestId,
        value.refreshError,
        value.platformTokenExpiresAt,
        value.updatedAt,
      );
    },
    updateIfCurrent: (value, expected) => update.run(
      value.entitlementsJson, value.accountJson, value.platformUrl, value.regionalRouteJson, value.dataAccessJson, value.platformToken,
      value.refreshToken, value.refreshRequestId, value.refreshError, value.platformTokenExpiresAt,
      value.updatedAt, value.workspaceId, expected.refreshToken, expected.refreshRequestId,
    ).changes > 0,
    claimRequest: (refreshToken, requestId) => {
      const row = claim.get(requestId, ACCOUNT_ROW_ID, refreshToken);
      return isRecord(row) && typeof row.refresh_request_id === "string" ? row.refresh_request_id : null;
    },
  };
}

const dbByPath = new Map<string, Promise<EigenweltConnectionDb>>();

/** Release test profile handles before removing their files, including on Windows. */
export async function closeEigenweltConnectionForTests(config: ServerConfig): Promise<void> {
  // What the computer still runs ends before the sign-in it uses closes (background-work.ts).
  await settleBackgroundWork(config);
  const path = runtimeDbPath(config);
  const db = dbByPath.get(path);
  if (!db) return;
  dbByPath.delete(path);
  (await db).close();
}

async function connectionDb(config: ConnectionLocation): Promise<EigenweltConnectionDb> {
  const path = runtimeDbPath(config);
  const existing = dbByPath.get(path);
  if (existing) return existing;
  const db = openDb(path);
  dbByPath.set(path, db);
  return db;
}

function decodeEntitlements(json: string | null): EigenweltEntitlements | null {
  if (!json) return null;
  try {
    return parseEigenweltEntitlements(JSON.parse(json)) ?? null;
  } catch {
    return null;
  }
}

function decodeAccount(json: string | null): EigenweltAccountIdentity | null {
  if (!json) return null;
  try {
    return parseEigenweltAccountIdentity(JSON.parse(json)) ?? null;
  } catch {
    return null;
  }
}

/** Bind routing metadata to the account, including after an older app rewrites
 * this row without knowing about the extra column. */
function decodeRegionalRoute(json: string | null, account: EigenweltAccountIdentity | null): string | null {
  if (!json || !account) return null;
  try {
    const route: unknown = JSON.parse(json);
    return isRecord(route) && route.userId === account.userId && route.orgId === account.orgId && typeof route.platformURL === "string"
      ? route.platformURL : null;
  } catch { return null; }
}

/** The data service route, bound to the account like the regional route. */
function decodeDataAccess(json: string | null, account: EigenweltAccountIdentity | null): EigenweltDataAccess | null {
  if (!json || !account) return null;
  try {
    const value: unknown = JSON.parse(json);
    if (!isRecord(value) || value.userId !== account.userId || value.orgId !== account.orgId) return null;
    if (typeof value.url !== "string" || typeof value.token !== "string" || typeof value.expiresAt !== "number") return null;
    return { url: validateEigenweltDataUrl(value.url), token: value.token, expiresAt: value.expiresAt };
  } catch { return null; }
}

/** Full connection incl. the secret tokens — server-side callers only. */
export async function readEigenweltConnection(config: ConnectionLocation): Promise<EigenweltConnection> {
  const db = await connectionDb(config);
  const row = db.get(ACCOUNT_ROW_ID);
  if (!row) {
    return {
      entitlements: null,
      account: null,
      platformURL: null,
      regionalPlatformURL: null,
      dataAccess: null,
      platformToken: null,
      refreshToken: null,
      refreshRequestId: null,
      refreshError: null,
      platformTokenExpiresAt: null,
    };
  }
  return {
    entitlements: decodeEntitlements(row.entitlementsJson),
    account: decodeAccount(row.accountJson),
    platformURL: row.platformUrl,
    regionalPlatformURL: decodeRegionalRoute(row.regionalRouteJson, decodeAccount(row.accountJson)),
    dataAccess: decodeDataAccess(row.dataAccessJson, decodeAccount(row.accountJson)),
    platformToken: row.platformToken,
    refreshToken: row.refreshToken,
    refreshRequestId: row.refreshRequestId,
    refreshError: row.refreshError,
    platformTokenExpiresAt: row.platformTokenExpiresAt,
  };
}

/** App-safe read: entitlements + platformURL, with the secret tokens stripped. */
/** Startup navigation uses the signed-in profile even before a workspace is connected. */
export async function readStartupRequestsAccount(location: ConnectionLocation) {
  const {account, entitlements, platformToken, refreshToken} = await readEigenweltConnection(location);
  return account && (platformToken || refreshToken) && entitlements?.features.includes("client_mcp") ? account : null;
}

export async function readEigenweltEntitlementsView(config: ServerConfig): Promise<EigenweltEntitlementsView> {
  const connection = await readEigenweltConnection(config);
  const { entitlements, account, platformURL, platformToken, refreshToken, refreshRequestId, refreshError } = connection;
  // Fall back to the configured platform origin (EIGENWELT_PLATFORM_URL) so
  // billing / members / pricing links always point at the instance the app is
  // actually talking to — even before a connection is persisted — instead of
  // the hard-coded production URL. `connected` reflects the stored account, not
  // the model list: a token (access OR refresh) OR entitlements means signed in.
  let safePlatformURL = eigenweltPlatformUrl();
  if (platformURL || connection.regionalPlatformURL) {
    try {
      safePlatformURL = eigenweltConnectionPlatformUrl(connection);
    } catch {
      // Ignore a legacy/tampered stored URL. Server-side traffic and public
      // billing/member links both remain pinned to the configured origin.
    }
  }
  return {
    entitlements,
    account,
    platformURL: safePlatformURL,
    connected: Boolean(platformToken) || Boolean(refreshToken) || entitlements !== null,
    ...((refreshRequestId || refreshError) && refreshToken ? { reconnecting: true } : {}),
    ...(refreshError === EIGENWELT_UNREACHABLE && refreshToken ? { offline: true } : {}),
  };
}

export type WriteEigenweltConnectionInput = {
  /** Internal refresh metadata; never supplied by a browser or connector. */
  regionalPlatformURL?: string | null;
  /** From sign-in and refresh: the firm's own data service, or null when Eigenwelt hosts its data. */
  dataAccess?: EigenweltDataAccess | null;
  entitlements?: EigenweltEntitlements | null;
  account?: EigenweltAccountIdentity | null;
  platformURL?: string | null;
  platformToken?: string | null;
  refreshToken?: string | null;
  refreshRequestId?: string | null;
  refreshError?: string | null;
  /** Epoch millis when `platformToken` expires. */
  accessTokenExpiresAt?: number | null;
};

/**
 * Persist (upsert) the account connection. Only the fields supplied are
 * changed; passing `null` clears a field. Tokens rotate over the connection's
 * life (sign-in, then each refresh), so callers re-write them frequently.
 */
async function persistConnection(
  config: ServerConfig,
  input: WriteEigenweltConnectionInput,
  expected?: RefreshSnapshot,
): Promise<boolean> {
  const db = await connectionDb(config);
  const current = db.get(ACCOUNT_ROW_ID);

  const previousAccount = decodeAccount(current?.accountJson ?? null);
  const identityChanged = input.account !== undefined &&
    (input.account?.orgId !== previousAccount?.orgId || input.account?.userId !== previousAccount?.userId);
  const nextEntitlementsJson =
    input.entitlements === undefined
      ? (identityChanged ? null : current?.entitlementsJson ?? null)
      : input.entitlements === null
        ? null
        : JSON.stringify(input.entitlements);
  const nextAccountJson =
    input.account === undefined
      ? current?.accountJson ?? null
      : input.account === null
        ? null
        : JSON.stringify(input.account);
  const nextPlatformUrl =
    input.platformURL === undefined
      ? current?.platformUrl ?? null
      : input.platformURL
        ? validateEigenweltPlatformUrl(input.platformURL)
        : null;
  const nextPlatformToken =
    input.platformToken === undefined
      ? current?.platformToken ?? null
      : input.platformToken || null;
  const nextRefreshToken =
    input.refreshToken === undefined
      ? current?.refreshToken ?? null
      : input.refreshToken || null;
  const nextExpiresAt =
    input.accessTokenExpiresAt === undefined
      ? current?.platformTokenExpiresAt ?? null
      : input.accessTokenExpiresAt || null;

  const value: UpsertValue = {
    workspaceId: ACCOUNT_ROW_ID,
    entitlementsJson: nextEntitlementsJson,
    accountJson: nextAccountJson,
    platformUrl: nextPlatformUrl,
    // A fresh sign-in/sign-out cannot inherit the previous account's route.
    regionalRouteJson: !expected && (input.account !== undefined || input.platformURL !== undefined || input.platformToken === null || input.refreshToken === null)
      ? null
      : input.regionalPlatformURL === undefined ? current?.regionalRouteJson ?? null
      : input.regionalPlatformURL === null ? null : JSON.stringify({
        platformURL: validateEigenweltPlatformUrl(input.regionalPlatformURL),
        userId: decodeAccount(nextAccountJson)?.userId, orgId: decodeAccount(nextAccountJson)?.orgId,
      }),
    // Like the regional route, a sign-in or sign-out never inherits it.
    dataAccessJson: input.dataAccess === undefined
      ? (!expected && (input.account !== undefined || input.platformURL !== undefined || input.platformToken === null || input.refreshToken === null)
        ? null : current?.dataAccessJson ?? null)
      : input.dataAccess === null ? null : JSON.stringify({
        url: validateEigenweltDataUrl(input.dataAccess.url), token: input.dataAccess.token, expiresAt: input.dataAccess.expiresAt,
        userId: decodeAccount(nextAccountJson)?.userId, orgId: decodeAccount(nextAccountJson)?.orgId,
      }),
    platformToken: nextPlatformToken,
    refreshToken: nextRefreshToken,
    refreshRequestId: input.refreshRequestId === undefined
      ? input.refreshToken === undefined ? current?.refreshRequestId ?? null : null
      : input.refreshRequestId,
    refreshError: input.refreshError === undefined
      ? input.refreshToken === undefined ? current?.refreshError ?? null : null
      : input.refreshError,
    platformTokenExpiresAt: nextExpiresAt,
    updatedAt: Date.now(),
  };
  if (expected) {
    if (!db.updateIfCurrent(value, expected)) return false;
  } else db.upsert(value);
  if (nextAccountJson !== current?.accountJson || nextPlatformUrl !== current?.platformUrl ||
      value.regionalRouteJson !== current?.regionalRouteJson || (!expected && (input.platformToken !== undefined || input.refreshToken !== undefined))) invalidateConnectorCredentials(config);
  if (nextAccountJson !== current?.accountJson || nextPlatformUrl !== current?.platformUrl || Boolean(nextPlatformToken) !== Boolean(current?.platformToken)) {
    const previousAccount = decodeAccount(current?.accountJson ?? null);
    const nextAccount = decodeAccount(nextAccountJson);
    const { backOfficePrincipalKey } = await import("./back-office/principal.js");
    const expectedConnection = nextAccount && nextPlatformUrl && nextPlatformToken ? backOfficePrincipalKey(nextPlatformUrl, nextAccount.orgId, nextAccount.userId) : null;
    const previousPrincipal = previousAccount && current?.platformUrl && current.platformToken ? backOfficePrincipalKey(current.platformUrl, previousAccount.orgId, previousAccount.userId) : null;
    if (previousPrincipal !== expectedConnection) {
      const { reconcileBackOfficeAccounts } = await import("./back-office/accounts.js");
      try { await reconcileBackOfficeAccounts(config, expectedConnection, nextAccount?.orgId ?? null, true); }
      catch {
        // Back Office fails closed on its own routes. Its damaged history must
        // not prevent an already-persisted account change elsewhere in the app.
        console.warn("[back-office] Account saved; Back Office cache reconciliation failed. Back Office remains unavailable until its integrity is restored.");
      }
    }
  }
  return true;
}

export async function writeEigenweltConnection(config: ServerConfig,
  input: WriteEigenweltConnectionInput): Promise<EigenweltEntitlementsView> {
  await persistConnection(config, input);
  return readEigenweltEntitlementsView(config);
}

/** Conditional SQLite update: a delayed response cannot change another session,
 * even if another server process has written the newer connection. */
export async function writeEigenweltConnectionIfCurrent(config: ServerConfig,
  input: WriteEigenweltConnectionInput, expected: RefreshSnapshot): Promise<boolean> {
  return persistConnection(config, input, expected);
}

/** Claim durably before network I/O. Concurrent processes get the same ID. */
export async function claimEigenweltRefreshRequest(config: ServerConfig, refreshToken: string): Promise<string | null> {
  return (await connectionDb(config)).claimRequest(refreshToken, randomUUID());
}

// Keep account writes and asynchronous manifest writes in the same order within
// this server. Network calls stay outside this queue so a new sign-in can proceed.
const mutationQueues = new Map<string, Promise<unknown>>();
export async function withEigenweltConnectionLock<T>(config: ServerConfig, operation: () => Promise<T>): Promise<T> {
  const path = runtimeDbPath(config);
  const previous = mutationQueues.get(path) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(operation);
  mutationQueues.set(path, run);
  try { return await run; }
  finally { if (mutationQueues.get(path) === run) mutationQueues.delete(path); }
}
