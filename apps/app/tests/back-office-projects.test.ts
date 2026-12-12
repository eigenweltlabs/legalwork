import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("a matter lists its projects, the Projects table only edits, and Project Home shows the firm's project fields and the matter's own", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/back-office-projects.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Back Office projects flow passed");
}, 30_000);
