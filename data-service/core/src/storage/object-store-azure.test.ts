/**
 * Azure Blob Storage (object-store-azure.ts): which settings choose it, the
 * links it hands out; and every call the data service makes, against Azurite
 * (`AZURITE_BLOB_URL`, shared key, `pnpm test:azurite`) or, keyless, a real
 * storage account (`pnpm test:azure` with .env.azure-test.local naming
 * STORAGE_AZURE_ACCOUNT_URL and STORAGE_AZURE_CONTAINER, signed in with
 * `az login` and Storage Blob Data Contributor on the account).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { BlobClient, RestError, type UserDelegationKey } from "@azure/storage-blob";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { objectStore, STREAM_PART_BYTES } from "./object-store.ts";
import { azureStore, UPLOAD_BLOCK_ID } from "./object-store-azure.ts";
import { azureTestStorage, azuriteConnectionString } from "../testing/azure.ts";

const STORAGE_SETTINGS = [
  "STORAGE_S3_ENDPOINT", "STORAGE_S3_REGION", "STORAGE_S3_BUCKET", "STORAGE_S3_ACCESS_KEY_ID", "STORAGE_S3_SECRET_ACCESS_KEY",
  "STORAGE_AZURE_ACCOUNT_URL", "STORAGE_AZURE_CONNECTION_STRING", "STORAGE_AZURE_CONTAINER",
];

/** Only these storage settings, for the rest of the test. */
function useSettings(settings: Record<string, string>) {
  for (const name of STORAGE_SETTINGS) vi.stubEnv(name, settings[name] ?? "");
}

describe("choosing Azure Blob Storage", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("needs only its own settings, and refuses S3's next to them", () => {
    useSettings({ STORAGE_AZURE_ACCOUNT_URL: "https://firm.blob.core.windows.net", STORAGE_AZURE_CONTAINER: "firm-data" });
    expect(() => objectStore()).not.toThrow();
    useSettings({ STORAGE_AZURE_ACCOUNT_URL: "https://firm.blob.core.windows.net", STORAGE_AZURE_CONTAINER: "firm-data", STORAGE_S3_BUCKET: "firm-data" });
    expect(() => objectStore()).toThrow(/both configured; remove STORAGE_S3_BUCKET/);
  });

  it("names what is missing or wrong", () => {
    useSettings({ STORAGE_AZURE_ACCOUNT_URL: "https://firm.blob.core.windows.net" });
    expect(() => objectStore()).toThrow(/STORAGE_AZURE_CONTAINER missing/);
    useSettings({ STORAGE_AZURE_CONTAINER: "firm-data" });
    expect(() => objectStore()).toThrow(/STORAGE_AZURE_ACCOUNT_URL, or for local tests STORAGE_AZURE_CONNECTION_STRING/);
    useSettings({ STORAGE_AZURE_ACCOUNT_URL: "https://firm.blob.core.windows.net", STORAGE_AZURE_CONNECTION_STRING: azuriteConnectionString("http://127.0.0.1:9/devstoreaccount1"), STORAGE_AZURE_CONTAINER: "firm-data" });
    expect(() => objectStore()).toThrow(/not both/);
    useSettings({ STORAGE_AZURE_ACCOUNT_URL: "http://firm.blob.core.windows.net", STORAGE_AZURE_CONTAINER: "firm-data" });
    expect(() => objectStore()).toThrow(/https:\/\/ address/);
  });
});

/** A user delegation key as storage hands it out, for the identity `objectId`. */
const delegationKey = (objectId: string) => async (startsOn: Date, expiresOn: Date): Promise<UserDelegationKey> => ({
  signedObjectId: objectId, signedTenantId: "22222222-2222-2222-2222-222222222222",
  signedStartsOn: startsOn, signedExpiresOn: expiresOn, signedService: "b", signedVersion: "2026-10-06",
  value: Buffer.alloc(32, 7).toString("base64"),
});
const keyless = { accountUrl: "https://firm.blob.core.windows.net", connectionString: "", container: "firm-data" };

