import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { SHARED_FILES_MANIFEST, shareWordAddinFiles } = require("../scripts/word-addin-shared.cjs");

async function write(root, files) {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
}

test("only byte-identical add-in files are shipped once and listed for the server", async () => {
  const resources = await mkdtemp(path.join(tmpdir(), "word-addin-shared-"));
  try {
    await write(path.join(resources, "app-dist"), {
      "index.html": "app",
      "assets/chunk-shared.js": "shared",
      "assets/chunk-same-name.js": "app version",
      "fonts/inter.woff2": "font",
    });
    await write(path.join(resources, "word-addin-dist"), {
      "taskpane.html": "pane",
      "assets/chunk-shared.js": "shared",
      "assets/chunk-same-name.js": "add-in version",
      "assets/taskpane-entry.js": "pane only",
      "fonts/inter.woff2": "font",
    });
    const result = shareWordAddinFiles(resources);
    assert.equal(result.shared, 2);
    const manifest = JSON.parse(await readFile(path.join(resources, "word-addin-dist", SHARED_FILES_MANIFEST), "utf8"));
    assert.deepEqual(manifest, { version: 1, files: ["assets/chunk-shared.js", "fonts/inter.woff2"] });
    assert.equal(existsSync(path.join(resources, "word-addin-dist", "assets", "chunk-shared.js")), false);
    assert.equal(await readFile(path.join(resources, "word-addin-dist", "assets", "chunk-same-name.js"), "utf8"), "add-in version");
    assert.equal(existsSync(path.join(resources, "word-addin-dist", "fonts")), false, "emptied folders are removed");
    assert.deepEqual((await readdir(path.join(resources, "app-dist", "assets"))).sort(), ["chunk-same-name.js", "chunk-shared.js"]);
  } finally {
    await rm(resources, { recursive: true, force: true });
  }
});

test("a package without the add-in bundle is left alone", async () => {
  const resources = await mkdtemp(path.join(tmpdir(), "word-addin-shared-none-"));
  try {
    await write(path.join(resources, "app-dist"), { "index.html": "app" });
    assert.deepEqual(shareWordAddinFiles(resources), { shared: 0, bytes: 0 });
    assert.equal(existsSync(path.join(resources, "word-addin-dist")), false);
  } finally {
    await rm(resources, { recursive: true, force: true });
  }
});
