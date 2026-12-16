import { it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { applyDifferentialDownloadPolicy, electronUpdaterFeedConfig } from "./updater.mjs";

// Drive the real NsisUpdater against a local feed that behaves like GitHub's
// release storage (single byte ranges only, 501 for multi-range requests).
// Only the network transport is swapped for Node's http module; no installer
// is executed.
// This file runs in its own test process: simulate Windows so the updater
// reads latest.yml as it does on a Windows desktop.
Object.defineProperty(process, "platform", { value: "win32" });
const { NsisUpdater } = createRequire(import.meta.url)("electron-updater/out/NsisUpdater.js");
// The updater's own copy of its runtime, so the executor matches what it expects.
const { HttpExecutor, configureRequestOptions, configureRequestUrl } = createRequire(createRequire(import.meta.url).resolve("electron-updater"))("builder-util-runtime");

class NodeHttpExecutor extends HttpExecutor {
  async download(url, destination, options) {
    return await options.cancellationToken.createPromise((resolve, reject, onCancel) => {
      const requestOptions = { headers: options.headers || undefined };
      configureRequestUrl(url, requestOptions);
      configureRequestOptions(requestOptions);
      this.doDownload(requestOptions, {
        destination, options, onCancel, responseHandler: null,
        callback: (error) => (error == null ? resolve(destination) : reject(error)),
      }, 0);
    });
  }
  createRequest(options, callback) {
    return http.request(options, callback);
  }
}

const BLOCK = 64 * 1024;
const publisher = "CN=Test Publisher";

function installerBytes(size, seed) {
  const bytes = Buffer.alloc(size);
  let state = seed;
  for (let i = 0; i < size; i++) {
    state = (state * 1103515245 + 12345) >>> 0;
    bytes[i] = state >>> 24;
  }
  return bytes;
}

function blockmap(bytes) {
  const checksums = [];
  const sizes = [];
  for (let offset = 0; offset < bytes.length; offset += BLOCK) {
    const block = bytes.subarray(offset, Math.min(bytes.length, offset + BLOCK));
    checksums.push(createHash("sha256").update(block).digest("base64"));
    sizes.push(block.length);
  }
  return gzipSync(JSON.stringify({ version: "2", files: [{ name: "file", offset: 0, checksums, sizes }] }));
}

async function feed(files) {
  const served = { bytes: 0, multiRange: 0, requests: [] };
  const server = http.createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname.slice(1));
    const body = files[name];
    served.requests.push({ name, range: request.headers.range ?? null });
    if (!body) {
      response.writeHead(404).end();
      return;
    }
    const range = request.headers.range;
    if (range?.includes(",")) {
      served.multiRange++;
      response.writeHead(501).end();
      return;
    }
    const match = range?.match(/^bytes=(\d+)-(\d+)$/);
    const start = match ? Number(match[1]) : 0;
    const end = match ? Number(match[2]) : body.length - 1;
    const chunk = body.subarray(start, end + 1);
    if (name.endsWith(".exe")) served.bytes += chunk.length;
    response.writeHead(match ? 206 : 200, {
      "content-length": chunk.length,
      ...(match ? { "content-range": `bytes ${start}-${end}/${body.length}` } : {}),
    });
    response.end(chunk);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, served, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** @param {{ tamperOldInstaller?: boolean, signatureError?: string | null, platform?: NodeJS.Platform }} [options] */
async function update({ tamperOldInstaller = false, signatureError = null, platform = "win32" } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "legalwork-differential-"));
  const oldInstaller = installerBytes(2 * 1024 * 1024, 7);
  const newInstaller = Buffer.from(oldInstaller);
  // A release changes one region of the installer (one changed file inside
  // the NSIS archive); everything else keeps its bytes.
  installerBytes(3 * BLOCK, 11).copy(newInstaller, 10 * BLOCK);
  const sha512 = createHash("sha512").update(newInstaller).digest("base64");
  const local = await feed({
    "latest.yml": Buffer.from(`version: 2.0.0\nfiles:\n  - url: legalwork-win-x64-2.0.0.exe\n    sha512: ${sha512}\n    size: ${newInstaller.length}\npath: legalwork-win-x64-2.0.0.exe\nsha512: ${sha512}\nreleaseDate: '2026-12-05T00:00:00.000Z'\n`),
    "legalwork-win-x64-2.0.0.exe": newInstaller,
    "legalwork-win-x64-2.0.0.exe.blockmap": blockmap(newInstaller),
    "legalwork-win-x64-1.0.0.exe.blockmap": blockmap(oldInstaller),
  });
  const verified = [];
  try {
    await writeFile(path.join(root, "app-update.yml"), `provider: generic\nurl: ${local.url}\nupdaterCacheDirName: legalwork-test-updater\npublisherName:\n  - ${publisher}\n`);
    // The NSIS installer leaves a copy of itself here for the next update.
    await mkdir(path.join(root, "legalwork-test-updater"), { recursive: true });
    const installedCopy = Buffer.from(oldInstaller);
    if (tamperOldInstaller) installedCopy[20 * BLOCK] ^= 0xff;
    await writeFile(path.join(root, "legalwork-test-updater", "installer.exe"), installedCopy);
    const app = {
      isPackaged: true, version: "1.0.0", name: "LegalWork", userDataPath: root, baseCachePath: root,
      appUpdateConfigPath: path.join(root, "app-update.yml"),
      whenReady: async () => {}, relaunch() {}, quit() {}, onQuit() {},
      getVersion: () => "1.0.0", getPath: () => root,
    };
    const updater = new NsisUpdater(undefined, app);
    updater.logger = { info() {}, warn() {}, error() {} };
    updater.httpExecutor = new NodeHttpExecutor();
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.disableWebInstaller = true;
    updater.verifyUpdateCodeSignature = async (publishers, file) => {
      verified.push({ publishers, bytes: await readFile(file) });
      return signatureError;
    };
    applyDifferentialDownloadPolicy(updater, platform);
    updater.setFeedURL(electronUpdaterFeedConfig(local.url, platform, "x64"));
    const check = await updater.checkForUpdates();
    assert.equal(check.updateInfo.version, "2.0.0");
    const [downloaded] = await updater.downloadUpdate();
    return { served: local.served, installer: await readFile(downloaded), expected: newInstaller, verified };
  } catch (error) {
    return { error, served: local.served, verified };
  } finally {
    await local.close();
    await rm(root, { recursive: true, force: true });
  }
}

