import { expect, test } from "bun:test";
import { setEngineReadiness, useEngineReadinessStore, whenEngineReady } from "../src/react-app/shell/engine-readiness";

test("work that needs the engine waits while it starts and goes on when it is ready", async () => {
  setEngineReadiness("starting");
  let released = false;
  const waiting = whenEngineReady().then(() => { released = true; });
  await Promise.resolve();
  expect(released).toBe(false);
  setEngineReadiness("ready");
  await waiting;
  expect(released).toBe(true);
});

test("an engine error releases waiters instead of leaving them waiting", async () => {
  setEngineReadiness("starting");
  const waiting = whenEngineReady();
  setEngineReadiness("error");
  await waiting;
  expect(useEngineReadinessStore.getState().status).toBe("error");
  setEngineReadiness("ready");
});

test("without a starting engine nothing waits", async () => {
  setEngineReadiness("ready");
  await whenEngineReady();
});
