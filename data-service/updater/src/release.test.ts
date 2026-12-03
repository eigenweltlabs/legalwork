import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_SERVICE_RELEASE_KEYS } from "@teameigenweltlabs/data-service-core/contract";
import { imageFor, releaseKeys, verifyRelease } from "./release";
import { signedRelease, testKey } from "./test/releases";

beforeEach(() => {
  vi.stubEnv("DATA_SERVICE_RELEASE_PUBLIC_KEYS", testKey);
});

describe("which releases run", () => {
  it("only one the release key signed, byte for byte", () => {
    const release = signedRelease("1.2.0");
    expect(verifyRelease(release)?.version).toBe("1.2.0");
    expect(verifyRelease({ ...release, manifest: release.manifest.replace("1.2.0", "1.3.0") })).toBeNull();
    expect(verifyRelease(signedRelease("1.2.0", {}, generateKeyPairSync("ed25519").privateKey))).toBeNull();
    // Without a configured key: none of ours exists yet, so nothing verifies.
    vi.stubEnv("DATA_SERVICE_RELEASE_PUBLIC_KEYS", "");
    expect(verifyRelease(release)).toBeNull();
  });

  it("a released updater trusts only the keys built into it", () => {
    expect(releaseKeys()).toEqual([testKey]);
    vi.stubGlobal("RELEASE_BUILD", true);
    try {
      expect(releaseKeys()).toBe(DATA_SERVICE_RELEASE_KEYS);
      expect(verifyRelease(signedRelease("1.2.0"))).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the same digest from the firm's mirror", () => {
    const release = verifyRelease(signedRelease("1.2.0"))!;
    expect(imageFor(release, "europe-docker.pkg.dev/firm/ghcr/eigenweltlabs/legalwork-data"))
      .toBe(`europe-docker.pkg.dev/firm/ghcr/eigenweltlabs/legalwork-data${release.image.slice(release.image.indexOf("@"))}`);
  });
});
