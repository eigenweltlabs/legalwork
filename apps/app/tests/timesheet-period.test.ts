import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("the daily views read their period and the bookings beyond it, and show what the whole timesheet shows", () => {
  const fixture = fileURLToPath(new URL("./fixtures/timesheet-period.tsx", import.meta.url));
  const result = Bun.spawnSync([process.execPath, fixture], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Timesheet period reads passed");
}, 60_000);
