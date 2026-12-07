import { Worker } from "node:worker_threads";

/**
 * Read-only queries on the wiki database in a worker thread. Ranking all full-text hits of a short
 * prefix in a large wiki takes tens of milliseconds of synchronous SQLite work; in the main process
 * that blocks the window and every local request. WAL mode lets this second connection read while the
 * main connection writes. Under Bun (tests) the queries run on the caller's connection instead.
 */
const READER_CODE = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(workerData.path, { readOnly: true });
db.exec("PRAGMA busy_timeout=5000; PRAGMA cache_size=-32768;");
parentPort.on("message", ({ id, sql, params }) => {
  try { parentPort.postMessage({ id, rows: db.prepare(sql).all(...params) }); }
  catch (error) { parentPort.postMessage({ id, error: String(error && error.message || error) }); }
});`;

type Row = unknown;
export class WikiSearchReader {
  private worker: Worker | null = null;
  private next = 0;
  private readonly pending = new Map<number, { resolve: (rows: Row[]) => void; reject: (error: Error) => void }>();
  constructor(private readonly path: string, private readonly fallback: (sql: string, params: (string | number)[]) => Row[]) {}

  async all(sql: string, params: (string | number)[]): Promise<Row[]> {
    if (typeof process.versions.bun === "string") return this.fallback(sql, params);
    const worker = this.start(), id = ++this.next;
    return new Promise<Row[]>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ id, sql, params });
    });
  }

  private start(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(READER_CODE, { eval: true, execArgv: [], workerData: { path: this.path } });
    worker.unref();
    worker.on("message", (message: { id: number; rows?: Row[]; error?: string }) => {
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) waiting.reject(new Error(message.error));
      else waiting.resolve(message.rows ?? []);
    });
    const fail = (error: Error) => {
      if (this.worker === worker) this.worker = null;
      for (const waiting of this.pending.values()) waiting.reject(error);
      this.pending.clear();
    };
    worker.on("error", fail);
    worker.on("exit", code => fail(new Error(`Wiki search reader stopped (${code}).`)));
    this.worker = worker;
    return worker;
  }
}
