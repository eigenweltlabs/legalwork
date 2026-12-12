import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("a record is shared with roles, followers and read-only, and a type keeps a rule for new records with Apply to existing", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/back-office-sharing.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Back Office sharing flow passed");
}, 30_000);
