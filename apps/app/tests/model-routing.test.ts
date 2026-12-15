import { expect, test } from "bun:test";
import type { ModelClass } from "@legalwork/types/model-routing";
import { groupModels, initialChoice, resolvePicker, resolveClass, type Candidate } from "../src/react-app/kernel/model-routing";

function option(modelID: string, tier: ModelClass | null, rank: number | null): Candidate {
  return { providerID: "eigenwelt", modelID, title: modelID, provider: "Eigenwelt",
    routing: { tier, rank, defaultFor: [] } };
}
const luna = option("Luna", "small", 0);
const sol = option("Sol", "medium", 0);
const sonnet = option("Sonnet", "medium", 1);
const opus = option("Opus", "large", 0);
const all = [sonnet, sol, opus, luna, option("other", null, null)];

test("center by default, cheapest by the gateway ranking, with concrete IDs", () => {
  expect(resolvePicker(all)?.current).toBe(sol);
  expect(resolvePicker(all, { tier: "large" })?.current).toBe(opus);
  const updated = all.map(m => ({ ...m, routing: m.routing && { ...m.routing, rank: m === sonnet ? 0 : 1 } }));
  expect(resolveClass(updated, "medium")?.modelID).toBe("Sonnet");
});

test("only the firm sets defaults, with a price fallback when its model is disabled", () => {
  const firm: Candidate = { ...sonnet, routing: sonnet.routing && { ...sonnet.routing, defaultFor: ["medium"] } };
  const options = [sol, firm, luna];
  expect(resolvePicker(options)?.current).toBe(firm);
  expect(resolvePicker(options, { tier: "medium", manual: luna })?.current).toBe(luna);
  expect(resolvePicker(options, { tier: "medium" })?.current).toBe(firm);
  expect(resolvePicker([sol], { tier: "medium", manual: luna })?.current).toBe(sol);
  expect(resolvePicker([luna], { tier: "large" })?.enabled).toEqual([true, false, false]);
  expect(resolvePicker([])).toBeNull();
});

test("losing High leaves its stop disabled and falls back to Default, then Low", () => {
  const high = { tier: "large" as const };
  expect(resolvePicker([sol, luna], high)).toMatchObject({
    enabled: [true, true, false], index: 1, current: sol, manual: false,
  });
  expect(resolvePicker([luna], { ...high, manual: opus, variant: "high" })).toMatchObject({
    enabled: [true, false, false], index: 0, current: luna, manual: false, variant: null,
  });
});

test("choosing even the current automatic model switches to manual mode with its own thinking level", () => {
  const manual = { tier: "medium" as const, manual: sol, variant: "high" };
  expect(resolvePicker(all, manual)).toMatchObject({ current: sol, manual: true, variant: "high" });
  expect(resolvePicker(all, { tier: "medium" })).toMatchObject({ current: sol, manual: false, variant: null });
  expect(resolvePicker([sonnet], manual)).toMatchObject({ current: sonnet, manual: false, variant: null });
  expect(resolvePicker([sol, luna], { tier: "large", manual: luna })?.current).toBe(luna);
});

test("unknown prices never count as zero and ties have stable ordering", () => {
  const unknown = { ...sonnet, routing: sonnet.routing && { ...sonnet.routing, rank: null } };
  expect(resolveClass([unknown, sol], "medium")).toBe(sol);
  expect(resolveClass([unknown], "medium")).toBeNull();
  const tie = { ...sol, modelID: "A" };
  expect(resolveClass([sol, tie], "medium")).toBe(tie);
  expect(resolveClass([tie, sol], "medium")).toBe(tie);
});

test("a direct connection stays manual until the user returns to the dial", () => {
  const local = { providerID: "local", modelID: "Sol", title: "Sol", provider: "Local" };
  expect(resolvePicker([...all, local], initialChoice([...all, local], { model: local, variant: null }))).toMatchObject({ current: local, manual: true });
  expect(resolvePicker([...all, local], { tier: "medium" })?.current).toBe(sol);
});

test("external models are selectable by name and never enter automatic routing", () => {
  const external = { ...sol, providerID: "openai", provider: "OpenAI" };
  const options = [external, sol];
  expect(resolvePicker(options)?.current).toBe(sol);
  expect(resolvePicker(options, { tier: "medium", manual: external })?.current).toBe(external);
  expect(resolveClass([external], "medium")).toBeNull();
});

test("provider sections keep managed models separate from direct connections even with the same model name", () => {
  const gpt = { ...sol, title: "GPT-6.2 Sol" };
  const direct = { ...gpt, providerID: "openai", provider: "OpenAI", routing: undefined };
  const claude = { ...sonnet, title: "Claude Sonnet" };
  const options = [direct, gpt, claude, { ...opus, title: "Claude Opus" }];
  const groups = groupModels(options, "");
  expect(groups.map(g => g.name)).toEqual(["Eigenwelt", "OpenAI"]);
  expect(groups[0].items.map(m => m.title)).toEqual(["Claude Sonnet", "GPT-6.2 Sol", "Claude Opus"]);
  expect(groupModels(options, "openai").flatMap(g => g.items)).toEqual([direct]);
  expect(groupModels(options, "sol").flatMap(g => g.items)).toEqual([gpt, direct]);
  expect(groupModels(options, "sonnet")[0].items).toEqual([claude]);
});

