// Data tokens: what LegalWork and the platform's pages present (docs/data-service.md).
// Checked here alone: our published Ed25519 keys sign them, they name this
// firm, and their member is not on the revocation list Eigenwelt sends.

import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { DATA_TOKEN_AUDIENCE, DataTokenClaimsSchema, type DataTokenClaims } from "@teameigenweltlabs/data-service-core/contract";

type Trust = { issuer: string; jwksUrl: string; orgId: string; keys: JWTVerifyGetKey };

let trust: Trust | null = null;
/** userId → epoch millis before which that member's tokens no longer count. */
const revoked = new Map<string, number>();
const verified = new WeakMap<Request, Promise<DataTokenClaims | null>>();

/** Set once connected; until then no token is accepted. */
export function trustIssuer(input: { issuer: string; jwksUrl: string; orgId: string }, keys?: JWTVerifyGetKey): void {
  // Unchanged trust keeps its cached keys.
  if (!keys && trust?.issuer === input.issuer && trust.jwksUrl === input.jwksUrl && trust.orgId === input.orgId) return;
  trust = {
    issuer: input.issuer,
    jwksUrl: input.jwksUrl,
    orgId: input.orgId,
    // Keys are cached and refetched when a token names one we do not have yet.
    keys: keys ?? createRemoteJWKSet(new URL(input.jwksUrl), { cacheMaxAge: 60 * 60 * 1000, cooldownDuration: 30 * 1000 }),
  };
}

/** Epoch millis before which a member's tokens no longer count. A date that cannot be read revokes all of them. */
export function revokedBeforeMillis(value: string | Date | number): number {
  const time = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
}

export function replaceRevocations(entries: { userId: string; revokedBefore: string | Date | number }[]): void {
  revoked.clear();
  for (const entry of entries) revoked.set(entry.userId, revokedBeforeMillis(entry.revokedBefore));
}

export async function verifyDataToken(token: string): Promise<DataTokenClaims | null> {
  if (!trust) return null;
  try {
    const { payload } = await jwtVerify(token, trust.keys, { issuer: trust.issuer, audience: DATA_TOKEN_AUDIENCE, algorithms: ["EdDSA"] });
    const claims = DataTokenClaimsSchema.parse(payload);
    if (claims.org !== trust.orgId) return null;
    const before = revoked.get(claims.sub);
    if (before !== undefined && claims.iat * 1000 < before) return null;
    return claims;
  } catch {
    return null;
  }
}

/** The verified claims of a request's bearer token, checked once per request. */
export function requestClaims(req: Request): Promise<DataTokenClaims | null> {
  let pending = verified.get(req);
  if (!pending) {
    const token = req.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
    pending = token ? verifyDataToken(token) : Promise.resolve(null);
    verified.set(req, pending);
  }
  return pending;
}

/** Test seam. */
export function resetTokens(): void {
  trust = null;
  revoked.clear();
}
