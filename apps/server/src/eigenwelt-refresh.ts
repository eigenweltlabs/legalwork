import {
  eigenweltConnectionIdentityUrl, eigenweltConnectionPlatformUrl, eigenweltDataTarget, eigenweltRefreshPlatformUrl,
} from "./eigenwelt-endpoints.js";
/** Desktop refresh recovery. The request ID is saved before sending and kept
 * until the rotated credentials are saved, so retries survive sleep/restarts. */
import {
  parseEigenweltAccountIdentity, parseEigenweltDataAccess, parseEigenweltEntitlements,
  validateEigenweltPlatformUrl,
} from "./eigenwelt-auth.js";
import {
  claimEigenweltRefreshRequest, EIGENWELT_UNREACHABLE, readEigenweltConnection, readEigenweltEntitlementsView,
  runtimeDbPath, withEigenweltConnectionLock, writeEigenweltConnection,
  writeEigenweltConnectionIfCurrent,
  type EigenweltConnection, type EigenweltEntitlementsView, type RefreshSnapshot,
} from "./eigenwelt-connection-store.js";
import {
  applyEigenweltPaidManifestModels, applyEigenweltSystemOne,
  clearCachedEigenweltPaidManifest, parseManifestModels,
  refreshEigenweltPaidManifest,
} from "./eigenwelt-paid-manifest.js";
import type { ServerConfig } from "./types.js";

const REFRESH_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const inFlight = new Map<string, { refreshToken: string; run: Promise<string | null> }>();
/**
 * After a refresh that could not reach the platform (or got no usable answer),
 * every caller waits before the next attempt: 10 s, doubling per failure, at
 * most 60 s. Offline, each platform-bound call used to try again at once (44
 * attempts in the first 75 s of an offline launch). A rejected refresh token
 * still signs out at once; a failure never drops the stored session.
 */
const RETRY_FIRST_MS = 10_000;
const RETRY_MAX_MS = 60_000;
const retryAt = new Map<string, { failures: number; at: number }>();
let dataTargetChanged: ((config: ServerConfig) => void) | null = null;

/**
 * What to do when a refresh names another place for the firm's data: its own
 * data service, a new address of it, or the platform again. Sync rounds and
 * the poke stream still aimed at the old place catch up at the new one.
 */
export function onDataTargetChange(handler: (config: ServerConfig) => void): () => void {
  dataTargetChanged = handler;
  return () => {
    if (dataTargetChanged === handler) dataTargetChanged = null;
  };
}

export async function ensureFreshPlatformToken(config: ServerConfig,
  options?: { force?: boolean }): Promise<string | null> {
  const conn = await readEigenweltConnection(config);
  if (!conn.refreshToken) return conn.platformToken;
  // The firm's data token runs out with the platform token or before it; either needs a refresh.
  const expiresAt = Math.min(conn.platformTokenExpiresAt ?? 0, conn.dataAccess?.expiresAt ?? Number.POSITIVE_INFINITY);
  if (!options?.force && !conn.refreshRequestId && conn.platformToken &&
    expiresAt - Date.now() > REFRESH_SKEW_MS) return conn.platformToken;
  const path = runtimeDbPath(config);
  const waiting = retryAt.get(path);
  if (waiting && waiting.at > Date.now()) return conn.platformToken;
  const existing = inFlight.get(path);
  if (existing?.refreshToken === conn.refreshToken) return existing.run;
  const run = doRefresh(config, conn).finally(() => {
    if (inFlight.get(path)?.run === run) inFlight.delete(path);
  });
  inFlight.set(path, { refreshToken: conn.refreshToken, run });
  return run;
}

async function latestToken(config: ServerConfig): Promise<string | null> {
  return (await readEigenweltConnection(config)).platformToken;
}
async function retryLater(config: ServerConfig, expected: RefreshSnapshot, reason: string): Promise<string | null> {
  const failures = (retryAt.get(runtimeDbPath(config))?.failures ?? 0) + 1;
  const delay = Math.min(RETRY_FIRST_MS * 2 ** (failures - 1), RETRY_MAX_MS);
  retryAt.set(runtimeDbPath(config), { failures, at: Date.now() + delay });
  console.warn(`[eigenwelt-refresh] reconnecting: ${reason}; next attempt in ${delay / 1000} s`);
  await writeEigenweltConnectionIfCurrent(config, { refreshError: reason }, expected);
  return latestToken(config);
}
const rejectionCodes = new Set([
  "refresh_token_invalid", "refresh_token_reuse", "refresh_token_expired",
  "refresh_token_revoked", "refresh_token_superseded", "refresh_token_membership", "refresh_token_organization",
]);

