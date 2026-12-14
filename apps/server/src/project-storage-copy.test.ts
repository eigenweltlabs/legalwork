import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyProjectSupport } from "./project-storage-copy.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("a file listed and gone a moment later (an atomic write's temporary file) is skipped; the rest is copied", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-copy-"));
  roots.push(root);
  const source = join(root, ".legalwork");
  await mkdir(join(source, "notes"), { recursive: true });
  await writeFile(join(source, "a.json"), "A");
  await writeFile(join(source, "b.json.1234.tmp"), "B");
  await writeFile(join(source, "notes", "c.md"), "C");
  let copied = 0;
  // Removed after the folder was listed and before its turn came.
  await copyProjectSupport(source, join(root, "copy"), () => { if (++copied === 1) rmSync(join(source, "b.json.1234.tmp")); });
  expect((await readdir(join(root, "copy"))).sort()).toEqual(["a.json", "notes"]);
  expect(await readFile(join(root, "copy", "notes", "c.md"), "utf8")).toBe("C");
  expect(copied).toBe(2);
});
