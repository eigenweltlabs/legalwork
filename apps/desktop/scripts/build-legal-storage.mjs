import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../native/legal-storage/", import.meta.url));
const icon = fileURLToPath(new URL("../../app/src/assets/legal-storage.png", import.meta.url));
const files = ["Shared.swift", "Host.swift", "Provider.swift", "Enumerator.swift", "Assets.xcassets/Contents.json",
  "Assets.xcassets/LegalStorage.symbolset/Contents.json", "Assets.xcassets/LegalStorage.symbolset/LegalStorage.svg"];

export function providerFingerprint() {
  const hash = createHash("sha256").update(readFileSync(import.meta.filename)).update(readFileSync(icon));
  for (const file of files) hash.update(readFileSync(join(source, file)));
  return hash.digest("hex");
}

const run = (tool, args, input) => execFileSync(tool, args, { input, encoding: "utf8", cwd: source });
const plist = (path, values) => run("/usr/bin/plutil", ["-convert", "xml1", "-o", path, "-"], JSON.stringify(values));

/** Sign from the inside out. A team-prefixed macOS app group is private to
 * the host and provider. Unprovisioned / ad hoc builds omit this capability. */
export function buildLegalStorage(app, identifier, identity, team, production = false, keychain) {
  if (!identity || identity === "-") return;
  // Finder labels a single-domain provider with the containing app's name.
  // Keep the main LegalWork app's name, icon and entitlements independent.
  const stage = mkdtempSync(join(tmpdir(), "lw-provider-"));
  const host = join(stage, "LegalStorage.app");
  const extension = join(host, "Contents/PlugIns/Provider.appex");
  const hostID = identifier + ".storage";
  const group = team + "." + hostID;
  const version = run("/usr/bin/plutil", ["-extract", "CFBundleVersion", "raw", "-o", "-", join(app, "Contents/Info.plist")]).trim();
  try {
    const iconset = join(stage, "Storage.iconset");
    mkdirSync(iconset);
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const name = "icon_" + size + "x" + size + (scale === 2 ? "@2x" : "") + ".png";
        run("/usr/bin/sips", ["-Z", String(size * scale), icon, "--out", join(iconset, name)]);
      }
    }
    for (const target of [extension, host]) {
      const provider = target === extension;
      const name = provider ? "Provider" : "LegalStorage";
      const bundleID = provider ? hostID + ".provider" : hostID;
      const contents = join(target, "Contents");
      const binary = join(contents, "MacOS", name);
      mkdirSync(join(contents, "MacOS"), { recursive: true });
      mkdirSync(join(contents, "Resources"), { recursive: true });
      run("/usr/bin/iconutil", ["-c", "icns", iconset, "-o", join(contents, "Resources/Storage.icns")]);
      if (provider) run("/usr/bin/xcrun", ["actool", "--compile", join(contents, "Resources"), "--platform", "macosx",
        "--minimum-deployment-target", "13.0", "--target-device", "mac", "Assets.xcassets"]);
      plist(join(contents, "Info.plist"), {
        CFBundleIdentifier: bundleID, CFBundleExecutable: name, CFBundleName: "LegalStorage", CFBundleDisplayName: "LegalStorage",
        CFBundlePackageType: provider ? "XPC!" : "APPL", CFBundleVersion: version, CFBundleShortVersionString: "1.0",
        CFBundleIconFile: "Storage.icns", LegalStorageGroup: group, LSMinimumSystemVersion: "13.0",
        ...(provider ? {
          CFBundleIcons: { CFBundlePrimaryIcon: { CFBundleSymbolName: "LegalStorage" } },
          NSExtension: {
            NSExtensionPointIdentifier: "com.apple.fileprovider-nonui", NSExtensionPrincipalClass: "LegalStorageProvider",
            NSExtensionFileProviderSupportsEnumeration: true, NSExtensionFileProviderDocumentGroup: group,
          },
        } : { LSBackgroundOnly: true }),
      });
      const slices = (production ? ["arm64", "x86_64"] : [process.arch === "arm64" ? "arm64" : "x86_64"]).map(arch => {
        const slice = join(stage, name + arch);
        run("/usr/bin/xcrun", ["swiftc", "-swift-version", "5", "-O", "-target", arch + "-apple-macos13", "-parse-as-library",
          "Shared.swift", ...(provider ? ["-application-extension", "-Xlinker", "-e", "-Xlinker", "_NSExtensionMain", "Provider.swift", "Enumerator.swift"] : ["Host.swift"]), "-o", slice]);
        return slice;
      });
      run("/usr/bin/lipo", ["-create", ...slices, "-output", binary]);
      const entitlements = join(stage, "entitlements.plist");
      plist(entitlements, {
        "com.apple.security.application-groups": [group],
        ...(provider ? { "com.apple.security.app-sandbox": true, "com.apple.security.network.client": true } : {}),
      });
      run("/usr/bin/codesign", ["--force", "--sign", identity, ...(keychain ? ["--keychain", keychain] : []), "--identifier", bundleID, "--options", "runtime", ...(production ? ["--timestamp"] : []),
        "--entitlements", entitlements, target]);
    }
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", host]);
    // A second .app under Electron can be unregistered by Launch Services.
    // Ship a sealed archive and install the verified helper at a stable URL.
    const resources = join(app, "Contents/Resources");
    run("/usr/bin/ditto", ["-c", "-k", "--keepParent", host, join(resources, "LegalStorage.zip")]);
    const sha256 = createHash("sha256").update(readFileSync(join(host, "Contents/MacOS/LegalStorage"))).digest("hex");
    writeFileSync(join(resources, "LegalStorage.json"), JSON.stringify({ identifier, sha256 }));
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
