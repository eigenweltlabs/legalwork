// Azure Blob Storage, spoken natively (object-store.ts picks it with the
// STORAGE_AZURE_* settings and loads this module only then).
//
// Keyless: the data service signs in with its managed identity
// (DefaultAzureCredential) and signs links with a user delegation key, so the
// storage account can refuse shared keys altogether. A connection string
// (shared key) is for local tests against Azurite.
//
// An upload link is a Put Block, not a Put Blob: LegalWork uploads with a
// plain PUT and its Content-Length, and Put Blob would also need
// `x-ms-blob-type`, which LegalWork's first sync version does not send. The
// link names one fixed block, and its signature requires that query
// (comp, blockid) and the Content-Length it was made for (`srq`, `srh`):
// storage refuses any other operation or size, as it does for the signed S3
// Content-Length. The block stays uncommitted until the data service first
// looks at the object (size, get or copy) and commits it; from then on it is
// an ordinary blob.

import type { Readable } from "node:stream";
import { DefaultAzureCredential } from "@azure/identity";
import {
  BlobSASPermissions,
  BlobServiceClient,
  generateBlobSASQueryParameters,
  RestError,
  SASProtocol,
  StorageSharedKeyCredential,
  type BlobSASSignatureValues,
  type BlockBlobClient,
  type UserDelegationKey,
} from "@azure/storage-blob";

import { DELETE_CONCURRENCY, DOWNLOAD_LINK_SECONDS, STREAM_PART_BYTES, UPLOAD_LINK_SECONDS, type ObjectStore } from "./object-store.ts";

/** Either the account's URL (keyless) or, for local tests, a connection string. */
export type AzureSettings = { accountUrl: string; connectionString: string; container: string };
/** Where keyless links get their user delegation key: the storage service, or a test's own. */
export type DelegationKeySource = (startsOn: Date, expiresOn: Date) => Promise<UserDelegationKey>;

/** The one block an upload link writes: base64 without padding, so it needs no escaping in a URL. */
export const UPLOAD_BLOCK_ID = Buffer.from("upload").toString("base64");
/** How long a user delegation key is used for; Azure allows up to 7 days. */
const DELEGATION_KEY_MS = 2 * 60 * 60_000;
/** A new key before the old one could expire under a link: longer than any link lasts. */
const DELEGATION_KEY_RENEW_MS = 30 * 60_000;
/** The longest link the data service signs (downloads, and uploads planned by sync v2). */
const LONGEST_LINK_MS = DOWNLOAD_LINK_SECONDS * 1000;
/** A key's start, early enough for storage's clock to be behind ours. */
const CLOCK_SKEW_MS = 5 * 60_000;
/** How long one remove() may take, sign-in included. */
const DELETE_TIMEOUT_MS = 10_000;
/** How long getting a user delegation key may take, retries included. */
const DELEGATION_KEY_TIMEOUT_MS = 10_000;

