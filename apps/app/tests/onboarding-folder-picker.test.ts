import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("onboarding's first project chooses its folder in the app's folder picker", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/onboarding-folder-picker.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Onboarding folder flow passed");
}, 30_000);
