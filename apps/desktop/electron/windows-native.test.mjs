import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { loadWindowsNative, windowsNativeModulePath } from "./windows-native.mjs";

test("the Windows API layer is not loaded on other platforms", { skip: process.platform === "win32" }, async () => {
  assert.equal(await loadWindowsNative(), null);
});

test("the shipped Windows API layer answers without starting a process", { skip: process.platform !== "win32" }, async t => {
  const native = await loadWindowsNative();
  assert.ok(native, "Koffi and the compiled layer load in the desktop process");
  assert.match(native.currentUserSid(), /^S-1-5-/);
  assert.equal(native.keepProcessAtFullSpeed(0), false);
  const local = await mkdtemp(path.join(os.tmpdir(), "LegalWork-native-"));
  t.after(() => rm(local, { recursive: true, force: true }));
  assert.equal(native.isUnderCloudSyncRoot(local), false);
  assert.throws(() => native.pinCloudEntry(path.join(local, "missing")));
  const { isWindowsCloudFolder } = await import(pathToFileURL(path.join(path.dirname(windowsNativeModulePath()), "..", "cloud-folder-windows.js")).href);
  assert.equal(await isWindowsCloudFolder(local), false, "registry hints and the Cloud Files API agree on a local folder");
});
