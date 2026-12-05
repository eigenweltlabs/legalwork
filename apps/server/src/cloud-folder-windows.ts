import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { windowsNative, windowsPathContains, type RegistryRoot, type WindowsNative } from "./windows-native/index.js";

const SYNC_ROOTS = "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager";
const DRIVE_SHARES = "Software\\Google\\DriveFS\\Share";
const DRIVE_DEFAULTS: [RegistryRoot, string][] = [["HKLM", "Software\\Policies\\Google\\DriveFS"], ["HKCU", "Software\\Google\\DriveFS"], ["HKLM", "Software\\Google\\DriveFS"]];

/** Registry hints first, then the Cloud Files API. Reads metadata only. */
export function windowsCloudFolder(native: WindowsNative, path: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const target = win32.resolve(path);
  const inside = (root: string | null) => root !== null && windowsPathContains(root, target, env);
  // Explorer's provider registrations still identify configured cloud folders
  // when their client or the cloud-file filter is not running yet.
  const sid = native.currentUserSid();
  for (const provider of native.registrySubkeys("HKLM", SYNC_ROOTS) ?? []) {
    const parts = provider.split("!");
    if (parts.length > 1 && parts[1] !== sid) continue;
    if (inside(native.registryString("HKLM", `${SYNC_ROOTS}\\${provider}\\UserSyncRoots`, sid))) return true;
  }
  // Google Drive's live mount registrations also cover drive letters chosen in
  // its UI and multiple accounts. Do not assume G: or a folder display name.
  const shares = native.registrySubkeys("HKCU", DRIVE_SHARES) === null ? [] : [DRIVE_SHARES];
  for (let index = 0; index < shares.length; index++) {
    if (inside(native.registryString("HKCU", shares[index], "MountPoint"))) return true;
    shares.push(...(native.registrySubkeys("HKCU", shares[index]) ?? []).map(name => `${shares[index]}\\${name}`));
  }
  // Documented administrator/user mount configuration, highest priority first.
  for (const [root, key] of DRIVE_DEFAULTS) {
    const mount = native.registryString(root, key, "DefaultMountPoint");
    if (!mount) continue;
    if (inside(mount)) return true;
    break;
  }
  // Box documents a configurable parent directory; the mount itself is Box.
  // Require client installation evidence before treating the default as a root.
  const box = native.registrySubkeys("HKLM", "Software\\Box\\Box") !== null;
  if (box || existsSync(win32.join(env.LOCALAPPDATA ?? "", "Box", "Box"))) {
    if (inside(win32.join(env.USERPROFILE ?? "", "Box"))) return true;
    const parent = box ? native.registryString("HKLM", "Software\\Box\\Box", "CustomBoxLocation") : null;
    if (parent && inside(win32.join(parent, "Box"))) return true;
  }
  // Covers OneDrive/SharePoint, iCloud, Dropbox and other CFAPI providers,
  // regardless of hydration state. Unexpected API errors propagate.
  return native.isUnderCloudSyncRoot(target);
}

export async function isWindowsCloudFolder(path: string): Promise<boolean> {
  const native = windowsNative();
  if (!native) throw new Error("Windows API access is unavailable");
  return windowsCloudFolder(native, path);
}
