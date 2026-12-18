import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installFinderHost } from "./finder.js";
import { scratch } from "./volume.js";

// No Launch Services changes, domains or real user profiles in this test.
test.skipIf(process.platform !== "darwin")("install, reuse and safely update the signed Finder host at one stable URL", async () => {
  await scratch(async root => {
    const support = join(root, "Application Support");
    const app = join(root, "LegalStorage.app");
    const contents = join(app, "Contents");
    const binary = join(contents, "MacOS/LegalStorage");
    const identifier = "com.example.test.storagefixture";
    const manifest = join(root, "LegalStorage.json");
    await mkdir(join(contents, "MacOS"), { recursive: true });
    await copyFile("/usr/bin/true", binary);
    async function bundle(version: string) {
      const plist = { CFBundleIdentifier: identifier + ".storage", CFBundleExecutable: "LegalStorage",
        CFBundlePackageType: "APPL", CFBundleVersion: version };
      execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", join(contents, "Info.plist"), "-"], { input: JSON.stringify(plist) });
      execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", app], { stdio: "pipe" });
      execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, join(root, "LegalStorage.zip")]);
      const sha256 = createHash("sha256").update(await readFile(binary)).digest("hex");
      await writeFile(manifest, JSON.stringify({ identifier, sha256 }));
    }
    await bundle("1");
    const first = await installFinderHost(root, support);
    expect(first.updated).toBe(true);
    const original = await stat(first.host);
    expect(await installFinderHost(root, support)).toEqual({ ...first, updated: false });
    expect((await stat(first.host)).ino).toBe(original.ino);

    await writeFile(manifest, JSON.stringify({ identifier, sha256: "0".repeat(64) }));
    await expect(installFinderHost(root, support)).rejects.toThrow("Invalid LegalStorage helper");
    expect((await stat(first.host)).ino).toBe(original.ino);

    await bundle("2");
    expect(await installFinderHost(root, support)).toEqual(first);
    expect((await stat(first.host)).ino).not.toBe(original.ino);
    expect(await readdir(join(support, identifier, "Runtime"))).toEqual(["LegalStorage.app"]);
  });
}, 20_000);
