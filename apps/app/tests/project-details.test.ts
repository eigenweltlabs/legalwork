import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// The interactive test needs its own DOM and project stores.
test("Project details show the project's matters, next deadline and actions, and create a review in the project", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/project-details.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Project details passed");
}, 30_000);