async function doRefresh(config: ServerConfig, conn: EigenweltConnection): Promise<string | null> {
  if (!conn.refreshToken) return latestToken(config);
  const requestId = await claimEigenweltRefreshRequest(config, conn.refreshToken);
  if (!requestId) return latestToken(config);
  const expected = { refreshToken: conn.refreshToken, refreshRequestId: requestId };
  let response: Response;
  let payload: unknown;
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    response = await fetch(`${eigenweltConnectionPlatformUrl(conn)}/api/desktop/refresh`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: conn.refreshToken, requestId }),
      signal, redirect: "error",
    });
    // The timeout also covers a response whose body never finishes.
    try { payload = await response.json(); }
    catch (error) {
      if (signal.aborted) throw error;
      payload = null;
    }
  } catch {
    return retryLater(config, expected, EIGENWELT_UNREACHABLE);
  }
  if (response.status === 401) {
    retryAt.delete(runtimeDbPath(config));
    const reason = isRecord(payload) && typeof payload.code === "string" && rejectionCodes.has(payload.code)
      ? payload.code : "refresh_rejected";
    await withEigenweltConnectionLock(config, async () => {
      const cleared = await writeEigenweltConnectionIfCurrent(config, {
        entitlements: null, account: null, platformToken: null, refreshToken: null,
        accessTokenExpiresAt: null,
      }, expected);
      if (cleared) {
        console.warn(`[eigenwelt-refresh] signed out: ${reason}`);
        await clearCachedEigenweltPaidManifest(config);
      }
    });
    return latestToken(config);
  }
  if (!response.ok) return retryLater(config, expected, `http_${response.status}`);
  if (!isRecord(payload) || typeof payload.platformToken !== "string" || !payload.platformToken ||
    typeof payload.refreshToken !== "string" || !payload.refreshToken ||
    typeof payload.accessTokenExpiresAt !== "number" || !Number.isSafeInteger(payload.accessTokenExpiresAt) ||
    payload.accessTokenExpiresAt <= 0) return retryLater(config, expected, "invalid_response");

  const entitlements = parseEigenweltEntitlements(payload.entitlements);
  const account = parseEigenweltAccountIdentity(payload.account);
  let platformURL: string | undefined;
  if (typeof payload.platformURL === "string" && payload.platformURL) {
    try { platformURL = validateEigenweltPlatformUrl(payload.platformURL); }
    catch { console.warn("[eigenwelt-refresh] ignored untrusted platform URL"); }
    // Optional metadata must not change the issuer of rotated credentials.
    if (platformURL !== eigenweltConnectionIdentityUrl(conn)) platformURL = undefined;
  }
  const sameAccount = !account || (account.userId === conn.account?.userId && account.orgId === conn.account?.orgId);
  const regionalPlatformURL = sameAccount ? eigenweltRefreshPlatformUrl(conn, payload.platformToken) : undefined;
  if (regionalPlatformURL && conn.platformURL === null) platformURL = eigenweltConnectionIdentityUrl(conn);
  // Narrow before the async closure, without asserting/casting the payload.
  const platformToken = payload.platformToken;
  const refreshToken = payload.refreshToken;
  const expiresAt = payload.accessTokenExpiresAt;
  const models = payload.models;
  const systemOne = payload.systemOne;
  // The firm's own data service, when it has one; absent means its data is hosted.
  const dataAccess = sameAccount ? parseEigenweltDataAccess(payload.data) : null;
  const dataUrlBefore = eigenweltDataTarget(conn)?.url ?? null;
  let upgraded = false;
  let saved = false;
  await withEigenweltConnectionLock(config, async () => {
    const written = await writeEigenweltConnectionIfCurrent(config, {
      platformToken, refreshToken, accessTokenExpiresAt: expiresAt,
      refreshRequestId: null, refreshError: null,
      ...(entitlements ? { entitlements } : {}), ...(account ? { account } : {}),
      ...(platformURL ? { platformURL } : {}),
      ...(regionalPlatformURL ? { regionalPlatformURL } : {}),
      dataAccess,
    }, expected);
    if (!written) return;
    saved = true;
    retryAt.delete(runtimeDbPath(config));
    upgraded = Boolean(regionalPlatformURL);
    if (Array.isArray(models)) {
      await applyEigenweltPaidManifestModels(config, parseManifestModels(models)).catch(() => undefined);
    }
    await applyEigenweltSystemOne(config, systemOne).catch(() => undefined);
  });
  // Fetch authoritative regional gateway URLs around the existing paid key.
  // Do not guess replacements or hold the connection lock during network I/O.
  if (upgraded) await refreshEigenweltPaidManifest(config).catch(() => undefined);
  if (saved && eigenweltDataTarget(await readEigenweltConnection(config))?.url !== dataUrlBefore) dataTargetChanged?.(config);
  return latestToken(config);
}

export async function readFreshEntitlementsView(config: ServerConfig,
  options?: { force?: boolean }): Promise<EigenweltEntitlementsView> {
  try { await ensureFreshPlatformToken(config, options); }
  catch {
    // A failed local save leaves the persisted request ID available for retry.
    console.warn("[eigenwelt-refresh] refresh storage unavailable");
  }
  return readEigenweltEntitlementsView(config);
}

/** Clear locally first; a slow remote revoke must not erase a later sign-in. */
export async function revokeEigenweltConnection(config: ServerConfig): Promise<void> {
  const conn = await withEigenweltConnectionLock(config, async () => {
    const current = await readEigenweltConnection(config);
    await writeEigenweltConnection(config, {
      entitlements: null, account: null, platformURL: null, platformToken: null,
      refreshToken: null, accessTokenExpiresAt: null,
    });
    await clearCachedEigenweltPaidManifest(config);
    return current;
  });
  if (conn.refreshToken) {
    try {
      const response = await fetch(`${eigenweltConnectionPlatformUrl(conn)}/api/desktop/revoke`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: conn.refreshToken }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: "error",
      });
      await response.body?.cancel();
    } catch {
      console.warn("[eigenwelt-refresh] remote sign-out unavailable");
    }
  }
}
