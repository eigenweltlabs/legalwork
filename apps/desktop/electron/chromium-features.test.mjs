import assert from "node:assert/strict";
import test from "node:test";
import { appendFeatures, isFeatureSwitch } from "./chromium-features.mjs";

function app(initial) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    commandLine: {
      hasSwitch: (name) => values.has(name),
      getSwitchValue: (name) => values.get(name) ?? "",
      removeSwitch: (name) => values.delete(name),
      appendSwitch: (name, value) => values.set(name, value ?? ""),
    },
  };
}

test("a feature is added to the features already disabled, not in their place", () => {
  const target = app({ "disable-features": "Foo,Bar" });
  appendFeatures(target, "disable-features", ["CalculateNativeWinOcclusion"]);
  assert.equal(target.values.get("disable-features"), "Foo,Bar,CalculateNativeWinOcclusion");
});

test("a later caller keeps the earlier feature, without duplicates or empty entries", () => {
  const target = app({});
  appendFeatures(target, "disable-features", ["CalculateNativeWinOcclusion"]);
  appendFeatures(target, "disable-features", [" Foo", "", "CalculateNativeWinOcclusion"]);
  assert.equal(target.values.get("disable-features"), "CalculateNativeWinOcclusion,Foo");
  appendFeatures(target, "enable-features", []);
  assert.equal(target.values.has("enable-features"), false);
});

test("only the two feature switches are merged", () => {
  assert.equal(isFeatureSwitch("disable-features"), true);
  assert.equal(isFeatureSwitch("enable-features"), true);
  assert.equal(isFeatureSwitch("disable-gpu"), false);
});
