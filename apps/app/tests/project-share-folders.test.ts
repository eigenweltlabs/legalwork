import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// In its own process: the fixture sets up its own DOM.
test("Share dialog: folder connections are part of What is shared; folders only here and who can't open a LegalStorage folder stay in sight", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/project-share-folders.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Project share folders flow passed");
}, 30_000);
