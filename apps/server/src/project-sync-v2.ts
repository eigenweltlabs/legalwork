import { open, stat } from "node:fs/promises";
import { z } from "zod";

import { intakeRequest, type IntakeClient } from "./eigenwelt-intake.js";
import { fileSchema, parsed } from "./eigenwelt-projects.js";
import { ApiError } from "./errors.js";
import { platformBusyMs } from "./platform-answer-timeout.js";
import { eachLimited, type BatchDelete, type BatchOutcome, type BatchPut, type BatchRemote } from "./project-file-sync.js";

/**
 * Project sync, second version: a round's uploads and deletions go to the
 * firm in batches of up to 500 files. Per batch one `plan` request says what
 * the firm lacks and hands out storage links for exactly that, the bytes go
 * straight to storage over those links, eight at a time, and one `commit`
 * request writes the whole batch in one transaction, by the same revision
 * rules as the first version. A rename is a delete and a put of the same
 * content in one commit: nothing is uploaded or copied again.
 *
 * A server offers it or not: the first plan per server is an empty one. One
 * without it (404) is served the first version, as before, and asked again
 * after a while; so are firms whose own data service does not have it yet.
 * The contract: plan/inputs/sync-v2-protocol.md of the performance lab,
 * served by data-service-core 0.2.0 (`core/src/projects/http/sync-routes.ts`).
 */

const limitsSchema = z.object({
  maxFiles: z.number().int().positive(),
  maxLinks: z.number().int().positive(),
  maxBodyBytes: z.number().int().positive(),
  chunkBytes: z.number().int().positive(),
  maxFileBytes: z.number().int().positive(),
  uploadConcurrency: z.number().int().positive(),
});
export type SyncLimits = z.infer<typeof limitsSchema>;

const chunkSchema = z.object({
  index: z.number().int().nonnegative(),
  size: z.number().int().nonnegative(),
  url: z.string().url(),
  method: z.string(),
  headers: z.record(z.string(), z.string()),
});
type Chunk = z.infer<typeof chunkSchema>;

const planSchema = z.object({
  protocol: z.number(),
  limits: limitsSchema,
  files: z.array(z.object({
    path: z.string(),
    status: z.string(),
    chunks: z.array(chunkSchema).optional(),
    code: z.string().optional(),
    message: z.string().optional(),
  })),
});

const commitSchema = z.object({
  protocol: z.number(),
  seq: z.number(),
  results: z.array(z.object({
    path: z.string(),
    status: z.string(),
    current: fileSchema.nullable().optional(),
    missing: z.array(z.number().int()).optional(),
    code: z.string().optional(),
    message: z.string().optional(),
  })),
});

/** A server without the second version is asked again after this long. */
const V1_RECHECK_MS = 30 * 60_000;
/** Plans per file before it waits for the next round (links expired, `later`, incomplete). */
const MAX_PLANS = 3;
/** Body budget for one request, below the server's 1 MiB. */
const BODY_SHARE = 0.8;

/** Per server address: what it answered to the empty plan. */
const servers = new Map<string, { limits: SyncLimits | null; at: number }>();

