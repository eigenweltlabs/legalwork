import { readEigenweltConnection } from "./eigenwelt-connection-store.js";
import { eigenweltConnectionPlatformUrl, LEGALWORK_CLIENT_HEADERS } from "./eigenwelt-endpoints.js";
import { ensureFreshPlatformToken } from "./eigenwelt-refresh.js";
import type { ServerConfig } from "./types.js";

/**
 * The release each update channel offers, from the platform's desktop state
 * (`GET /api/desktop/state?parts=release`): `{ stable, prerelease, alpha }`,
 * each keyed by `<platform>-<arch>`. Null when the platform cannot answer
 * (signed out, offline, a platform without the part, or the part refused);
 * the desktop updater then walks GitHub's release pages as before and
 * re-checks everything it uses from this answer (release-feeds.mjs).
 */
export async function readDesktopReleaseChannels(config: ServerConfig, fetchImpl: typeof fetch = fetch): Promise<Record<string, unknown> | null> {
  try {
    await ensureFreshPlatformToken(config);
    const connection = await readEigenweltConnection(config);
    const token = connection.platformToken;
    if (!token || !connection.platformURL) return null;
    const response = await fetchImpl(`${eigenweltConnectionPlatformUrl(connection)}/api/desktop/state?parts=release`, {
      headers: { ...LEGALWORK_CLIENT_HEADERS, Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const body: unknown = await response.json();
    if (!isRecord(body) || !isRecord(body.parts)) return null;
    const part = body.parts.release;
    if (!isRecord(part) || part.status !== 200 || !isRecord(part.data) || !isRecord(part.data.channels)) return null;
    return part.data.channels;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
