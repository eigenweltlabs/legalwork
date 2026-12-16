import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

import { hashFile } from "./project-file-sync.js";

/**
 * SHA-256 of files off the server's thread (which, in the desktop app, is the
 * window's main process too): a few workers, each reading with one reused
 * buffer, so hashing a large project neither stalls requests nor allocates a
 * fresh read buffer per block. Workers start on demand and end after a quiet
 * minute. Where a worker cannot start, the file is hashed here as before; so
 * it is under bun (the stand-alone server and the test runner), whose worker
 * threads did not answer reliably inside the isolated test workers.
 */

// Plain CommonJS, run with `eval`: nothing to resolve inside the app archive.
const WORKER_CODE = `
const { parentPort } = require("node:worker_threads");
const { createHash } = require("node:crypto");
const { openSync, readSync, closeSync } = require("node:fs");
const buffer = Buffer.allocUnsafe(1 << 20);
parentPort.on("message", ({ id, path }) => {
  let fd;
  try {
    fd = openSync(path, "r");
    const hash = createHash("sha256");
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
    parentPort.postMessage({ id, sha256: hash.digest("hex") });
  } catch (error) {
    parentPort.postMessage({ id, error: error && error.message ? error.message : String(error) });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
});
`;

const IDLE_MS = 60_000;
const MAX_WORKERS = Math.max(1, Math.min(4, availableParallelism() - 1));

type Job = { id: number; path: string; resolve: (sha256: string) => void; reject: (error: Error) => void };
type Slot = { worker: Worker; job: Job | null; idle: ReturnType<typeof setTimeout> | null };

const slots: Slot[] = [];
const queue: Job[] = [];
let nextId = 0;
let unavailable = typeof process.versions.bun === "string";

function finish(slot: Slot, message: unknown): void {
  const job = slot.job;
  slot.job = null;
  if (!job) return;
  if (typeof message === "object" && message !== null && "sha256" in message && typeof message.sha256 === "string") job.resolve(message.sha256);
  else job.reject(new Error(typeof message === "object" && message !== null && "error" in message ? String(message.error) : "hashing failed"));
  pump();
}

function retire(slot: Slot, error: Error): void {
  const at = slots.indexOf(slot);
  if (at >= 0) slots.splice(at, 1);
  if (slot.idle) clearTimeout(slot.idle);
  slot.job?.reject(error);
  slot.job = null;
  void slot.worker.terminate().catch(() => undefined);
  pump();
}

function spawn(): Slot | null {
  try {
    const worker = new Worker(WORKER_CODE, { eval: true, execArgv: [] });
    const slot: Slot = { worker, job: null, idle: null };
    worker.on("message", (message: unknown) => finish(slot, message));
    worker.on("error", (error) => retire(slot, error));
    worker.on("exit", () => retire(slot, new Error("hashing worker ended")));
    worker.unref();
    slots.push(slot);
    return slot;
  } catch {
    unavailable = true;
    return null;
  }
}

function pump(): void {
  while (queue.length > 0) {
    const slot = slots.find((entry) => entry.job === null) ?? (slots.length < MAX_WORKERS ? spawn() : null);
    if (!slot) {
      if (unavailable && slots.length === 0) for (const job of queue.splice(0)) hashFile(job.path).then(job.resolve, job.reject);
      return;
    }
    const job = queue.shift();
    if (!job) return;
    if (slot.idle) clearTimeout(slot.idle);
    slot.idle = null;
    slot.job = job;
    slot.worker.postMessage({ id: job.id, path: job.path });
  }
  for (const slot of slots) {
    if (slot.job !== null || slot.idle !== null) continue;
    slot.idle = setTimeout(() => retire(slot, new Error("idle")), IDLE_MS);
    slot.idle.unref?.();
  }
}

/** The file's SHA-256 (lower-case hex), read in a worker. */
export function hashInWorker(path: string, signal?: AbortSignal): Promise<string> {
  if (unavailable) return hashFile(path);
  return new Promise<string>((resolve, reject) => {
    const job: Job = { id: nextId++, path, resolve, reject };
    signal?.addEventListener("abort", () => {
      const at = queue.indexOf(job);
      if (at >= 0) queue.splice(at, 1);
      reject(signal.reason);
    }, { once: true });
    queue.push(job);
    pump();
  });
}
