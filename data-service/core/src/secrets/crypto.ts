// Envelope encryption for team-hub integration secrets (copy-only sharing).
//
// When a member shares an MCP integration WITH its API key, the key is stored
// here encrypted at rest — separate from hub_items.payload, which stays
// secret-free (the findSecretInPayload guard is unchanged). On install the key
// is decrypted and handed ONLY to members on the share's allow-list, who write
// it into their own local config; from then on the integration is fully local
// (sync-only: no runtime dependency on the platform).
//
// AES-256-GCM with versioned keys. HUB_SECRET_ENC_KEY_VERSION selects the
// active key (default 1); HUB_SECRET_ENC_KEY is that active key and historical
// keys remain available as HUB_SECRET_ENC_KEY_V<n> during rotation.
//
// The same key ring also protects desktop virtual keys at rest
// (lib/virtual-key-secret). Each use binds its own additional data, so a
// ciphertext written for one purpose can never be opened as the other.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12; // GCM standard nonce length

function activeKeyVersion(): number {
  const value = Number(process.env.HUB_SECRET_ENC_KEY_VERSION ?? "1");
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("HUB_SECRET_ENC_KEY_VERSION must be a positive integer");
  }
  return value;
}

function key(version: number): Buffer {
  const active = activeKeyVersion();
  const value = version === active
    ? process.env.HUB_SECRET_ENC_KEY ?? process.env[`HUB_SECRET_ENC_KEY_V${version}`]
    : process.env[`HUB_SECRET_ENC_KEY_V${version}`];
  if (!value) throw new Error(`hub secret encryption key version ${version} is not configured`);
  const buf = Buffer.from(value, "base64");
  if (buf.length !== 32) {
    throw new Error(`hub secret encryption key version ${version} must decode to 32 bytes`);
  }
  return buf;
}

/** Whether the active key is configured (deployments without it keep every
 *  feature that would need it on its no-encryption fallback). */
export function secretKeyRingConfigured(): boolean {
  try {
    key(activeKeyVersion());
    return true;
  } catch {
    return false;
  }
}

export type SecretContext = { orgId: string; hubItemId: string; createdByUserId: string };
export type EncryptedSecret = {
  ciphertext: string;
  iv: string;
  authTag: string;
  keyVersion: number;
};

function additionalData(context: SecretContext): Buffer {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      orgId: context.orgId,
      hubItemId: context.hubItemId,
      createdByUserId: context.createdByUserId,
    }),
    "utf8",
  );
}

/** Encrypt under the active key, binding `aad`. All fields are base64. */
export function sealWithKeyRing(plaintext: string, aad: Buffer): EncryptedSecret {
  const keyVersion = activeKeyVersion();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key(keyVersion), iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
    keyVersion,
  };
}

/** Decrypt what {@link sealWithKeyRing} produced under the same `aad`. Throws
 *  if tampered/misconfigured. */
export function openWithKeyRing(enc: EncryptedSecret, aad: Buffer): string {
  const decipher = createDecipheriv(
    ALGORITHM,
    key(enc.keyVersion),
    Buffer.from(enc.iv, "base64"),
  );
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(enc.authTag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(enc.ciphertext, "base64")),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}

/** Encrypt a hub integration secret, bound to its share context. */
export function encryptSecret(plaintext: string, context: SecretContext): EncryptedSecret {
  return sealWithKeyRing(plaintext, additionalData(context));
}

/** Decrypt what {@link encryptSecret} produced. Throws if tampered/misconfigured. */
export function decryptSecret(enc: EncryptedSecret, context: SecretContext): string {
  return openWithKeyRing(enc, additionalData(context));
}

/** Parse the stored `allow` column and decide whether `userId` may copy. */
export function allowPermitsUser(allowJson: string, userId: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(allowJson);
  } catch {
    return false;
  }
  if (parsed === "all") return true;
  return Array.isArray(parsed) && parsed.includes(userId);
}

/** Normalize an `allow` input ("all" | userId[]) to its stored JSON form. */
export function normalizeAllow(allow: "all" | string[]): string {
  if (allow === "all") return '"all"';
  return JSON.stringify([...new Set(allow.map((id) => id.trim()).filter(Boolean))]);
}