export function azureStore(settings: AzureSettings, delegationKey?: DelegationKeySource): ObjectStore {
  // Retries after 0, 1 and 3 seconds instead of the SDK's 0, 4 and 12: a failing call fails within seconds.
  const options = { retryOptions: { retryDelayInMs: 1_000 } };
  const service = settings.connectionString
    ? BlobServiceClient.fromConnectionString(settings.connectionString, options)
    : new BlobServiceClient(settings.accountUrl, new DefaultAzureCredential(), options);
  const container = service.getContainerClient(settings.container);
  const blob = (key: string) => container.getBlockBlobClient(key);
  const sign = linkSigner(service, delegationKey ?? ((startsOn, expiresOn) =>
    service.getUserDelegationKey(startsOn, expiresOn, { abortSignal: AbortSignal.timeout(DELEGATION_KEY_TIMEOUT_MS) })));
  const protocol = new URL(service.url).protocol === "https:" ? SASProtocol.Https : SASProtocol.HttpsAndHttp;
  const link = async (key: string, values: Omit<BlobSASSignatureValues, "containerName" | "blobName" | "protocol">, query = "") =>
    `${blob(key).url}?${query}${await sign({ containerName: settings.container, blobName: key, protocol, ...values })}`;
  const expiresIn = (seconds: number) => new Date(Date.now() + seconds * 1000);

  return {
    async put(key, bytes) {
      await blob(key).uploadData(bytes);
    },
    async putStream(key, body: Readable) {
      await blob(key).uploadStream(body, STREAM_PART_BYTES, 2);
    },
    get(key) {
      const target = blob(key);
      return orUpload(target, () => target.downloadToBuffer());
    },
    size(key) {
      const target = blob(key);
      return orUpload(target, async () => (await target.getProperties()).contentLength ?? null);
    },
    async copy(from, to) {
      const source = blob(from);
      // Within the account, authorized as this request is; done at once, so the poll ends at once.
      const copyOnce = async () => { await (await blob(to).beginCopyFromURL(source.url, { intervalInMs: 1000 })).pollUntilDone(); };
      try {
        await copyOnce();
      } catch (error) {
        if (!notFound(error) || !(await commitUpload(source))) throw error;
        await copyOnce();
      }
    },
    async remove(keys, signal) {
      const bounded = AbortSignal.timeout(DELETE_TIMEOUT_MS);
      const abortSignal = signal ? AbortSignal.any([bounded, signal]) : bounded;
      const removeAll = async () => {
        for (let start = 0; start < keys.length; start += DELETE_CONCURRENCY) {
          // Already gone is no error; an upload not committed yet goes with the blob.
          await Promise.all(keys.slice(start, start + DELETE_CONCURRENCY).map((key) => blob(key).deleteIfExists({ deleteSnapshots: "include", abortSignal })));
        }
      };
      // The request's cancellation alone does not bound the sign-in before it.
      let onAbort = () => {};
      const aborted = new Promise<never>((_, reject) => { onAbort = () => reject(abortSignal.reason); });
      if (abortSignal.aborted) onAbort();
      else abortSignal.addEventListener("abort", onAbort, { once: true });
      try {
        await Promise.race([removeAll(), aborted]);
      } finally {
        abortSignal.removeEventListener("abort", onAbort);
      }
    },
    uploadLink(key, size, seconds = UPLOAD_LINK_SECONDS) {
      return link(
        key,
        {
          permissions: BlobSASPermissions.parse("w"),
          expiresOn: expiresIn(seconds),
          requestQueryParameters: { comp: "block", blockid: UPLOAD_BLOCK_ID },
          requestHeaders: { "content-length": String(size) },
        },
        `comp=block&blockid=${UPLOAD_BLOCK_ID}&`,
      );
    },
    // Always a download, never a page: an uploaded HTML file must not open in
    // the browser at the storage account's address.
    downloadLink(key) {
      return link(key, { permissions: BlobSASPermissions.parse("r"), expiresOn: expiresIn(DOWNLOAD_LINK_SECONDS), contentDisposition: "attachment" });
    },
  };
}

function notFound(error: unknown): boolean {
  return error instanceof RestError && error.statusCode === 404;
}

/** `read` of the object, after committing an upload over a link if that is all there is; null without either. */
async function orUpload<T>(target: BlockBlobClient, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (!notFound(error)) throw error;
  }
  return (await commitUpload(target)) ? read() : null;
}

/**
 * Commit what an upload link staged: its one block becomes the blob. False
 * when there is none. With If-None-Match, a blob committed meanwhile (by a
 * request at the same time) stays as it is.
 */
async function commitUpload(target: BlockBlobClient): Promise<boolean> {
  let staged: boolean;
  try {
    staged = ((await target.getBlockList("uncommitted")).uncommittedBlocks ?? []).some((block) => block.name === UPLOAD_BLOCK_ID);
  } catch (error) {
    if (notFound(error)) return false;
    throw error;
  }
  // No block left: a request at the same time may have committed it since this one looked.
  if (!staged) return target.exists();
  try {
    await target.commitBlockList([UPLOAD_BLOCK_ID], { conditions: { ifNoneMatch: "*" } });
  } catch (error) {
    if (!(await target.exists())) throw error;
  }
  return true;
}

/**
 * SAS query strings for links. Keyless: signed with a user delegation key,
 * renewed well before it expires. With a shared key (Azurite): a service SAS,
 * which cannot require the request's headers, so its upload links take any size.
 */
function linkSigner(service: BlobServiceClient, source: DelegationKeySource): (values: BlobSASSignatureValues) => Promise<string> {
  const credential = service.credential;
  if (credential instanceof StorageSharedKeyCredential) {
    return async (values) => generateBlobSASQueryParameters(values, credential).toString();
  }
  let current: { expiresOn: number; key: UserDelegationKey } | null = null;
  let renewal: Promise<UserDelegationKey> | null = null;
  const renew = () => {
    const now = Date.now();
    renewal ??= source(new Date(now - CLOCK_SKEW_MS), new Date(now + DELEGATION_KEY_MS))
      .then((key) => { current = { expiresOn: now + DELEGATION_KEY_MS, key }; return key; })
      .finally(() => { renewal = null; });
    return renewal;
  };
  const delegationKey = async () => {
    const held = current;
    const left = held === null ? 0 : held.expiresOn - Date.now();
    if (held !== null && left >= DELEGATION_KEY_RENEW_MS) return held.key;
    const next = renew();
    if (held === null || left < LONGEST_LINK_MS) return next;
    // The old key signs while it outlasts any link, and the new one comes meanwhile; should that fail, the next link tries again.
    next.catch(() => {});
    return held.key;
  };
  return async (values) => generateBlobSASQueryParameters(values, await delegationKey(), service.accountName).toString();
}
