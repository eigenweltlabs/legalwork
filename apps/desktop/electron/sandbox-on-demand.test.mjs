import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { RUNTIME_DOWNLOAD_FILE, deferSandboxRuntime } = require("../scripts/sandbox-on-demand.cjs");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function packaged(content, extra = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "sandbox-on-demand-"));
  const directory = path.join(root, "resources", "agent-sandbox");
  await mkdir(directory, { recursive: true });
  for (const [name, bytes] of Object.entries({ ...content, ...extra })) await writeFile(path.join(directory, name), bytes);
  const manifest = JSON.stringify({ version: 1, architecture: "x86_64", files: Object.fromEntries(Object.entries(content).map(([name, bytes]) => [name, sha(bytes)])) }, null, 2) + "\n";
  await writeFile(path.join(directory, "manifest.json"), manifest);
  return { root, resources: path.join(root, "resources"), directory, outDir: path.join(root, "dist-electron"), manifest };
}

const content = { "qemu-system-x86_64.exe": Buffer.from("signed qemu"), kernel: Buffer.from("kernel"), "initrd.gz": Buffer.alloc(2048, 3) };

test("with a hosting location the installer keeps only the pinned manifest and a download plan", async () => {
  const fixture = await packaged(content);
  try {
    const result = deferSandboxRuntime({ resources: fixture.resources, outDir: fixture.outDir, baseUrl: "https://downloads.example.test/legalwork/sandbox" });
    const key = sha(Buffer.from(fixture.manifest)).slice(0, 16);
    assert.equal(result.key, key);
    assert.deepEqual((await readdir(fixture.directory)).sort(), [RUNTIME_DOWNLOAD_FILE, "manifest.json"]);
    assert.equal(await readFile(path.join(fixture.directory, "manifest.json"), "utf8"), fixture.manifest, "the pins are untouched");
    const plan = JSON.parse(await readFile(path.join(fixture.directory, RUNTIME_DOWNLOAD_FILE), "utf8"));
    assert.deepEqual(plan, { version: 1, baseUrl: `https://downloads.example.test/legalwork/sandbox/${key}/`, bytes: { "qemu-system-x86_64.exe": 11, kernel: 6, "initrd.gz": 2048 } });
    for (const [name, bytes] of Object.entries(content)) assert.ok((await readFile(path.join(fixture.outDir, "sandbox-runtime", key, name))).equals(bytes));
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("without a hosting location the runtime ships as before", async () => {
  const fixture = await packaged(content);
  try {
    assert.equal(deferSandboxRuntime({ resources: fixture.resources, outDir: fixture.outDir, baseUrl: "" }), null);
    assert.equal((await readdir(fixture.directory)).length, 4);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("a file that differs from its pin, an unlisted file or a plain-HTTP host stops the build", async () => {
  for (const { extra, baseUrl, message } of [
    { extra: {}, baseUrl: "http://downloads.example.test/sandbox", message: /must be https/ },
    { extra: { "stray.dll": Buffer.from("x") }, baseUrl: "https://downloads.example.test/sandbox", message: /outside the manifest: stray.dll/ },
  ]) {
    const fixture = await packaged(content, extra);
    try {
      assert.throws(() => deferSandboxRuntime({ resources: fixture.resources, outDir: fixture.outDir, baseUrl }), message);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }
  const fixture = await packaged(content);
  try {
    await writeFile(path.join(fixture.directory, "kernel"), "tampered");
    assert.throws(() => deferSandboxRuntime({ resources: fixture.resources, outDir: fixture.outDir, baseUrl: "https://downloads.example.test/sandbox" }), /does not match its manifest: kernel/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});
