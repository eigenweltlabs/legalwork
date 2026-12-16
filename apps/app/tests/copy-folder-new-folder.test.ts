import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("copying a folder into LegalStorage can make a new folder there and copies into it", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/copy-folder-new-folder.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Copy folder new folder passed");
}, 30_000);
