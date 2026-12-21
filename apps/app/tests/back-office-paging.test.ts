import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("Back Office reads pages: on scroll, by search, per board column, for the calendar range, for pickers, after saves and model changes, and for CSV export", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/back-office-paging.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Back Office paging passed");
}, 30_000);
