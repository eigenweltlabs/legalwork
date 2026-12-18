import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("the Tasks table in Back Office: old links and views carry over, link columns, Open task", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/back-office-tasks-table.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Tasks table passed");
}, 30_000);
