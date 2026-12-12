import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("the project Share dialog shares people like a record: roles, its matters, colleagues who manage, before the firm and with sync off", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/project-share-people.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Project share people flow passed");
}, 30_000);