const base = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/sync`;

/** For the tests: forget what every server answered. */
export function forgetProjectSyncProtocols(): void {
  servers.clear();
}

/**
 * The second version's limits when the server behind this client offers it,
 * null when it does not (or could not be asked now: the first version then
 * serves this round, and the next one asks again).
 */
export async function projectSyncV2Limits(client: IntakeClient, projectId: string): Promise<SyncLimits | null> {
  const known = servers.get(client.platformURL);
  if (known && (known.limits !== null || Date.now() - known.at < V1_RECHECK_MS)) return known.limits;
  try {
    const answer = parsed(planSchema, await intakeRequest(client, "POST", `${base(projectId)}/plan`, { files: [] }));
    const limits = answer.protocol === 2 ? answer.limits : null;
    servers.set(client.platformURL, { limits, at: Date.now() });
    return limits;
  } catch (error) {
    // No such route: a server from before the second version.
    if (error instanceof ApiError && error.status === 404) {
      servers.set(client.platformURL, { limits: null, at: Date.now() });
      return null;
    }
    client.signal?.throwIfAborted();
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) throw error;
    return null;
  }
}

/** The second version for one project, as the batch interface of project-file-sync.ts. */
export function projectSyncV2(client: IntakeClient, projectId: string, limits: SyncLimits): BatchRemote {
  return { apply: (puts, deletes) => applyBatches(client, projectId, limits, puts, deletes) };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/**
 * One request of the protocol, with its retries: busy (429) after 2–10 s, or the time the firm named if that is longer, a
 * failing server (5xx answer) after 1, 2, 4, 8 s. An unreachable one is the
 * round's to report, as in the first version. The token is asked for anew per
 * request (a long round outlives it); a 401 refreshes it once (intakeFetch).
 */
async function call(client: IntakeClient, path: string, body: unknown): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    if (client.renew) client.platformToken = (await client.renew(false).catch(() => null)) ?? client.platformToken;
    try {
      return await intakeRequest(client, "POST", path, body);
    } catch (error) {
      client.signal?.throwIfAborted();
      if (!(error instanceof ApiError) || attempt >= 5 || error.code === "intake_unreachable") throw error;
      if (error.status === 404) servers.delete(client.platformURL);
      if (error.status === 429) await sleep(Math.max(2_000 + Math.random() * 8_000, platformBusyMs(client.platformURL)), client.signal);
      else if (error.status >= 500) await sleep(1_000 * 2 ** (attempt - 1), client.signal);
      else throw error;
    }
  }
}

async function readRange(path: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
  const handle = await open(path, "r");
  try {
    const bytes = new Uint8Array(length);
    const { bytesRead } = await handle.read(bytes, 0, length, offset);
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * One chunk straight to storage over its link: exactly the method, URL and
 * headers the plan named. Network trouble and busy storage are retried on the
 * same link (0.5, 1, 2 s); a refused link (400/403: expired, say) is planned again.
 */
async function putChunk(put: BatchPut, chunk: Chunk, chunkBytes: number, signal?: AbortSignal): Promise<"ok" | "replan" | "changed" | "failed"> {
  const bytes = await readRange(put.abs, chunk.index * chunkBytes, chunk.size);
  if (bytes.byteLength !== chunk.size) return "changed";
  for (let attempt = 0; ; attempt++) {
    let status = 0;
    try {
      const response = await fetch(chunk.url, { method: chunk.method, headers: chunk.headers, body: bytes, signal, redirect: "error" });
      status = response.status;
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof Error)) throw error;
    }
    if (status >= 200 && status < 300) return "ok";
    if (status === 400 || status === 403) return "replan";
    if (attempt >= 3) return "failed";
    await sleep(500 * 2 ** attempt, signal);
  }
}

/** A JSON size estimate of one operation, to keep a batch below the server's body limit. */
function weight(path: string): number {
  return Buffer.byteLength(path) + 260;
}

async function applyBatches(
  client: IntakeClient,
  projectId: string,
  limits: SyncLimits,
  puts: BatchPut[],
  deletes: BatchDelete[],
): Promise<Map<string, BatchOutcome>> {
  const signal = client.signal;
  const outcomes = new Map<string, BatchOutcome>();
  const plans = new Map<string, number>();
  const lastMissing = new Map<string, string>();
  let maxFiles = Math.min(limits.maxFiles, 500);
  const bodyBudget = limits.maxBodyBytes * BODY_SHARE;
  let putQueue = [...puts];
  let deleteQueue = [...deletes];
  const again = (put: BatchPut, detail: string) => {
    const count = (plans.get(put.key) ?? 0) + 1;
    plans.set(put.key, count);
    if (count >= MAX_PLANS) outcomes.set(put.key, { status: "retry", detail });
    else putQueue.push(put);
  };

  while (putQueue.length > 0 || deleteQueue.length > 0) {
    signal?.throwIfAborted();
    // One batch: puts first, then the deletes that are their renames (same content, one commit), then other deletes.
    const batchPuts: BatchPut[] = [];
    let used = 0;
    while (putQueue.length > 0 && batchPuts.length < maxFiles && used + weight(putQueue[0].path) <= bodyBudget) {
      const put = putQueue.shift();
      if (!put) break;
      batchPuts.push(put);
      used += weight(put.path);
    }
    const contents = new Set(batchPuts.map((put) => put.sha256));
    const ordered = [...deleteQueue.filter((entry) => contents.has(entry.ifMatch)), ...deleteQueue.filter((entry) => !contents.has(entry.ifMatch))];
    const batchDeletes: BatchDelete[] = [];
    for (const entry of ordered) {
      if (batchPuts.length + batchDeletes.length >= maxFiles || used + weight(entry.path) > bodyBudget) break;
      batchDeletes.push(entry);
      used += weight(entry.path);
    }
    const taken = new Set(batchDeletes);
    deleteQueue = deleteQueue.filter((entry) => !taken.has(entry));

    let planned: z.infer<typeof planSchema>["files"] = [];
    if (batchPuts.length > 0) {
      try {
        planned = parsed(planSchema, await call(client, `${base(projectId)}/plan`, {
          files: batchPuts.map((put) => ({ path: put.path, sha256: put.sha256, size: put.size, ifMatch: put.ifMatch })),
        })).files;
      } catch (error) {
        if (error instanceof ApiError && error.status === 413 && maxFiles > 1) {
          // Too big after all: smaller batches.
          maxFiles = Math.max(1, Math.floor(batchPuts.length / 2));
          putQueue = [...batchPuts, ...putQueue];
          deleteQueue = [...batchDeletes, ...deleteQueue];
          continue;
        }
        throw error;
      }
      if (planned.length !== batchPuts.length) {
        throw new ApiError(502, "intake_bad_response", "The sync plan did not answer every file.");
      }
    }

    // What to send, file by file.
    const toCommit: BatchPut[] = [];
    const uploads: { put: BatchPut; chunk: Chunk }[] = [];
    planned.forEach((answer, at) => {
      const put = batchPuts[at];
      switch (answer.status) {
        case "same":
          outcomes.set(put.key, { status: "synced" });
          return;
        case "conflict":
          outcomes.set(put.key, { status: "conflict" });
          return;
        case "rejected":
          outcomes.set(put.key, { status: "rejected", tooLarge: answer.code === "too_large", detail: answer.message ?? answer.code ?? "rejected" });
          return;
        case "upload":
          toCommit.push(put);
          for (const chunk of answer.chunks ?? []) uploads.push({ put, chunk });
          return;
        default:
          // `later` (the batch's link budget is used up), or a status from a newer server.
          again(put, "planned again later");
      }
    });

    const failed = new Map<string, "replan" | "changed" | "failed">();
    await eachLimited(uploads, Math.max(1, Math.min(limits.uploadConcurrency, 8)), async ({ put, chunk }) => {
      if (failed.has(put.key)) return;
      const sent = await putChunk(put, chunk, limits.chunkBytes, signal);
      if (sent !== "ok") failed.set(put.key, sent);
    });

    // A file saved again while it was read goes in a later round, with its new content.
    const operations: unknown[] = [];
    const committing: BatchPut[] = [];
    for (const put of toCommit) {
      const problem = failed.get(put.key);
      if (problem === "replan") {
        again(put, "storage refused the upload link");
        continue;
      }
      if (problem === "failed") {
        outcomes.set(put.key, { status: "retry", detail: "storage could not be reached" });
        continue;
      }
      const now = await stat(put.abs).catch(() => null);
      if (problem === "changed" || !now || now.size !== put.size || now.mtimeMs !== put.mtimeMs) {
        outcomes.set(put.key, { status: "retry", detail: "changed while it was sent" });
        continue;
      }
      committing.push(put);
      operations.push({ op: "put", path: put.path, sha256: put.sha256, size: put.size, contentType: put.contentType, ifMatch: put.ifMatch });
    }
    for (const entry of batchDeletes) operations.push({ op: "delete", path: entry.path, ifMatch: entry.ifMatch });
    if (operations.length === 0) continue;

    const { results } = parsed(commitSchema, await call(client, `${base(projectId)}/commit`, { operations }));
    if (results.length !== operations.length) {
      throw new ApiError(502, "intake_bad_response", "The sync commit did not answer every operation.");
    }
    results.forEach((result, at) => {
      const put = at < committing.length ? committing[at] : null;
      const entry = put ? null : batchDeletes[at - committing.length];
      const key = put?.key ?? entry?.key ?? "";
      switch (result.status) {
        case "committed":
        case "unchanged":
          outcomes.set(key, { status: "synced" });
          return;
        case "deleted":
          outcomes.set(key, { status: "deleted" });
          return;
        case "changed":
          // A retry whose first answer was lost reads as changed by this very content.
          if (put && result.current?.sha256 === put.sha256) outcomes.set(key, { status: "synced" });
          else if (!put && result.current === null) outcomes.set(key, { status: "deleted" });
          else outcomes.set(key, { status: "conflict" });
          return;
        case "incomplete": {
          if (!put) return;
          const missing = (result.missing ?? []).join(",");
          if (lastMissing.get(key) === missing) outcomes.set(key, { status: "retry", detail: "the upload did not arrive" });
          else {
            lastMissing.set(key, missing);
            again(put, "the upload did not arrive");
          }
          return;
        }
        case "rejected":
          outcomes.set(key, result.code === "duplicate"
            ? { status: "retry", detail: "named twice in one batch" }
            : { status: "rejected", tooLarge: result.code === "too_large", detail: result.message ?? result.code ?? "rejected" });
          return;
        default:
          if (put) again(put, "committed again later");
          else outcomes.set(key, { status: "retry", detail: "deleted again later" });
      }
    });
  }
  return outcomes;
}
