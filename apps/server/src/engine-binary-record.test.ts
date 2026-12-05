import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyEngineBinaryForExecution } from "./engine-binary-record.js";

const roots: string[] = [];
afterEach(async () => { while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "legalwork-engine-record-"));
  roots.push(root);
  const binary = join(root, "opencode.exe"), record = { path: join(root, "state", "engine-binary-check.json"), appVersion: "1.0.0" };
  await writeFile(binary, "engine bytes");
  let checks = 0;
  const verify = async () => { checks++; return "2.1.4"; };
  const start = (options = record) => verifyEngineBinaryForExecution(binary, undefined, options, verify);
  return { root, binary, record, start, checks: () => checks };
}

test("an unchanged binary skips the full check after one passed", async () => {
  const f = await fixture();
  expect(await f.start()).toBe("2.1.4");
  expect(await f.start()).toBe("2.1.4");
  expect(f.checks()).toBe(1);
});

test("a changed size forces the full check", async () => {
  const f = await fixture();
  await f.start();
  const { mtime } = await stat(f.binary);
  await writeFile(f.binary, "engine bytes, longer");
  await utimes(f.binary, mtime, mtime);
  await f.start();
  expect(f.checks()).toBe(2);
});

test("a changed modification time forces the full check", async () => {
  const f = await fixture();
  await f.start();
  await utimes(f.binary, new Date(2020, 0, 1), new Date(2020, 0, 1));
  await f.start();
  expect(f.checks()).toBe(2);
});

test("a different file with the same size and time (new file id) forces the full check", async () => {
  const f = await fixture();
  await f.start();
  const { mtime } = await stat(f.binary);
  const replacement = join(f.root, "replacement.exe");
  await writeFile(replacement, "engine BYTES");
  await utimes(replacement, mtime, mtime);
  await rename(replacement, f.binary);
  await f.start();
  expect(f.checks()).toBe(2);
});

test("a different path forces the full check", async () => {
  const f = await fixture();
  await f.start();
  const moved = join(f.root, "moved.exe");
  await writeFile(moved, await readFile(f.binary));
  await verifyEngineBinaryForExecution(moved, undefined, f.record, async () => "2.1.4");
  const before = f.checks();
  await f.start();
  expect(f.checks()).toBe(before + 1);
});

test.each([["corrupt", "{not json"], ["empty", ""], ["incomplete", JSON.stringify({ engineVersion: "2.1.4" })]])("a %s record forces the full check", async (_kind, content) => {
  const f = await fixture();
  await f.start();
  await writeFile(f.record.path, content);
  await f.start();
  expect(f.checks()).toBe(2);
});

test("a missing record forces the full check", async () => {
  const f = await fixture();
  await f.start();
  await rm(f.record.path);
  await f.start();
  expect(f.checks()).toBe(2);
});

test("an app install or update forces the full check", async () => {
  const f = await fixture();
  await f.start();
  await f.start({ ...f.record, appVersion: "1.0.1" });
  expect(f.checks()).toBe(2);
});

test("a failed full check is not remembered", async () => {
  const f = await fixture();
  const failing = async () => { throw new Error("Candidate binary changed"); };
  await expect(verifyEngineBinaryForExecution(f.binary, undefined, f.record, failing)).rejects.toThrow("Candidate binary changed");
  await f.start();
  expect(f.checks()).toBe(1);
});

test("without a record every start runs the full check", async () => {
  const f = await fixture();
  let checks = 0;
  for (let start = 0; start < 2; start++) await verifyEngineBinaryForExecution(f.binary, undefined, undefined, async () => { checks++; return "2.1.4"; });
  expect(checks).toBe(2);
});