it("a Windows update downloads only the changed installer blocks and still verifies the publisher", async () => {
  const result = await update();
  assert.equal(result.error, undefined);
  assert.equal(result.served.multiRange, 0, "GitHub refuses multi-range requests");
  assert.equal(result.served.bytes, 3 * BLOCK, "only the changed blocks travel");
  assert.ok(result.installer.equals(result.expected), "the assembled installer is the published one");
  assert.equal(result.verified.length, 1);
  assert.deepEqual(result.verified[0].publishers, [publisher]);
  assert.ok(result.verified[0].bytes.equals(result.expected), "the signature check sees the assembled installer");
});

it("a cached installer that does not match falls back to the full download, verified the same way", async () => {
  const result = await update({ tamperOldInstaller: true });
  assert.equal(result.error, undefined);
  assert.ok(result.installer.equals(result.expected));
  assert.ok(result.served.bytes >= result.expected.length, "the full installer was downloaded after the SHA-512 mismatch");
  assert.equal(result.verified.length, 1);
});

it("a differential update with a foreign publisher is rejected exactly like a full one", async () => {
  const result = await update({ signatureError: "publisher mismatch" });
  assert.equal(result.error?.code, "ERR_UPDATER_INVALID_SIGNATURE");
  assert.equal(result.served.bytes, 3 * BLOCK);
  assert.equal(result.verified.length, 1);
});

it("macOS and Linux keep full downloads", async () => {
  /** @type {NodeJS.Platform[]} */
  const fullDownloads = ["darwin", "linux"];
  for (const platform of fullDownloads) {
    const updater = { disableDifferentialDownload: false };
    applyDifferentialDownloadPolicy(updater, platform);
    assert.equal(updater.disableDifferentialDownload, true);
  }
  const updater = { disableDifferentialDownload: true };
  applyDifferentialDownloadPolicy(updater, "win32");
  assert.equal(updater.disableDifferentialDownload, false);
});
