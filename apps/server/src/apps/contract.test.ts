import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("the legalwork-apps skill's contract reference is generated from the current contract", () => {
  const server = fileURLToPath(new URL("../..", import.meta.url));
  const check = spawnSync(process.execPath, ["scripts/gen-apps-skill.ts", "--check"], { cwd: server, encoding: "utf8" });
  expect(`${check.stdout}${check.stderr}`).toContain("is current");
  expect(check.status).toBe(0);
});
