import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("dragging the Back Office and review grid scrollbars fast stays within React's update depth", () => {
  // Own process: the fixture installs DOM globals, a frame loop and a fake ResizeObserver.
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/grid-fast-scroll.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stdout: "pipe", stderr: "pipe",
  });
  const stderr = new TextDecoder().decode(result.stderr);
  if (result.exitCode !== 0) throw new Error(stderr);
  expect(new TextDecoder().decode(result.stdout)).toContain("Fast grid scrolling passed");
}, 60_000);
