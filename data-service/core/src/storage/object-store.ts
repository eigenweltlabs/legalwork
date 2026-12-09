// File contents (project documents, task attachments) live in object
// storage: S3-compatible (Google Cloud Storage, MinIO, AWS S3, or any other
// provider that speaks the S3 API), or Azure Blob Storage natively
// (object-store-azure.ts).
//
// Portable on purpose. Only put, get, head, copy and delete of single
// objects, multipart upload of a large stream, and signed links for
// single-object upload and download, are used: the calls every S3-compatible
// provider has. Which objects exist is kept in
// Postgres (each row's `object_key`), never listed from the bucket, and a
// stored object is never rewritten; machines upload below `uploads/`, and
// what they upload is copied into place. Moving to another provider is a copy
// of the bucket and a change of these settings:
//
//   STORAGE_S3_ENDPOINT           e.g. https://storage.googleapis.com
//   STORAGE_S3_REGION             e.g. europe-west3
//   STORAGE_S3_BUCKET
//   STORAGE_S3_ACCESS_KEY_ID      an HMAC key; none on Google Cloud (below)
//   STORAGE_S3_SECRET_ACCESS_KEY
//   STORAGE_GCS_SERVICE_ACCOUNT   optional: on Google Cloud, act as this account
//
// Google Cloud Storage speaks the same S3 interface, and needs no key there:
// without an HMAC key, the platform uses its Google identity (Cloud Run's
// service account, or locally the gcloud application-default login acting as
// STORAGE_GCS_SERVICE_ACCOUNT). Requests carry its token instead of an S3
// signature, and Google signs the links for it. Organizations that forbid
// service account keys need nothing else.
//
// Azure Blob Storage instead of S3, keyless with the managed identity
// (object-store-azure.ts):
//
//   STORAGE_AZURE_ACCOUNT_URL         e.g. https://<account>.blob.core.windows.net
//   STORAGE_AZURE_CONTAINER
//   STORAGE_AZURE_CONNECTION_STRING   only for local tests against Azurite, instead of the URL

