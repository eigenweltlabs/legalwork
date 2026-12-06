import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { deferWordAddin } = require("../scripts/word-addin-on-demand.cjs");

async function packaged() {
  const root = await mkdtemp(path.join(tmpdir(), "word-addin-on-demand-"));
  const addin = path.join(root, "resources", "word-addin-dist");
  await mkdir(path.join(addin, "assets"), { recursive: true });
  await writeFile(path.join(addin, "taskpane.html"), "pane");
  await writeFile(path.join(addin, "assets", "entry.js"), "entry");
  await writeFile(path.join(addin, "app-dist-shared.json"), JSON.stringify({ version: 1, files: ["assets/shared.js"] }));
  return { root, resources: path.join(root, "resources"), addin, outDir: path.join(root, "dist-electron") };
}

test("with a hosting location the installer keeps only the shared-file list and a pinned download plan", async () => {
  const fixture = await packaged();
  try {
    const result = deferWordAddin({ resources: fixture.resources, outDir: fixture.outDir, baseUrl: "https://downloads.example.test/addin" });
    assert.deepEqual((await readdir(fixture.addin)).sort(), ["app-dist-shared.json", "download.json"]);
    const plan = JSON.parse(await readFile(path.join(fixture.addin, "download.json"), "utf8"));
    assert.equal(plan.baseUrl, `https://downloads.example.test/addin/${result.key}/`);
    assert.deepEqual(plan.files["assets/entry.js"], { sha256: createHash("sha256").update("entry").digest("hex"), bytes: 5 });
    assert.equal(await readFile(path.join(fixture.outDir, "word-addin", result.key, "taskpane.html"), "utf8"), "pane");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("without a hosting location the add-in ships as before; plain HTTP is refused", async () => {
  const fixture = await packaged();
  try {
    assert.equal(deferWordAddin({ resources: fixture.resources, outDir: fixture.outDir, baseUrl: undefined }), null);
    assert.throws(() => deferWordAddin({ resources: fixture.resources, outDir: fixture.outDir, baseUrl: "http://downloads.example.test/addin" }), /must be https/);
    assert.deepEqual((await readdir(fixture.addin)).sort(), ["app-dist-shared.json", "assets", "taskpane.html"]);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});
