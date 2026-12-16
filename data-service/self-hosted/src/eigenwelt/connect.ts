// Connecting (docs/data-service.md): this data service asks Eigenwelt to be connected,
// a firm admin approves its code, and every replica takes up the connection the
// one that talks to Eigenwelt stored.

import { sql } from "drizzle-orm";
import type { DataEnrollStatus } from "@teameigenweltlabs/data-service-core/contract";
import { db } from "@teameigenweltlabs/data-service-core/db/client";
import { withServiceDatabase } from "@teameigenweltlabs/data-service-core/db/context";
import { replaceRevocations, trustIssuer } from "../auth/data-tokens";
import { config, VERSION } from "../config";
import { log } from "../log";
import { loadUpdate } from "../updates/updater-api";
import * as platform from "./client";
import { requireIdentity } from "./identity";
import { loadServiceState, saveServiceState, type ServiceState } from "./state";

/** The enrollment waiting for a firm admin's approval, as long as its code is valid. */
let waiting: { id: string; expiresAt: number } | null = null;

/** No connect token to ask with: a firm admin creates one on the Data service page. */
export class ConnectTokenMissingError extends Error {
  readonly code = "connect_token_missing";
  constructor() {
    super("DATA_SERVICE_CONNECT_TOKEN is not set");
  }
}

/** Test seam: forget a waiting enrollment, as a restart does. */
export function resetConnectingForTest(): void {
  waiting = null;
}

/**
 * Loads this data service's connection, or asks Eigenwelt to be connected.
 * It names the connect token a firm admin created (DATA_SERVICE_CONNECT_TOKEN),
 * registers its key and logs a code with its fingerprint; an admin of that
 * firm enters the code on the Data service page, compares the fingerprint and
 * approves. Until then nothing is connected or copied, and this answers null.
 *
 * A disconnected data service asks again the same way. Eigenwelt connects it
 * again only for the firm whose data it holds, and only with the same key.
 */
export async function ensureConnected(): Promise<ServiceState | null> {
  const loaded = await followState();
  if (loaded && loaded.status !== "disabled") return loaded;
  const platformUrl = config.platformUrl();
  if (waiting && waiting.expiresAt <= Date.now()) waiting = null;
  if (!waiting) {
    const identity = requireIdentity();
    const connectToken = config.connectToken();
    if (!connectToken) throw new ConnectTokenMissingError();
    const asked = await platform.enroll(platformUrl, {
      publicKey: identity.publicKey, dataURL: config.publicUrl(), version: VERSION, holdsOrgId: loaded?.orgId ?? null, connectToken,
    });
    // The fingerprint a firm admin compares is this service's own. An answer
    // naming another key means something on the way enrolled in its place.
    if (asked.fingerprint !== identity.fingerprint) {
      log("data_service_connect_refused", { reason: "fingerprint_mismatch", fingerprint: identity.fingerprint, answered: asked.fingerprint });
      throw new Error("Eigenwelt's answer names another key than this data service's: something on the way changed the request. Nothing was connected.");
    }
    waiting = { id: asked.id, expiresAt: Date.parse(asked.expiresAt) };
    log("data_service_connect_code", {
      code: asked.userCode,
      fingerprint: identity.fingerprint,
      expiresAt: asked.expiresAt,
      hint: `A firm admin enters this code at ${platformUrl}/data-service and checks that the fingerprint shown there is this one.`,
    });
  }
  let answer: DataEnrollStatus;
  try {
    answer = await platform.enrollmentStatus(platformUrl, waiting.id);
  } catch (error) {
    // Not approved in time: the next call asks for a new code.
    if (error instanceof platform.PlatformError && (error.status === 404 || error.status === 410)) waiting = null;
    throw error;
  }
  if (answer.status === "pending") return null;
  waiting = null;
  const connection = answer.connection;
  if (loaded && connection.orgId !== loaded.orgId) {
    throw new Error(`this data service holds the data of ${loaded.orgName}; it was approved for another firm`);
  }
  // Whom to trust for the firm's data tokens follows from the platform it was configured with,
  // not from what an answer on the way says: a proxy cannot make it trust other keys.
  const platformOrigin = new URL(platformUrl).origin;
  if (connection.issuer !== platformOrigin || connection.jwksURL !== `${platformOrigin}/api/data-plane/jwks`) {
    throw new Error(`Eigenwelt named ${connection.issuer} for the firm's data tokens, not ${platformOrigin}; check DATA_SERVICE_PLATFORM_URL`);
  }
  const state: ServiceState = {
    orgId: connection.orgId,
    orgName: connection.orgName,
    platformUrl,
    issuer: connection.issuer,
    jwksUrl: connection.jwksURL,
    platformOrigin: connection.platformOrigin,
    connectionId: connection.connectionId,
    status: connection.moveRequired ? "moving" : "active",
    plan: loaded?.plan ?? { entitled: false, features: [], adminDashboard: false },
    directoryHash: null,
    moveProgress: connection.moveRequired ? { table: "", offset: 0 } : null,
  };
  await saveServiceState(state);
  trustIssuer({ issuer: state.issuer, jwksUrl: state.jwksUrl, orgId: state.orgId });
  log(loaded ? "data_service_reconnected" : "data_service_connected", { orgId: state.orgId, orgName: state.orgName, moveRequired: connection.moveRequired });
  return state;
}

/**
 * Takes up what the replica that talks to Eigenwelt stored: the connection, the
 * status, the firm's plan and the revocation list. Null until connected.
 */
export async function followState(): Promise<ServiceState | null> {
  const loaded = await loadServiceState();
  if (loaded) {
    trustIssuer({ issuer: loaded.issuer, jwksUrl: loaded.jwksUrl, orgId: loaded.orgId });
    await loadRevocations();
    // The oldest supported version, as the replica that polls last heard it.
    await loadUpdate();
  }
  return loaded;
}

async function loadRevocations(): Promise<void> {
  const result = await withServiceDatabase("data-service/revocations", async () => await
    db.execute<{ user_id: string; revoked_before: Date | number }>(sql`SELECT user_id, revoked_before FROM data_service_revocations`));
  replaceRevocations(result.rows.map((row) => ({ userId: row.user_id, revokedBefore: row.revoked_before })));
}
