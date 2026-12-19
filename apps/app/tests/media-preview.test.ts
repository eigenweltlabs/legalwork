import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

for (const kind of ["video", "audio"]) {
  test(`${kind} playback speed remains usable${kind === "video" ? " before, during and after fullscreen" : ""}`, () => {
    const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/media-preview.tsx", import.meta.url)), kind], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
    expect(new TextDecoder().decode(result.stdout)).toContain("Media preview playback speed passed");
  }, 15_000);
}
