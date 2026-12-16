import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LauncherService } from "./launcher-service.mjs";

async function setup(t) {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "launcher-test-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const keys = new Map(), sent = [];
  const webContents = Object.assign(new EventEmitter(), {
    send: (channel, id) => sent.push([channel, id]),
    isLoadingMainFrame: () => Boolean(false),
  });
  const panel = { hide() {}, toggle: async () => {}, destroy() {} };
  const options = {
    userDataDir, panel,
    globalShortcut: {
      register(key, fn) { keys.set(key, fn); return true; },
      unregister(key) { keys.delete(key); },
      isRegistered: key => keys.has(key),
    },
    reserved: () => ["Alt+Space"],
    openMain: async () => ({ webContents, isDestroyed: () => false, isMinimized: () => false, restore() {}, show() {}, focus() {} }),
  };
  const service = new LauncherService(options);
  await service.initialize();
  t.after(() => service.dispose());
  return { service, webContents, keys, sent, options };
}

test("turning off a shortcut persists and a conflict never replaces dictation", async t => {
  const { service, keys, options } = await setup(t);
  assert.equal(keys.size, 1);
  assert.deepEqual(await service.status("Alt+Space"), { shortcut: "Alt+Space", registered: false });
  assert.equal(keys.size, 0);
  service.registry.reserved = () => [];
  service.rebind();
  assert.equal(keys.size, 1);
  // @ts-expect-error A malformed IPC payload must be rejected at runtime.
  await assert.rejects(service.status("unlisted"));
  await service.status("");
  const afterRestart = new LauncherService(options);
  await afterRestart.initialize();
  assert.deepEqual(await afterRestart.status(), { shortcut: "", registered: false });
  assert.equal(keys.size, 0);
  afterRestart.dispose();
});

test("a shortcut opens the panel and wake restores a lost registration", async t => {
  const { service, keys, options } = await setup(t);
  let opened = 0;
  options.panel.toggle = async () => { opened++; };
  keys.clear();
  service.refresh();
  keys.values().next().value();
  assert.equal(opened, 1);
  service.dispose();
  service.refresh();
  assert.equal(keys.size, 0);
});

test("only an opaque single-use ID crosses the navigation channel", async t => {
  const { service, sent } = await setup(t);
  /** @type {import("@legalwork/types/desktop-ipc").LauncherAction} */
  const action = { kind: "assistant", question: "Synthetic question" };
  await service.open(action, "local");
  const [[channel, id]] = sent;
  assert.equal(channel, "legalwork:launcher:open");
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.equal(service.take("other"), null);
  assert.deepEqual(service.take(id), { action, server: "local" });
  assert.equal(service.take(id), null);
});

test("only the latest request survives loading, and closing clears pending data", async t => {
  const { service, webContents, sent } = await setup(t);
  webContents.isLoadingMainFrame = () => true;
  await service.open({ kind: "page", page: "tasks" }, "local");
  /** @type {import("@legalwork/types/desktop-ipc").LauncherAction} */
  const action = { kind: "page", page: "projects" };
  await service.open(action, "local");
  assert.equal(sent.length, 0);
  webContents.emit("did-finish-load");
  assert.equal(sent.length, 1);
  assert.deepEqual(service.take(sent[0][1]), { action, server: "local" });
  await service.open(action, "local");
  service.dispose();
  webContents.emit("did-finish-load");
  assert.equal(sent.length, 1);
});