describe("Azure links, keyless", () => {
  afterEach(() => vi.useRealTimers());

  it("upload one block of exactly the chunk's size, signed with a user delegation key", async () => {
    const now = new Date();
    const asked = vi.fn(delegationKey("11111111-1111-1111-1111-111111111111"));
    const store = azureStore(keyless, asked);
    const upload = new URL(await store.uploadLink("uploads/projects/p/abc/0/u1", 1234));
    const planned = new URL(await store.uploadLink("uploads/projects/p/abc/1/u2", 99, 900));
    const download = new URL(await store.downloadLink("projects/p/abc/0/u3"));

    expect(`${upload.origin}${upload.pathname}`).toBe("https://firm.blob.core.windows.net/firm-data/uploads/projects/p/abc/0/u1");
    // A plain PUT, as LegalWork's first sync version makes it, is a Put Block of this one block.
    expect(upload.search.startsWith(`?comp=block&blockid=${UPLOAD_BLOCK_ID}&`)).toBe(true);
    expect(Object.fromEntries(upload.searchParams)).toMatchObject({
      sp: "w", sr: "b", spr: "https", sks: "b", skoid: "11111111-1111-1111-1111-111111111111",
      // Storage refuses a request without exactly these: another size, another block, Put Blob or Put Block List.
      srh: "content-length", srq: "comp,blockid",
    });
    expect(upload.searchParams.get("sv")! >= "2026-04-06").toBe(true);
    expect(upload.searchParams.has("st")).toBe(false);
    const expiry = (link: URL) => (Date.parse(link.searchParams.get("se")!) - now.getTime()) / 1000;
    expect(expiry(upload)).toBeGreaterThan(295);
    expect(expiry(upload)).toBeLessThan(305);
    expect(expiry(planned)).toBeGreaterThan(895);
    expect(planned.searchParams.get("sig")).not.toBe(upload.searchParams.get("sig"));

    expect(Object.fromEntries(download.searchParams)).toMatchObject({ sp: "r", sr: "b", spr: "https", rscd: "attachment" });
    expect(download.searchParams.has("comp")).toBe(false);
    expect(expiry(download)).toBeGreaterThan(895);
    expect(expiry(download)).toBeLessThan(905);

    // One key signs them all, valid for longer than any link.
    expect(asked).toHaveBeenCalledTimes(1);
    const [startsOn, expiresOn] = asked.mock.calls[0];
    expect(startsOn.getTime()).toBeLessThan(now.getTime());
    expect(expiresOn.getTime() - now.getTime()).toBeGreaterThan(60 * 60_000);
  });

  it("signs with the old key while a new one cannot be had, as long as it outlasts the link", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const asked = vi.fn(delegationKey("old"));
    const store = azureStore(keyless, asked);
    const signedBy = async () => new URL(await store.downloadLink("projects/p/abc/0/u")).searchParams.get("skoid");
    const unreachable = new Error("storage unreachable");
    expect(await signedBy()).toBe("old");
    // 20 minutes left: time for a new key, and the old one still outlasts a 15-minute link.
    vi.setSystemTime(Date.now() + 100 * 60_000);
    asked.mockRejectedValueOnce(unreachable);
    expect(await signedBy()).toBe("old");
    // 10 minutes left: a link signed with it would stop working early.
    vi.setSystemTime(Date.now() + 10 * 60_000);
    asked.mockRejectedValueOnce(unreachable);
    await expect(signedBy()).rejects.toBe(unreachable);
    asked.mockImplementation(delegationKey("new"));
    expect(await signedBy()).toBe("new");
    expect(await signedBy()).toBe("new");
    expect(asked).toHaveBeenCalledTimes(4);
  });

  it("signs with the old key while the new one is on its way, without waiting for it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const asked = vi.fn(delegationKey("old"));
    const store = azureStore(keyless, asked);
    const signedBy = async () => new URL(await store.downloadLink("projects/p/abc/0/u")).searchParams.get("skoid");
    expect(await signedBy()).toBe("old");
    vi.setSystemTime(Date.now() + 100 * 60_000);
    let arrive: (key: UserDelegationKey) => void = () => {};
    asked.mockImplementationOnce(() => new Promise((resolve) => { arrive = resolve; }));
    // One request for the new key, however many links are signed meanwhile.
    expect(await signedBy()).toBe("old");
    expect(await signedBy()).toBe("old");
    expect(asked).toHaveBeenCalledTimes(2);
    arrive(await delegationKey("new")(new Date(), new Date()));
    await new Promise((resolve) => setImmediate(resolve));
    expect(await signedBy()).toBe("new");
    expect(asked).toHaveBeenCalledTimes(2);
  });
});