import { createHash, randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { GoogleAuth, Impersonated } from "google-auth-library";

export type ObjectStore = {
  put(key: string, bytes: Buffer): Promise<void>;
  /** Uploads a stream of unknown length, in parts once it is large (a firm's data service backs up its database so). */
  putStream(key: string, body: Readable): Promise<void>;
  /** The object's bytes, or null when there is no such object. */
  get(key: string): Promise<Buffer | null>;
  /** The object's size, or null when there is no such object. */
  size(key: string): Promise<number | null>;
  /** Copy an object within the bucket, without the bytes passing through here. */
  copy(from: string, to: string): Promise<void>;
  remove(keys: string[], signal?: AbortSignal): Promise<void>;
  /**
   * A link that uploads exactly `size` bytes to this one object, briefly (`seconds`); storage refuses any other size
   * (Azure with a shared key cannot: the size check of what was uploaded does).
   */
  uploadLink(key: string, size: number, seconds?: number): Promise<string>;
  /** A link that downloads this one object, briefly. */
  downloadLink(key: string): Promise<string>;
};

const SETTINGS = {
  endpoint: "STORAGE_S3_ENDPOINT",
  region: "STORAGE_S3_REGION",
  bucket: "STORAGE_S3_BUCKET",
  accessKeyId: "STORAGE_S3_ACCESS_KEY_ID",
  secretAccessKey: "STORAGE_S3_SECRET_ACCESS_KEY",
} as const;
type S3Settings = Record<keyof typeof SETTINGS, string>;
const GOOGLE_SERVICE_ACCOUNT = "STORAGE_GCS_SERVICE_ACCOUNT";
const AZURE_SETTINGS = {
  accountUrl: "STORAGE_AZURE_ACCOUNT_URL",
  connectionString: "STORAGE_AZURE_CONNECTION_STRING",
  container: "STORAGE_AZURE_CONTAINER",
} as const;
const GOOGLE_HOST = "storage.googleapis.com";

/** Part size of a streamed upload; smaller streams go up in one request. */
export const STREAM_PART_BYTES = 16 * 1024 * 1024;
/** Deletes in flight at once; one request each, as not every provider has the batch call. */
export const DELETE_CONCURRENCY = 8;
/** How long an upload link works: one chunk on a slow line. Links are handed out a few at a time. */
export const UPLOAD_LINK_SECONDS = 5 * 60;
/** How long a download link works: every chunk of a file is fetched with the links of one request. */
export const DOWNLOAD_LINK_SECONDS = 15 * 60;

let cached: { signature: string; store: ObjectStore } | null = null;

const env = (name: string) => process.env[name]?.trim() ?? "";

/** The configured store. Every file content lives there, so it is required. */
export function objectStore(): ObjectStore {
  if (Object.values(AZURE_SETTINGS).some((name) => env(name) !== "")) return azureObjectStore();
  const keyless = env(SETTINGS.accessKeyId) === "" && env(SETTINGS.secretAccessKey) === "";
  const google = keyless && isGoogleEndpoint(env(SETTINGS.endpoint));
  const names = Object.values(SETTINGS);
  const optional = new Set<string>(google ? [SETTINGS.accessKeyId, SETTINGS.secretAccessKey] : []);
  const missing = names.filter((name) => env(name) === "" && !optional.has(name));
  if (missing.length > 0) {
    throw new Error(`Object storage is not configured: ${missing.join(", ")} missing (docs/data-service.md, Object storage).`);
  }
  const signature = [...names, GOOGLE_SERVICE_ACCOUNT].map(env).join("\n");
  if (cached?.signature !== signature) {
    cached = {
      signature,
      store: s3Store(
        {
          endpoint: env(SETTINGS.endpoint),
          region: env(SETTINGS.region),
          bucket: env(SETTINGS.bucket),
          accessKeyId: env(SETTINGS.accessKeyId),
          secretAccessKey: env(SETTINGS.secretAccessKey),
        },
        google ? googleIdentity(env(GOOGLE_SERVICE_ACCOUNT)) : null,
      ),
    };
  }
  return cached.store;
}

/**
 * Azure Blob Storage, with its SDK loaded at the first call: a data service
 * or platform on S3 never loads it.
 */
function azureObjectStore(): ObjectStore {
  const s3 = Object.values(SETTINGS).filter((name) => env(name) !== "");
  if (s3.length > 0) {
    throw new Error(`Object storage: Azure Blob Storage and S3 are both configured; remove ${s3.join(", ")} (docs/data-service.md, Object storage).`);
  }
  const settings = { accountUrl: env(AZURE_SETTINGS.accountUrl), connectionString: env(AZURE_SETTINGS.connectionString), container: env(AZURE_SETTINGS.container) };
  if (settings.container === "") throw new Error(`Object storage is not configured: ${AZURE_SETTINGS.container} missing (docs/data-service.md, Object storage).`);
  if ((settings.accountUrl === "") === (settings.connectionString === "")) {
    throw new Error(`Object storage: set ${AZURE_SETTINGS.accountUrl}, or for local tests ${AZURE_SETTINGS.connectionString}, not both (docs/data-service.md, Object storage).`);
  }
  if (settings.accountUrl !== "" && !(URL.canParse(settings.accountUrl) && new URL(settings.accountUrl).protocol === "https:")) {
    throw new Error(`Object storage: ${AZURE_SETTINGS.accountUrl} must be the account's https:// address (docs/data-service.md, Object storage).`);
  }
  const signature = ["azure", settings.accountUrl, settings.connectionString, settings.container].join("\n");
  if (cached?.signature !== signature) {
    let loaded: Promise<ObjectStore> | null = null;
    const store = () => (loaded ??= import("./object-store-azure.ts").then((azure) => azure.azureStore(settings)));
    cached = {
      signature,
      store: {
        put: async (key, bytes) => (await store()).put(key, bytes),
        putStream: async (key, body) => (await store()).putStream(key, body),
        get: async (key) => (await store()).get(key),
        size: async (key) => (await store()).size(key),
        copy: async (from, to) => (await store()).copy(from, to),
        remove: async (keys, signal) => (await store()).remove(keys, signal),
        uploadLink: async (key, size, seconds) => (await store()).uploadLink(key, size, seconds),
        downloadLink: async (key) => (await store()).downloadLink(key),
      },
    };
  }
  return cached.store;
}

function isGoogleEndpoint(endpoint: string): boolean {
  return URL.canParse(endpoint) && new URL(endpoint).host === GOOGLE_HOST;
}

function s3Store(settings: S3Settings, google: GoogleIdentity | null): ObjectStore {
  const client = new S3Client({
    endpoint: settings.endpoint,
    region: settings.region,
    forcePathStyle: true,
    // With a Google identity the signature is replaced (below); the SDK still wants something to sign with.
    credentials: google
      ? { accessKeyId: "google-identity", secretAccessKey: "google-identity" }
      : { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
    // Newer SDKs send checksum headers by default that not every
    // S3-compatible provider understands (GCS among them).
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  if (google) {
    client.middlewareStack.addRelativeTo(signInWithGoogle(google), {
      relation: "after",
      toMiddleware: "httpSigningMiddleware",
      name: "googleIdentityMiddleware",
    });
  }
  const endpoint = new URL(settings.endpoint);
  const Bucket = settings.bucket;
  const notFound = (error: unknown) => error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404;
  return {
    async put(key, bytes) {
      await client.send(new PutObjectCommand({ Bucket, Key: key, Body: bytes, ContentLength: bytes.byteLength }));
    },
    async putStream(key, body) {
      await new Upload({ client, params: { Bucket, Key: key, Body: body }, partSize: STREAM_PART_BYTES, queueSize: 2 }).done();
    },
    async get(key) {
      try {
        const response = await client.send(new GetObjectCommand({ Bucket, Key: key }));
        return response.Body ? Buffer.from(await response.Body.transformToByteArray()) : null;
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    async size(key) {
      try {
        return (await client.send(new HeadObjectCommand({ Bucket, Key: key }))).ContentLength ?? null;
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    async copy(from, to) {
      // Object names are only [a-z0-9-/], so the source needs no escaping.
      await client.send(new CopyObjectCommand({ Bucket, CopySource: `${Bucket}/${from}`, Key: to }));
    },
    async remove(keys, signal) {
      const bounded = AbortSignal.timeout(10_000);
      const abortSignal = signal ? AbortSignal.any([bounded, signal]) : bounded;
      // SDK HTTP cancellation alone does not bound asynchronous credential
      // middleware (e.g. Google's token lookup before the request is sent).
      await new Promise<void>((resolve, reject) => {
        const aborted = () => reject(abortSignal.reason);
        if (abortSignal.aborted) { aborted(); return; }
        abortSignal.addEventListener("abort", aborted, { once: true });
        const removeAll = async () => {
          for (let start = 0; start < keys.length; start += DELETE_CONCURRENCY) {
            await Promise.all(
              keys.slice(start, start + DELETE_CONCURRENCY).map(async (key) => {
                try {
                  await client.send(new DeleteObjectCommand({ Bucket, Key: key }), { abortSignal });
                } catch (error) {
                  // Already gone. S3 answers 204 here, GCS 404.
                  if (!notFound(error)) throw error;
                }
              }),
            );
          }
        };
        void removeAll().then(resolve, reject).finally(() => abortSignal.removeEventListener("abort", aborted));
      });
    },
    uploadLink(key, size, seconds = UPLOAD_LINK_SECONDS) {
      if (google) {
        return googleSignedLink(google, { endpoint, region: settings.region, bucket: Bucket, key, method: "PUT", seconds, size });
      }
      return getSignedUrl(client, new PutObjectCommand({ Bucket, Key: key, ContentLength: size }), {
        expiresIn: seconds,
        signableHeaders: new Set(["content-length"]),
      });
    },
    // Always a download, never a page: an uploaded HTML file must not open in
    // the browser at the bucket's address.
    downloadLink(key) {
      if (google) {
        return googleSignedLink(google, { endpoint, region: settings.region, bucket: Bucket, key, method: "GET", seconds: DOWNLOAD_LINK_SECONDS, download: true });
      }
      return getSignedUrl(client, new GetObjectCommand({ Bucket, Key: key, ResponseContentDisposition: "attachment" }), { expiresIn: DOWNLOAD_LINK_SECONDS });
    },
  };
}

/**
 * After the S3 client signed a request: signed in with a token instead,
 * storage reads Google's names only, so the S3 signature goes and the copy
 * source keeps its Google name.
 */
function signInWithGoogle(google: GoogleIdentity) {
  return <A extends { request: unknown }, R>(next: (args: A) => Promise<R>) =>
    async (args: A): Promise<R> => {
      if (hasHeaders(args.request)) {
        const headers = args.request.headers;
        for (const name of Object.keys(headers)) {
          if (!name.toLowerCase().startsWith("x-amz-")) continue;
          if (name.toLowerCase() === "x-amz-copy-source") headers["x-goog-copy-source"] = headers[name];
          delete headers[name];
        }
        headers.authorization = `Bearer ${await google.token()}`;
      }
      return next(args);
    };
}

function hasHeaders(request: unknown): request is { headers: Record<string, string> } {
  return typeof request === "object" && request !== null && "headers" in request && typeof request.headers === "object" && request.headers !== null;
}

// --- Google identity ----------------------------------------------------------------

/** Who the platform is to Google Cloud Storage without a key, and how it signs as that account. */
export type GoogleIdentity = {
  email(): Promise<string>;
  token(): Promise<string>;
  /** The base64 signature of `text`, made by Google for the account (IAM signBlob). */
  sign(text: string): Promise<string>;
};

const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const STORAGE_SCOPE = "https://www.googleapis.com/auth/devstorage.read_write";

function required(value: string | null | undefined, what: string): string {
  if (!value) throw new Error(`Google Cloud Storage: no ${what} for the platform's Google identity (docs/data-service.md, Object storage).`);
  return value;
}

/**
 * The application-default credentials: on Cloud Run the service's own
 * account; with `serviceAccount`, that account, acted as through them (they
 * need the Service Account Token Creator role on it).
 */
function googleIdentity(serviceAccount: string): GoogleIdentity {
  const auth = new GoogleAuth({ scopes: [CLOUD_PLATFORM_SCOPE] });
  if (serviceAccount === "") {
    return {
      email: async () => required((await auth.getCredentials()).client_email, "service account"),
      token: async () => required(await auth.getAccessToken(), "access token"),
      sign: (text) => auth.sign(text),
    };
  }
  let acting: Promise<Impersonated> | null = null;
  const client = () =>
    (acting ??= auth.getClient().then((sourceClient) => new Impersonated({ sourceClient, targetPrincipal: serviceAccount, targetScopes: [STORAGE_SCOPE] })));
  return {
    email: async () => serviceAccount,
    token: async () => required((await (await client()).getAccessToken()).token, "access token"),
    sign: async (text) => (await (await client()).sign(text)).signedBlob,
  };
}

/** Percent-encoding as canonical requests want it: all but A-Z a-z 0-9 - . _ ~. */
function encodeStrict(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * A link to one object that Google signed for the identity's account (V4
 * signing, GOOG4-RSA-SHA256), valid `seconds`. An upload link signs the exact
 * `size`: storage refuses a body of any other length.
 */
export async function googleSignedLink(
  identity: GoogleIdentity,
  link: { endpoint: URL; region: string; bucket: string; key: string; method: "GET" | "PUT"; seconds: number; size?: number; now?: Date; download?: boolean },
): Promise<string> {
  const datetime = (link.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const scope = `${datetime.slice(0, 8)}/${link.region}/storage/goog4_request`;
  const headers: [string, string][] =
    link.size === undefined ? [["host", link.endpoint.host]] : [["content-length", String(link.size)], ["host", link.endpoint.host]];
  const signedHeaders = headers.map(([name]) => name).join(";");
  const path = `/${link.bucket}/${link.key.split("/").map(encodeStrict).join("/")}`;
  const query = [
    ["X-Goog-Algorithm", "GOOG4-RSA-SHA256"],
    ["X-Goog-Credential", `${await identity.email()}/${scope}`],
    ["X-Goog-Date", datetime],
    ["X-Goog-Expires", String(link.seconds)],
    ["X-Goog-SignedHeaders", signedHeaders],
    // Sorted after the X-Goog- names, as the canonical query requires.
    ...(link.download ? [["response-content-disposition", "attachment"]] : []),
  ]
    .map(([name, value]) => `${encodeStrict(name)}=${encodeStrict(value)}`)
    .join("&");
  const canonicalRequest = [
    link.method,
    path,
    query,
    headers.map(([name, value]) => `${name}:${value}\n`).join(""),
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = ["GOOG4-RSA-SHA256", datetime, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");
  const signature = Buffer.from(await identity.sign(stringToSign), "base64").toString("hex");
  return `${link.endpoint.origin}${path}?${query}&X-Goog-Signature=${signature}`;
}

/** A fresh object name below `prefix`: a name is never reused for other content. */
export function newObjectKey(prefix: string): string {
  return `${prefix}/${randomUUID()}`;
}

/**
 * Best-effort immediate removal after a committed pointer deletion/update.
 * SQL triggers retain durable work for the scheduled worker, even if this
 * process stops before reaching here. Its idempotent retry also handles 404.
 */
export async function dropObjects(rows: { objectKey: string | null }[]): Promise<void> {
  const keys = rows.flatMap((row) => row.objectKey ? [row.objectKey] : []);
  if (keys.length === 0) return;
  try {
    await objectStore().remove(keys);
  } catch {
    console.error(`object storage: immediate deletion of ${keys.length} object(s) failed; cleanup will retry`);
  }
}
