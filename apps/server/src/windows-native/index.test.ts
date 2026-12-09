import { expect, test } from "bun:test";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandEnvironment, windowsNative, windowsPathContains } from "./index.js";

test("expands environment names like Windows, case-insensitively, keeping unknown names", () => {
  const env = { USERPROFILE: "C:\\Users\\Example", LocalAppData: "C:\\Users\\Example\\AppData\\Local" };
  expect(expandEnvironment("%userprofile%\\Box", env)).toBe("C:\\Users\\Example\\Box");
  expect(expandEnvironment("%LOCALAPPDATA%\\Box\\Box", env)).toBe("C:\\Users\\Example\\AppData\\Local\\Box\\Box");
  expect(expandEnvironment("%MISSING%\\x", env)).toBe("%MISSING%\\x");
});

test("sync-root containment follows the PowerShell helper's path rules", () => {
  const env = { USERPROFILE: "C:\\Users\\Example" };
  expect(windowsPathContains("C:\\Users\\Example\\OneDrive", "C:\\Users\\Example\\OneDrive", env)).toBe(true);
  expect(windowsPathContains("C:\\Users\\Example\\OneDrive\\", "c:\\users\\example\\onedrive\\Matter\\", env)).toBe(true);
  expect(windowsPathContains("C:\\Users\\Example\\OneDrive", "C:\\Users\\Example\\OneDrive - Firm\\Matter", env)).toBe(false);
  expect(windowsPathContains("%USERPROFILE%\\Box", "C:\\Users\\Example\\Box\\Case", env)).toBe(true);
  // Drive letters alone are drive roots; relative and empty roots never match.
  expect(windowsPathContains("G", "G:\\My Drive\\Case", env)).toBe(true);
  expect(windowsPathContains("G:", "G:\\", env)).toBe(true);
  expect(windowsPathContains("Box", "C:\\Box\\Case", env)).toBe(false);
  expect(windowsPathContains("  ", "C:\\Case", env)).toBe(false);
  expect(windowsPathContains("\\\\server\\share\\Sync", "\\\\server\\share\\Sync\\Case", env)).toBe(true);
});

test.skipIf(process.platform === "win32")("is a no-op outside Windows", () => {
  expect(windowsNative()).toBeNull();
});

test.skipIf(process.platform !== "win32")("reads Windows facts without starting a process", async () => {
  const native = windowsNative();
  if (!native) throw new Error("Koffi did not load");
  expect(native.currentUserSid()).toMatch(/^S-1-5-/);
  expect(native.registrySubkeys("HKCU", "Software\\LegalWork-missing-key-test")).toBeNull();
  expect(native.registryString("HKCU", "Environment", "LegalWork-missing-value-test")).toBeNull();
  const local = await mkdtemp(join(tmpdir(), "LegalWork-native-"));
  try {
    expect(native.isUnderCloudSyncRoot(local)).toBe(false);
    expect(native.isUnderCloudSyncRoot(join(local, "missing"))).toBe(false);
    expect(() => native.pinCloudEntry(join(local, "missing"))).toThrow();
    // Hidden, a file can't be overwritten in place, but a rename replaces it (visible again).
    const marker = join(local, ".marker.json");
    await writeFile(marker, "1");
    expect(native.setFileHidden(marker, true)).toBe(true);
    await expect(writeFile(marker, "2")).rejects.toMatchObject({ code: "EPERM" });
    await writeFile(`${marker}.tmp`, "3");
    await rename(`${marker}.tmp`, marker);
    expect(native.setFileHidden(marker, true)).toBe(true);
    expect(native.setFileHidden(marker, false)).toBe(true);
    await writeFile(marker, "4");
    expect(native.setFileHidden(join(local, "missing.json"), true)).toBe(false);
  } finally { await rm(local, { recursive: true, force: true }); }
  expect(native.keepProcessAtFullSpeed(0)).toBe(false);
  // Local drives are no mapped network drives.
  expect(native.networkDrives().some(({ drive }) => drive === "C:")).toBe(false);
});
