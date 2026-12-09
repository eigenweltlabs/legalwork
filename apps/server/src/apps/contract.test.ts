import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("the legalwork-apps skill's contract reference is generated from the current contract", () => {
  const server = fileURLToPath(new URL("../..", import.meta.url));
  // A literal URL, so CI selects this test when the generator or its kit sources change (scripts/ci/test-dependencies.mjs).
  const generator = fileURLToPath(new URL("../../scripts/gen-apps-skill.ts", import.meta.url));
  const check = spawnSync(process.execPath, [generator, "--check"], { cwd: server, encoding: "utf8" });
  expect(`${check.stdout}${check.stderr}`).toContain("is current");
  expect(check.status).toBe(0);
});

test("the kit names exactly the deadline rules and facts the calculator has", async () => {
  const { DEADLINE_SKILLS, DeadlineInputSchema } = await import("../calendar/deadline-rules.js");
  const { KIT_DEADLINE_RULES, KIT_TYPES } = await import("./schema.js");
  expect<string[]>([...KIT_DEADLINE_RULES]).toEqual(DEADLINE_SKILLS.flatMap((skill) => skill.rules));
  // The DeadlineInput type the skill's reference shows: one key per fact the calculator takes, no more and no fewer.
  const shown = /^type DeadlineInput = \{\n([\s\S]*?)^\};$/m.exec(KIT_TYPES)?.[1] ?? "";
  const keys = [...shown.matchAll(/^ {2}(\w+)\??:/gm)].map((match) => match[1] ?? "");
  expect(keys.sort()).toEqual(Object.keys(DeadlineInputSchema.shape).sort());
});
