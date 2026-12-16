import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { sharedWorker, WorkerProcess } from "./worker-process.js";
import { backgroundBudgets } from "../background-work/budgets.js";
import { backgroundWork } from "../background-work/scheduler.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

// Replies with its pid, its priority and how many requests were in flight across all fake workers.
const script = `
const { getPriority } = require("node:os");
const { appendFileSync, readFileSync } = require("node:fs");
const log = process.argv[2];
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (let index = buffer.indexOf("\\n"); index >= 0; index = buffer.indexOf("\\n")) {
    const request = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
    appendFileSync(log, "+");
    const active = readFileSync(log, "utf8").split("").reduce((total, mark) => total + (mark === "+" ? 1 : -1), 0);
    setTimeout(() => {
      appendFileSync(log, "-");
      process.stdout.write(JSON.stringify({ id: request.id, result: { pid: process.pid, priority: getPriority(), active, threads: process.env.LEGALWORK_OCR_THREADS } }) + "\\n");
    }, 40);
  }
});`;

async function fakeWorker(name: string) {
  const root = await mkdtemp(join(tmpdir(), "legalwork-worker-test-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "worker.cjs"), script);
  await writeFile(join(root, "active.log"), "");
  return { executable: process.execPath, args: [join(root, "worker.cjs"), join(root, "active.log"), name], env: { ...process.env, BUN_BE_BUN: "1" },
    maxReply: 4096, unavailable: "unavailable", failed: "failed" };
}
type Reply = { pid: number; priority: number; active: number; threads: string };
const reply = (value: unknown): Reply => {
  if (!value || typeof value !== "object") throw new Error("Invalid reply");
  return { pid: Number(Reflect.get(value, "pid")), priority: Number(Reflect.get(value, "priority")), active: Number(Reflect.get(value, "active")), threads: String(Reflect.get(value, "threads")) };
};
const signal = () => new AbortController().signal;

test("one shared worker per command stays loaded between jobs and runs below normal priority", async () => {
  const command = await fakeWorker("shared");
  const first = sharedWorker(command), second = sharedWorker({ ...command, env: { ...command.env } });
  cleanups.push(() => first.close());
  expect(second).toBe(first);
  const a = reply(await first.request({}, signal())), b = reply(await second.request({}, signal()));
  expect(b.pid).toBe(a.pid);
  expect(a.priority).toBeGreaterThan(getPriority());
});

test("requests of different workers run one at a time", async () => {
  const log = await fakeWorker("serial");
  const one = new WorkerProcess(log), two = new WorkerProcess({ ...log, args: [...log.args.slice(0, 2), "other"] });
  cleanups.push(() => { one.close(); two.close(); });
  const replies = (await Promise.all([one.request({}, signal()), two.request({}, signal()), one.request({}, signal())])).map(reply);
  expect(replies.map(item => item.active)).toEqual([1, 1, 1]);
});

test("a request waits while its job is paused and its worker runs at idle priority while the job is throttled", async () => {
  const command = await fakeWorker("scheduled");
  const worker = new WorkerProcess(command);
  cleanups.push(() => worker.close());
  const work = backgroundWork();
  const job = work.start({ kind: "document-preparation", origin: "user", label: "A.pdf" });
  cleanups.push(() => job.finish());
  work.noteEngineEvent({ type: "session.status", sessionID: "worker-test", status: "busy" });
  let answered = false;
  const pending = work.within(job, () => worker.request({}, signal())).then(value => { answered = true; return reply(value); });
  await new Promise(resolve => setTimeout(resolve, 150));
  expect(answered).toBe(false);
  // The turn ends; the job resumes once the app has been quiet for a moment, at first throttled by the bound
  // pause of the scheduler or at below-normal priority.
  work.noteEngineEvent({ type: "session.idle", sessionID: "worker-test" });
  const answer = await pending;
  expect(answer.priority).toBeGreaterThanOrEqual(10);
  expect(answer.threads).toBe(String(backgroundBudgets.ocr.threads));
});