test("any enabled Eigenwelt model can be assigned to multiple independent stages", () => {
  const preferred: Candidate = { ...opus, routing: opus.routing && { ...opus.routing, defaultFor: ["small", "medium"] } };
  const options = [luna, sol, preferred];
  expect(resolveClass(options, "small")).toBe(preferred);
  expect(resolveClass(options, "medium")).toBe(preferred);
  expect(resolveClass(options, "large")).toBe(preferred);
  expect(resolveClass([luna, sol], "small")).toBe(luna);
  expect(resolveClass([luna, sol], "medium")).toBe(sol);
  expect(resolveClass([{ ...preferred, providerID: "external" }, sol], "medium")).toBe(sol);
});

test("a model outside automatic selection can be an explicit firm default", () => {
  const model = option("Manual", null, null);
  const preferred: Candidate = { ...model, routing: model.routing && { ...model.routing, defaultFor: ["large"] } };
  expect(resolveClass([opus, preferred], "large")).toBe(preferred);
  expect(initialChoice([opus, preferred], { model, variant: null })).toEqual({ tier: "large" });
  expect(resolveClass([preferred, luna], "small")).toBe(luna);
});

test("a display-only difficulty alone never creates a slider candidate", () => {
  const cheap = option("Manual", null, null);
  const manual: Candidate = { ...cheap, routing: cheap.routing && { ...cheap.routing, displayTier: "medium", defaultFor: [] } };
  expect(resolveClass([manual], "medium")).toBeNull();
  expect(resolvePicker([manual, sol])?.current).toBe(sol);
  expect(resolvePicker([manual, luna])?.enabled).toEqual([true, false, false]);
  expect(resolvePicker([manual, sol], { tier: "medium", manual })).toMatchObject({ current: manual, manual: true });
});

test("Eigenwelt lists Default, High, Low, then unclassified. Other providers stay alphabetical", () => {
  const unknown = option("Aardvark", null, null);
  const low: Candidate = { ...unknown, title: "GLM", routing: unknown.routing && { ...unknown.routing, displayTier: "small" } };
  const direct = [sol, opus, luna].map(m => ({ ...m, providerID: "external", provider: "Other" }));
  const items = [unknown, luna, ...direct, sol, opus, low, sonnet];
  const [ours, other] = groupModels(items, "");
  expect(ours.items.map(m => m.title)).toEqual(["Sol", "Sonnet", "Opus", "GLM", "Luna", "Aardvark"]);
  expect(other.items.map(m => m.title)).toEqual(["Luna", "Opus", "Sol"]);
  expect(groupModels(items, "eigenwelt")[0].items).toEqual(ours.items);
});

test("Low compares only eligible regional models including DeepSeek", () => {
  const eu = option("DeepSeek EU", "small", 2);
  const us = option("DeepSeek US", "small", 1);
  const external = { ...us, providerID: "direct" };
  expect(resolveClass([eu, external], "small")).toBe(eu);
  expect(resolveClass([eu, us], "small")).toBe(us);
  expect(resolveClass([eu, us, luna], "small")).toBe(luna);
});

test("the old model moves to its own dial position only on an exact match", () => {
  for (const model of [luna, sol, opus]) {
    const choice = initialChoice(all, { model, variant: null });
    expect(choice).toEqual({ tier: model.routing?.tier });
    expect(resolvePicker(all, choice)).toMatchObject({ manual: false, current: model });
  }
  const otherRegion = { ...sol, modelID: "Sol US", title: sol.title };
  const available = [...all, otherRegion];
  const choice = initialChoice(available, { model: otherRegion, variant: "high" });
  expect(resolvePicker(available, choice)).toMatchObject({ manual: true, current: otherRegion, variant: "high" });
  const external = { ...sol, providerID: "openai" };
  const connected = [...available, external];
  expect(resolvePicker(connected, initialChoice(connected, { model: external, variant: "low" })))
    .toMatchObject({ manual: true, current: external, variant: "low" });
});

test("migration respects the admin default once and preserves a manual choice through later policy changes", () => {
  const preferred: Candidate = { ...sonnet, routing: sonnet.routing && { ...sonnet.routing, defaultFor: ["medium"] } };
  const original = [preferred, sol];
  const auto = initialChoice(original, { model: sonnet, variant: null });
  const manual = initialChoice(original, { model: sol, variant: "high" });
  expect(resolvePicker(original, auto)).toMatchObject({ current: preferred, manual: false });
  expect(resolvePicker(original, manual)).toMatchObject({ current: sol, variant: "high", manual: true });
  const refreshed = [sonnet, sol];
  expect(resolvePicker(refreshed, auto)).toMatchObject({ current: sol, manual: false });
  expect(resolvePicker(refreshed, manual)).toMatchObject({ current: sol, variant: "high", manual: true });
  expect(resolvePicker([sonnet], manual)).toMatchObject({ current: sonnet, manual: false, variant: null });
});

test("fresh installs, auto-assigned models and removed models start on Default. Unclassified choices stay manual", () => {
  expect(initialChoice(all, null)).toEqual({ tier: "medium" });
  expect(initialChoice(all, { model: luna, autoSelected: true, variant: null })).toEqual({ tier: "medium" });
  expect(initialChoice(all, { model: option("retired", "large", 0), variant: null })).toEqual({ tier: "medium" });
  const model = option("Manual", null, null);
  const available = [...all, model];
  expect(resolvePicker(available, initialChoice(available, { model, variant: "low" })))
    .toMatchObject({ current: model, manual: true, variant: "low" });
});
