import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { alignAsarData, asarLayout } = require("../scripts/asar-layout.cjs");
// The same @electron/asar electron-builder packs with and the packaged checks read with.
const builderRequire = createRequire(require.resolve("electron-builder"));
const asar = createRequire(builderRequire.resolve("app-builder-lib"))("@electron/asar");

async function archive(root, files) {
  const source = path.join(root, "app");
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await writeFile(path.join(source, name), content);
  }
  const file = path.join(root, "app.asar");
  await asar.createPackageWithOptions(source, file, {});
  return file;
}

const headerHash = (file) => createHash("sha256").update(asar.getRawHeader(file).headerString).digest("hex");

test("aligned ASAR data keeps the header string, the integrity hash and every file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "asar-layout-"));
  try {
    const files = {
      "node_modules/dependency/index.js": "module.exports = 42;\n".repeat(5000),
      "node_modules/dependency/package.json": "{\"name\":\"dependency\"}",
      "electron/main.mjs": "export const main = true;\n",
      "server/dist/index.js": "export const server = true;\n",
      "package.json": "{\"name\":\"app\",\"version\":\"1.0.0\"}",
    };
    const file = await archive(root, files);
    const before = asarLayout(file);
    const hash = headerHash(file);
    const result = alignAsarData(file, 64 * 1024);
    assert.equal(result.dataStart % (64 * 1024), 0);
    assert.equal(result.padding, result.dataStart - before.dataStart);
    assert.ok(result.padding > 0);
    assert.equal(headerHash(file), hash, "the integrity hash covers the header string only; it must not change");
    asar.uncache(file);
    for (const [name, content] of Object.entries(files)) {
      assert.equal(asar.extractFile(file, name).toString("utf8"), content, name);
    }
    // Idempotent: a second pass leaves the file alone.
    const bytes = await readFile(file);
    assert.equal(alignAsarData(file, 64 * 1024).padding, 0);
    assert.ok((await readFile(file)).equals(bytes));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a release that grows the header keeps unchanged dependency bytes on whole-block positions", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "asar-layout-shift-"));
  const block = 64 * 1024;
  const dependency = Buffer.alloc(3 * block, 7).toString("latin1");
  try {
    const oldFile = await archive(path.join(root, "old"), { "node_modules/dependency/index.js": dependency, "server/a.js": "a" });
    const newFile = await archive(path.join(root, "new"), {
      "node_modules/dependency/index.js": dependency,
      "server/a.js": "a changed",
      ...Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`server/new-${i}.js`, "x"])),
    });
    const oldLayout = alignAsarData(oldFile, block);
    const newLayout = alignAsarData(newFile, block);
    assert.notEqual(asarLayout(oldFile).headerPickleSize - oldLayout.padding, asarLayout(newFile).headerPickleSize - newLayout.padding, "the header itself changed");
    assert.equal(oldLayout.dataStart % block, 0);
    assert.equal(newLayout.dataStart % block, 0);
    const oldBytes = await readFile(oldFile);
    const newBytes = await readFile(newFile);
    // The dependency is the first file in data order: same bytes at a block-aligned start.
    assert.ok(oldBytes.subarray(oldLayout.dataStart, oldLayout.dataStart + dependency.length)
      .equals(newBytes.subarray(newLayout.dataStart, newLayout.dataStart + dependency.length)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a file that is not an ASAR archive is refused untouched", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "asar-layout-bad-"));
  try {
    const file = path.join(root, "app.asar");
    await writeFile(file, Buffer.from("not an archive at all"));
    assert.throws(() => alignAsarData(file), /Unexpected ASAR/);
    assert.equal(await readFile(file, "utf8"), "not an archive at all");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
