import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("records from another system: the type's Settings, the record panel with its details, and no Add for them", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/back-office-external.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Back Office external flow passed");
}, 60_000);
