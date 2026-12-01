import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { expandEnvironment, windowsNative, windowsPathContains, type RegistryRoot, type WindowsNative } from "./windows-native/index.js";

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
  // Tresorit syncs tresors into a plain folder, Tresorit in the profile by
  // default, without registering it with Windows. Require its installation.
  if (existsSync(win32.join(env.LOCALAPPDATA ?? "", "Tresorit")) && inside(win32.join(env.USERPROFILE ?? "", "Tresorit"))) return true;
  // Covers OneDrive/SharePoint, iCloud, Dropbox and other CFAPI providers,
  // regardless of hydration state. Unexpected API errors propagate.
  return native.isUnderCloudSyncRoot(target);
}

/** The scripts and checks find sync folders in the OS user's own profile, also when dev gives the app an isolated one. */
function scriptEnv(userHome: string): NodeJS.ProcessEnv {
  return { ...process.env, USERPROFILE: userHome };
}

export async function isWindowsCloudFolder(path: string, userHome: string): Promise<boolean> {
  const native = windowsNative();
  if (!native) throw new Error("Windows API access is unavailable");
  return windowsCloudFolder(native, path, scriptEnv(userHome));
}

/** A registered root as Windows reads it: variables expanded, a bare drive letter as that drive. */
function registeredRoot(root: string, env: NodeJS.ProcessEnv): string | null {
  let expanded = expandEnvironment(root, env);
  if (/^[A-Za-z]:?$/.test(expanded)) expanded = `${expanded[0]}:\\`;
  return win32.isAbsolute(expanded) ? win32.resolve(expanded) : null;
}

/**
 * Every sync app's folder on this computer, by its registration with Windows
 * or the app: its registration name and root. Reads the registry and folder
 * names only, as the cloud check does.
 */
export async function windowsCloudRoots(userHome: string): Promise<{ name: string; root: string }[]> {
  const native = windowsNative();
  if (!native) return [];
  const env = scriptEnv(userHome);
  const roots: { name: string; root: string }[] = [];
  const add = (name: string, root: string | null) => { const at = root && registeredRoot(root, env); if (at) roots.push({ name, root: at }); };
  const sid = native.currentUserSid();
  for (const provider of native.registrySubkeys("HKLM", SYNC_ROOTS) ?? []) {
    const parts = provider.split("!");
    if (parts.length > 1 && parts[1] !== sid) continue;
    add(parts[0], native.registryString("HKLM", `${SYNC_ROOTS}\\${provider}\\UserSyncRoots`, sid));
  }
  const shares = native.registrySubkeys("HKCU", DRIVE_SHARES) === null ? [] : [DRIVE_SHARES];
  for (let index = 0; index < shares.length; index++) {
    add("GoogleDrive", native.registryString("HKCU", shares[index], "MountPoint"));
    shares.push(...(native.registrySubkeys("HKCU", shares[index]) ?? []).map(name => `${shares[index]}\\${name}`));
  }
  const box = win32.join(env.USERPROFILE ?? "", "Box");
  if (existsSync(box)) add("Box", box);
  const tresorit = win32.join(env.USERPROFILE ?? "", "Tresorit");
  if (existsSync(win32.join(env.LOCALAPPDATA ?? "", "Tresorit")) && existsSync(tresorit)) add("Tresorit", tresorit);
  return roots;
}