/** Every call the data service makes, against one container. `pinned`: links refuse another size (keyless only). */
function storeCalls({ settings, pinned, prepare }: NonNullable<ReturnType<typeof azureTestStorage>>) {
  const run = randomUUID();
  const keys: string[] = [];
  const key = (name: string) => {
    keys.push(`uploads/check/${run}/${name}`, `projects/check/${run}/${name}`);
    return { staged: `uploads/check/${run}/${name}`, stored: `projects/check/${run}/${name}` };
  };

  beforeAll(async () => {
    useSettings(settings);
    await prepare();
  });
  afterAll(async () => {
    await objectStore().remove(keys);
    vi.unstubAllEnvs();
  });

  it("puts, sizes, reads, copies into place and removes objects", async () => {
    const store = objectStore();
    const { staged, stored } = key("direct");
    const bytes = Buffer.from(`chunk ${run}`);
    await store.put(staged, bytes);
    expect(await store.size(staged)).toBe(bytes.byteLength);
    expect(await store.get(staged)).toEqual(bytes);
    await store.copy(staged, stored);
    expect(await store.get(stored)).toEqual(bytes);
    await store.remove([staged, stored, `uploads/check/${run}/never-there`]);
    expect(await store.size(staged)).toBeNull();
    expect(await store.get(stored)).toBeNull();
    await expect(store.copy(staged, stored)).rejects.toThrow();
  });

  it("takes a plain PUT over an upload link, as both sync versions send it, and counts it once looked at", async () => {
    const store = objectStore();
    const v1 = key("v1");
    const bytes = randomBytes(64 * 1024);
    // The first version: PUT and the body, nothing else.
    const put = await fetch(await store.uploadLink(v1.staged, bytes.byteLength), { method: "PUT", body: bytes });
    expect(put.status, await put.text()).toBe(201);
    // Twice at once, as a confirm and a commit of the same chunk may.
    expect(await Promise.all([store.size(v1.staged), store.size(v1.staged)])).toEqual([bytes.byteLength, bytes.byteLength]);
    await store.copy(v1.staged, v1.stored);
    expect(await store.get(v1.stored)).toEqual(bytes);
    // A link still valid afterwards cannot change what was counted.
    await fetch(await store.uploadLink(v1.staged, 3), { method: "PUT", body: Buffer.from("new") });
    expect(await store.size(v1.staged)).toBe(bytes.byteLength);
    // Removed, the next upload counts (Back Office removes bytes that do not match).
    await store.remove([v1.staged]);
    expect((await fetch(await store.uploadLink(v1.staged, 3), { method: "PUT", body: Buffer.from("new") })).status).toBe(201);
    expect(await store.get(v1.staged)).toEqual(Buffer.from("new"));

    // The second version: the plan's method and headers.
    const v2 = key("v2");
    const planned = { method: "PUT", headers: { "content-length": String(bytes.byteLength) } };
    expect((await fetch(await store.uploadLink(v2.staged, bytes.byteLength, 900), { ...planned, body: bytes })).status).toBe(201);
    // A copy commits the upload too, if nothing looked at it before.
    await store.copy(v2.staged, v2.stored);
    expect(await store.get(v2.stored)).toEqual(bytes);

    // Back Office: LegalWork names the type too, and the data service reads the staged object itself.
    const attachment = key("back-office");
    const sent = await fetch(await store.uploadLink(attachment.staged, bytes.byteLength), {
      method: "PUT", headers: { "Content-Type": "application/octet-stream", "Content-Length": String(bytes.byteLength) }, body: bytes,
    });
    expect(sent.status).toBe(201);
    expect(await store.get(attachment.staged)).toEqual(bytes);

    // Downloads come as a file.
    const download = await fetch(await store.downloadLink(v1.stored));
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toBe("attachment");
    expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
  });

  it("counts an upload that a request at the same time committed first", async () => {
    const store = objectStore();
    const { staged } = key("race");
    const bytes = Buffer.from("0123456789");
    expect((await fetch(await store.uploadLink(staged, bytes.byteLength), { method: "PUT", body: bytes })).status).toBe(201);
    expect(await store.size(staged)).toBe(bytes.byteLength);
    // This request found no object yet; by its next look the other one has committed the block.
    const late = vi.spyOn(BlobClient.prototype, "getProperties").mockRejectedValueOnce(new RestError("The specified blob does not exist.", { statusCode: 404 }));
    try {
      expect(await store.size(staged)).toBe(bytes.byteLength);
    } finally {
      late.mockRestore();
    }
  });

  it("leaves a staged upload of the wrong size to the size check, and removes it whole", async () => {
    const store = objectStore();
    const { staged } = key("wrong");
    const link = await store.uploadLink(staged, 10);
    const put = await fetch(link, { method: "PUT", body: Buffer.from("eleven byte") });
    if (pinned) {
      // Storage itself refuses it, and any operation but this one block.
      expect(put.status).toBe(403);
      expect((await fetch(link.replace(/comp=block&blockid=[^&]+&/, ""), { method: "PUT", body: Buffer.from("0123456789"), headers: { "x-ms-blob-type": "BlockBlob" } })).status).toBe(403);
      expect(await store.size(staged)).toBeNull();
    } else {
      // A shared key's link cannot require the size: the confirm refuses it.
      expect(put.status).toBe(201);
      expect(await store.size(staged)).toBe(11);
    }
    await store.remove([staged]);
    expect(await store.size(staged)).toBeNull();
    // Removing an upload nobody looked at yet takes its block along.
    expect((await fetch(await store.uploadLink(staged, 10), { method: "PUT", body: Buffer.from("0123456789") })).status).toBe(201);
    await store.remove([staged]);
    expect(await store.get(staged)).toBeNull();
  });

  it("streams a backup up in parts", async () => {
    const store = objectStore();
    const { stored } = key("backup");
    const bytes = randomBytes(STREAM_PART_BYTES + 1024);
    await store.putStream(stored, Readable.from([bytes.subarray(0, 1000), bytes.subarray(1000)]));
    expect(await store.size(stored)).toBe(bytes.byteLength);
    expect((await store.get(stored))?.equals(bytes)).toBe(true);
  });
}

const azure = azureTestStorage();
describe.runIf(azure !== null)(azure?.pinned ? "an Azure storage account, keyless" : "Azure Blob Storage on Azurite, with a shared key", { timeout: 120_000 }, () => {
  if (azure) storeCalls(azure);
});
