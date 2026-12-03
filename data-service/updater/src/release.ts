// Which releases the updater runs: only ones Eigenwelt's release key signed, pinned by
// digest, never older than what runs. The platform only passes them on; this check is
// what makes a compromised platform unable to run anything at the firm.
import { createPublicKey, verify } from "node:crypto";
import {
  DATA_SERVICE_RELEASE_KEYS,
  DataServiceReleaseSchema,
  type DataServiceRelease,
  type SignedDataServiceRelease,
} from "@teameigenweltlabs/data-service-core/contract";

/** Whether this is a released updater (scripts/build.mjs), not a local build or a test. */
export function isReleaseBuild(): boolean {
  return typeof RELEASE_BUILD !== "undefined" && RELEASE_BUILD;
}

/**
 * Our release keys. A local build or a test may trust others instead
 * (DATA_SERVICE_RELEASE_PUBLIC_KEYS); a released updater never does.
 */
export function releaseKeys(): readonly string[] {
  if (isReleaseBuild()) return DATA_SERVICE_RELEASE_KEYS;
  const configured = process.env.DATA_SERVICE_RELEASE_PUBLIC_KEYS?.split(",").map((key) => key.trim()).filter(Boolean);
  return configured?.length ? configured : DATA_SERVICE_RELEASE_KEYS;
}

/** The release, if one of the keys signed exactly these manifest bytes. */
export function verifyRelease(signed: SignedDataServiceRelease, keys = releaseKeys()): DataServiceRelease | null {
  const signature = Buffer.from(signed.signature, "base64url");
  const ok = keys.some((x) => {
    try {
      return verify(null, Buffer.from(signed.manifest, "utf8"), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" }), signature);
    } catch {
      return false;
    }
  });
  if (!ok) return null;
  try {
    const parsed = DataServiceReleaseSchema.safeParse(JSON.parse(signed.manifest));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The image to run: the release's, or the same digest from the firm's mirror (Artifact
 * Registry, a pull-through cache). A digest names the content, whichever registry serves it.
 */
export function imageFor(release: DataServiceRelease, repository: string | null = null): string {
  if (!repository) return release.image;
  const digest = release.image.slice(release.image.indexOf("@"));
  return `${repository.replace(/\/$/, "")}${digest}`;
}
