// This data service's own key (docs/data-service.md). An Ed25519 key pair made at its
// first start and kept in its database (table data_service_identity), the
// private half sealed with the firm's key ring. A restore of the database on
// another host, with the same keys, is therefore the same data service.
//
// Eigenwelt knows it by the key's RFC 7638 thumbprint. Every call to Eigenwelt
// carries a token signed with it for exactly that request (method and path,
// one minute); no shared secret exists that could leak.

import { generateKeyPairSync, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { calculateJwkThumbprint, importJWK, SignJWT } from "jose";
import { DATA_PLANE_AUDIENCE, DATA_REQUEST_TOKEN_TYPE, dataServiceFingerprint } from "@teameigenweltlabs/data-service-core/contract";
import { db } from "@teameigenweltlabs/data-service-core/db/client";
import { withServiceDatabase } from "@teameigenweltlabs/data-service-core/db/context";
import { openWithKeyRing, sealWithKeyRing, type EncryptedSecret } from "@teameigenweltlabs/data-service-core/secrets/crypto";

const AAD = Buffer.from("LegalWork.DataService.Identity.v1");
const TOKEN_SECONDS = 60;

export type Identity = {
  /** The key's RFC 7638 thumbprint: how Eigenwelt knows this data service. */
  keyId: string;
  /** The public key as a JWK's `x`. */
  publicKey: string;
  /** What a firm admin compares on the Data service page. */
  fingerprint: string;
  /** A token for one request: its method and path with query, and what else it vouches for (`cid`, `mk`). */
  sign: (method: string, pathAndQuery: string, claims?: Record<string, string>) => Promise<string>;
};

let current: Identity | null = null;

async function identityOf(publicKey: string, privateKey: string): Promise<Identity> {
  const jwk = { kty: "OKP", crv: "Ed25519", x: publicKey };
  const keyId = await calculateJwkThumbprint(jwk, "sha256");
  const signingKey = await importJWK({ ...jwk, d: privateKey }, "EdDSA");
  return {
    keyId,
    publicKey,
    fingerprint: dataServiceFingerprint(keyId),
    sign: async (method, pathAndQuery, claims = {}) => await new SignJWT({ ...claims, htm: method.toUpperCase(), htu: pathAndQuery })
      .setProtectedHeader({ alg: "EdDSA", typ: DATA_REQUEST_TOKEN_TYPE, kid: keyId })
      .setAudience(DATA_PLANE_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${TOKEN_SECONDS}s`)
      .setJti(randomUUID())
      .sign(signingKey),
  };
}

/** Loads this data service's key, making it at the first start. Replicas starting together keep the one that was stored first. */
export async function loadIdentity(): Promise<Identity> {
  const { x: publicKey, d: privateKey } = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  if (!publicKey || !privateKey) throw new Error("cannot make the data service's key");
  const row = await withServiceDatabase("data-service/identity", async () => {
    await db.execute(sql`INSERT INTO data_service_identity (id, public_key, private_key)
      VALUES (1, ${publicKey}, ${JSON.stringify(sealWithKeyRing(privateKey, AAD))}::jsonb) ON CONFLICT (id) DO NOTHING`);
    const result = await db.execute<{ public_key: string; private_key: EncryptedSecret }>(sql`SELECT public_key, private_key FROM data_service_identity WHERE id = 1`);
    return result.rows[0];
  });
  if (!row) throw new Error("the data service's key is missing");
  current = await identityOf(row.public_key, openWithKeyRing(row.private_key, AAD));
  return current;
}

export function requireIdentity(): Identity {
  if (!current) throw new Error("the data service's key is not loaded yet");
  return current;
}

/** Test seam: an identity from a key the test holds. */
export async function setIdentityForTest(publicKey: string, privateKey: string): Promise<Identity> {
  current = await identityOf(publicKey, privateKey);
  return current;
}
