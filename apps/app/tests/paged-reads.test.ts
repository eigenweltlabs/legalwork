import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("with a few hundred records, Back Office, a project's record picker and the time sheet read only by query and by id", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/paged-reads.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Paged reads passed");
}, 60_000);
