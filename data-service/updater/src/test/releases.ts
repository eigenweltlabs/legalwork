// A release key for tests, and releases it signs.
import { generateKeyPairSync, sign } from "node:crypto";
import type { SignedDataServiceRelease } from "@teameigenweltlabs/data-service-core/contract";

const pair = generateKeyPairSync("ed25519");
export const testKey = pair.publicKey.export({ format: "jwk" }).x ?? "";
export const digest = (n: number) => n.toString(16).padStart(64, "0");

export function signedRelease(version: string, fields: Record<string, unknown> = {}, key = pair.privateKey): SignedDataServiceRelease {
  const manifest = JSON.stringify({ version, image: `ghcr.io/eigenweltlabs/legalwork-data@sha256:${digest(Number(version.split(".")[1]) + 1)}`,
    minimum: "1.0.0", releasedAt: "2026-12-01T00:00:00.000Z", ...fields });
  return { manifest, signature: sign(null, Buffer.from(manifest), key).toString("base64url") };
}
