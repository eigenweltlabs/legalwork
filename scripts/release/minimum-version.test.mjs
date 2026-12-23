import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readMinimumVersion } from "./minimum-version.mjs";

const { version } = JSON.parse(readFileSync(new URL("../../apps/desktop/package.json", import.meta.url), "utf8"));

test("the repository's minimum version is one the next release reaches", () => {
  assert.doesNotThrow(() => readMinimumVersion(version));
});

test("publishes no minimum by default and refuses one the release does not reach", () => {
  assert.equal(readMinimumVersion("1.0.0", { minimumVersion: null }), null);
  assert.equal(readMinimumVersion("1.10.0", { minimumVersion: "1.9.3" }), "1.9.3");
  assert.equal(readMinimumVersion("1.0.0", { minimumVersion: "1.0.0" }), "1.0.0");
  assert.throws(() => readMinimumVersion("1.0.0", { minimumVersion: "1.0.1" }), /newer than release/);
  assert.throws(() => readMinimumVersion("1.0.0-rc.1", { minimumVersion: "1.0.0" }), /newer than release/);
  for (const minimumVersion of [undefined, "", "1.0", "latest", "1.0.0-rc.1"]) {
    assert.throws(() => readMinimumVersion("2.0.0", { minimumVersion }), /must be null or x\.y\.z/);
  }
});
