import { expect, test } from "bun:test";
import { setEngineReadiness } from "../src/react-app/shell/engine-readiness";
import { engineConnectedOnce, engineNoticeState } from "../src/react-app/shell/engine-reconnect-notice";

test("an engine that is still starting at launch does not show Reconnecting", () => {
  // Home opens while the engine starts; its requests get 503 and /health says "starting".
  setEngineReadiness("starting");
  expect(engineConnectedOnce()).toBe(false);
  expect(engineNoticeState("starting", engineConnectedOnce())).toBe("ready");
  expect(engineNoticeState("migrating", engineConnectedOnce())).toBe("ready");
});

test("an engine connection that was established and then lost shows Reconnecting and clears when it is back", () => {
  setEngineReadiness("starting");
  setEngineReadiness("ready");
  expect(engineConnectedOnce()).toBe(true);
  // Engine crashed or was restarted.
  expect(engineNoticeState("starting", engineConnectedOnce())).toBe("reconnecting");
  // Engine is back.
  expect(engineNoticeState("ready", engineConnectedOnce())).toBe("ready");
});

test("an engine that stopped for good shows the error, and a server without an engine shows nothing", () => {
  setEngineReadiness("ready");
  expect(engineNoticeState("error", engineConnectedOnce())).toBe("error");
  expect(engineNoticeState(undefined, engineConnectedOnce())).toBe("ready");
});
