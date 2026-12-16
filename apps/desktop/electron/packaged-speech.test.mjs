import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { pruneSpeechRuntime } = require("../scripts/packaged-speech.cjs");

async function fixture(name, files, run) {
  const resources = await mkdtemp(join(tmpdir(), "legalwork-packaged-speech-"));
  const directory = join(resources, "app.asar.unpacked", "node_modules", name);
  try {
    await mkdir(directory, { recursive: true });
    for (const [file, bytes] of Object.entries(files)) await writeFile(join(directory, file), bytes);
    await run(resources, directory);
  } finally { await rm(resources, { recursive: true, force: true }); }
}

const runtime = "onnx runtime fixture bytes";
const files = { "libonnxruntime.1.24.4.dylib": runtime, "libonnxruntime.dylib": runtime, "sherpa-onnx.node": "addon", "libsherpa-onnx-c-api.dylib": "c api" };

for (const arch of ["arm64", "x64"]) test(`macOS ${arch} ships sherpa-onnx's ONNX Runtime once, under the linked versioned name`, async () => {
  await fixture(`sherpa-onnx-darwin-${arch}`, files, async (resources, directory) => {
    assert.deepEqual(pruneSpeechRuntime(resources, "darwin"), [join(`sherpa-onnx-darwin-${arch}`, "libonnxruntime.dylib")]);
    assert.deepEqual((await readdir(directory)).sort(), ["libonnxruntime.1.24.4.dylib", "libsherpa-onnx-c-api.dylib", "sherpa-onnx.node"]);
    assert.deepEqual(pruneSpeechRuntime(resources, "darwin"), [], "a second run finds nothing to remove");
  });
});

test("Linux and Windows speech runtimes are left as they are", async () => {
  for (const [platform, name] of [["linux", "sherpa-onnx-linux-x64"], ["win32", "sherpa-onnx-win-x64"]]) {
    await fixture(name, { "libonnxruntime.so": runtime, "sherpa-onnx.node": "addon" }, async (resources, directory) => {
      assert.deepEqual(pruneSpeechRuntime(resources, platform), []);
      assert.deepEqual((await readdir(directory)).sort(), ["libonnxruntime.so", "sherpa-onnx.node"]);
    });
  }
});

test("macOS packaging stops instead of removing a runtime that is not a duplicate", async () => {
  await fixture("sherpa-onnx-darwin-arm64", { ...files, "libonnxruntime.dylib": "different size" }, async (resources, directory) => {
    assert.throws(() => pruneSpeechRuntime(resources, "darwin"), /differs/);
    assert.ok((await readdir(directory)).includes("libonnxruntime.dylib"));
  });
  await fixture("sherpa-onnx-darwin-arm64", { "libonnxruntime.dylib": runtime, "sherpa-onnx.node": "addon" }, async (resources) => {
    assert.throws(() => pruneSpeechRuntime(resources, "darwin"), /Expected one versioned ONNX Runtime/);
  });
});
