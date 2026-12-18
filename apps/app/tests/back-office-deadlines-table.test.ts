import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("the Deadlines table in Back Office: old links and views carry over, default columns, no Add or Share, Open in calendar", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/back-office-deadlines-table.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Deadlines table passed");
}, 30_000);
