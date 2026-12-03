/**
 * Google Cloud Storage without a key (object-store.ts): links Google signs
 * for the platform's service account, in the form V4 signing wants; and,
 * when the settings name a Google bucket without an HMAC key (for example
 * `pnpm test:gcs` with .env.gcs-test.local), every call the platform makes,
 * against that bucket.
 */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";

import { googleSignedLink, objectStore, type GoogleIdentity } from "./object-store.ts";

describe("links Google signs for the service account", () => {
  it("sign the exact upload size and the host, as V4 signing wants them", async () => {
    const signed: string[] = [];
    const identity: GoogleIdentity = {
      email: async () => "signer@project.iam.gserviceaccount.com",
      token: async () => "unused",
      sign: async (text) => {
        signed.push(text);
        return Buffer.from("signature").toString("base64");
      },
    };
    const link = await googleSignedLink(identity, {
      endpoint: new URL("https://storage.googleapis.com"),
      region: "europe-west3",
      bucket: "files",
      key: "uploads/p1/abc/0/u1",
      method: "PUT",
      seconds: 300,
      size: 1234,
      now: new Date("2026-09-27T20:00:00.123Z"),
    });

    const query =
      "X-Goog-Algorithm=GOOG4-RSA-SHA256" +
      "&X-Goog-Credential=signer%40project.iam.gserviceaccount.com%2F20260927%2Feurope-west3%2Fstorage%2Fgoog4_request" +
      "&X-Goog-Date=20260927T200000Z&X-Goog-Expires=300&X-Goog-SignedHeaders=content-length%3Bhost";
    const canonicalRequest = [
      "PUT",
      "/files/uploads/p1/abc/0/u1",
      query,
      "content-length:1234\nhost:storage.googleapis.com\n",
      "content-length;host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    expect(signed).toEqual([
      [
        "GOOG4-RSA-SHA256",
        "20260927T200000Z",
        "20260927/europe-west3/storage/goog4_request",
        createHash("sha256").update(canonicalRequest).digest("hex"),
      ].join("\n"),
    ]);
    expect(link).toBe(
      `https://storage.googleapis.com/files/uploads/p1/abc/0/u1?${query}&X-Goog-Signature=${Buffer.from("signature").toString("hex")}`,
    );
  });
});

describe("a Google download link", () => {
  it("signs the download disposition with the link", async () => {
    const identity: GoogleIdentity = {
      email: async () => "signer@project.iam.gserviceaccount.com",
      token: async () => "unused",
      sign: async () => Buffer.from("signature").toString("base64"),
    };
    const link = new URL(await googleSignedLink(identity, {
      endpoint: new URL("https://storage.googleapis.com"), region: "europe-west3", bucket: "files", key: "projects/p1/a",
      method: "GET", seconds: 900, download: true, now: new Date("2026-09-27T20:00:00Z"),
    }));
    expect(link.searchParams.get("response-content-disposition")).toBe("attachment");
    // Signed: it comes before the signature, sorted after the X-Goog- names.
    expect([...link.searchParams.keys()].slice(-2)).toEqual(["response-content-disposition", "X-Goog-Signature"]);
  });
});

const env = (name: string) => process.env[name]?.trim() ?? "";
const googleBucket =
  env("STORAGE_S3_ENDPOINT") === "https://storage.googleapis.com" && env("STORAGE_S3_BUCKET") !== "" && env("STORAGE_S3_ACCESS_KEY_ID") === "";

describe.runIf(googleBucket)("a Google bucket, without a key", () => {
  const run = randomUUID();
  const staged = `uploads/check/${run}`;
  const stored = `projects/check/${run}`;
  const linked = `uploads/check/${run}-link`;
  afterAll(() => objectStore().remove([staged, stored, linked]));

  it("puts, sizes, reads, copies into place and removes objects", async () => {
    const store = objectStore();
    const bytes = Buffer.from(`chunk ${run}`);
    await store.put(staged, bytes);
    expect(await store.size(staged)).toBe(bytes.byteLength);
    expect(await store.get(staged)).toEqual(bytes);
    await store.copy(staged, stored);
    expect(await store.get(stored)).toEqual(bytes);
    await store.remove([staged, stored, `uploads/check/${run}-never-there`]);
    expect(await store.size(staged)).toBeNull();
    expect(await store.get(stored)).toBeNull();
  });

  it("uploads through a link only at the size it signs, and downloads through one", async () => {
    const store = objectStore();
    const bytes = Buffer.from(`linked ${run}`);
    const upload = await store.uploadLink(linked, bytes.byteLength);
    expect((await fetch(upload, { method: "PUT", body: Buffer.concat([bytes, Buffer.from("!")]) })).ok).toBe(false);
    expect((await fetch(upload, { method: "PUT", body: bytes })).status).toBe(200);
    const download = await fetch(await store.downloadLink(linked));
    expect(download.status).toBe(200);
    expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
  });
});
