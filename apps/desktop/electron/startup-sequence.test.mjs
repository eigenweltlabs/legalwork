import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { createStartupGate, rendererLoadedOrTimeout, startupMark } from "./startup-sequence.mjs";

test("the startup gate holds waiters until it opens", async () => {
  const gate = createStartupGate();
  let passed = false;
  const waiter = gate.opened.then(() => { passed = true; });
  await Promise.resolve();
  assert.equal(passed, false);
  gate.open();
  await waiter;
  assert.equal(passed, true);
});

test("the server start signal fires when the renderer has loaded", async () => {
  const contents = new EventEmitter();
  let cleared = false;
  const signal = rendererLoadedOrTimeout(contents, 3000, () => 1, () => { cleared = true; });
  contents.emit("did-finish-load");
  assert.equal(await signal, "renderer-loaded");
  assert.equal(cleared, true);
});

test("the server start signal does not wait longer than the cap", async () => {
  const contents = new EventEmitter();
  /** @type {() => void} */
  let fire = () => {};
  const signal = rendererLoadedOrTimeout(contents, 3000, (fn) => { fire = fn; return 1; }, () => {});
  fire();
  assert.equal(await signal, "timeout");
  assert.equal(contents.listenerCount("did-finish-load"), 0);
});

test("startup marks are one line with the time since process start", () => {
  const lines = [];
  startupMark("window-created", (line) => lines.push(line));
  assert.match(lines[0], /^\[startup\] window-created \d+ms at \d{13}$/);
});
