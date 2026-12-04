import { describe, expect, test } from "bun:test";
import { toChoices } from "./field";
import { matchChoices } from "./picker";

describe("matchChoices", () => {
  const choices = toChoices([
    "Nordwind AG",
    { value: "m", label: "Müller GmbH", description: "Berlin" },
    { value: "w", label: "Weber & Müller", description: "Hamburg" },
    { value: "x", label: "Xenon Ltd", description: "Nordic office" },
  ]);
  const values = (query: string) => matchChoices(choices, query).map((choice) => choice.value);

  test("every word in the label or description, accents and case ignored", () => {
    expect(values("muller")).toEqual(["m", "w"]);
    expect(values("müller hamburg")).toEqual(["w"]);
    expect(values("zzz")).toEqual([]);
  });

  test("labels that start with the text first, then labels holding it, then descriptions", () => {
    expect(values("nord")).toEqual(["Nordwind AG", "x"]);
    expect(values("mul")).toEqual(["m", "w"]);
  });

  test("no text: everything, in order", () => {
    expect(values("  ")).toEqual(["Nordwind AG", "m", "w", "x"]);
  });

  test("a plain string is its own label; a missing label falls back to the value", () => {
    expect(toChoices(["A"])).toEqual([{ value: "A", label: "A" }]);
    expect(toChoices(JSON.parse('[{ "value": "b" }]'))).toEqual([{ value: "b", label: "b" }]);
    expect(toChoices(null)).toEqual([]);
  });
});
