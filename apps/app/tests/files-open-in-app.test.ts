import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// In its own process: the fixture stubs the desktop bridge and toasts for itself only.
test("Open in app: Legal storage files from their synced folder, others where they are, at their web address or as a copy", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/files-open-in-app.ts", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Open in app flow passed");
}, 30_000);
