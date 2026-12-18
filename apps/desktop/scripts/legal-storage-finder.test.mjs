import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("Finder bounds refresh work and detects identical Trash restores across restarts", { skip: process.platform !== "darwin" }, () => {
  const temp = mkdtempSync(join(tmpdir(), "lw-finder-tests-"));
  const executable = join(temp, "tests");
  try {
    const target = (process.arch === "arm64" ? "arm64" : "x86_64") + "-apple-macos13";
    execFileSync("/usr/bin/xcrun", ["swiftc", "-swift-version", "5", "-parse-as-library", "-target", target,
      "Shared.swift", "Provider.swift", "Enumerator.swift", "Tests.swift", "-o", executable],
    { cwd: new URL("../native/legal-storage/", import.meta.url) });
    execFileSync(executable);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
