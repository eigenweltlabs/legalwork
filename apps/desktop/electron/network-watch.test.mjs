import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { NetworkWatch } from "./network-watch.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("reports only the change from offline to online", async () => {
  let online = true;
  const reasons = [];
  const watch = new NetworkWatch({ isOnline: () => online, onBack: (reason) => reasons.push(reason), pollMs: 10 });
  watch.start();
  try {
    await sleep(40);
    assert.deepEqual(reasons, [], "online the whole time: nothing to report");
    online = false;
    await sleep(40);
    assert.deepEqual(reasons, []);
    online = true;
    await sleep(40);
    assert.deepEqual(reasons, ["online"]);
    await sleep(40);
    assert.deepEqual(reasons, ["online"], "staying online is not reported again");
  } finally {
    watch.dispose();
  }
});

test("a wake from sleep is reported after the settle delay, once per wake", async () => {
  const powerMonitor = new EventEmitter();
  const reasons = [];
  const watch = new NetworkWatch({ isOnline: () => true, powerMonitor, onBack: (reason) => reasons.push(reason), pollMs: 1_000, resumeSettleMs: 30 });
  watch.start();
  try {
    powerMonitor.emit("resume");
    powerMonitor.emit("resume");
    assert.deepEqual(reasons, []);
    await sleep(80);
    assert.deepEqual(reasons, ["resume"]);
  } finally {
    watch.dispose();
  }
  assert.equal(powerMonitor.listenerCount("resume"), 0);
});

test("a failing probe or listener never throws out of the timer", async () => {
  let calls = 0;
  const watch = new NetworkWatch({
    isOnline: () => { calls += 1; if (calls === 2) throw new Error("not ready"); return calls !== 3 ? calls > 3 : false; },
    onBack: () => { throw new Error("server stopped"); },
    pollMs: 10,
  });
  watch.start();
  await sleep(80);
  watch.dispose();
  assert.ok(calls > 3);
});
