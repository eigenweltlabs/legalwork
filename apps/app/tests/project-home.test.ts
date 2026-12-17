import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// The interactive test needs its own DOM and project stores.
test("Project Home sends and reopens chats, opens workspace tabs and creates a review in the selected project", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/project-home.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Project Home passed");
}, 30_000);
