import { execFile } from "node:child_process";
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
  // Tresorit Drive is a virtual network drive, T: by default, whose folders are
  // the tresors: \\tresoritdrive_<id>.drive.tresorit.com\Tresorit Drive(<id>).
  if (TRESORIT_DRIVE.test(target)) return true;
  // Covers OneDrive/SharePoint, iCloud, Dropbox and other CFAPI providers,
  // regardless of hydration state. Unexpected API errors propagate.
  return native.isUnderCloudSyncRoot(target);
}

/**
 * A PowerShell answer (folder-location's mapped drives, Tresorit Drive) starts
 * a process, and listing a project's folders asks the same questions many
 * times: an answer this recent is reused, and questions asked at the same time
 * share one run. A failed run is not kept.
 */
const RECENT_MS = 30_000;
export function recentAnswer<T>(answers: Map<string, { at: number; value: Promise<T> }>, key: string, ask: () => Promise<T>): Promise<T> {
  const hit = answers.get(key);
  if (hit && Date.now() - hit.at < RECENT_MS) return hit.value;
  const value = ask();
  answers.set(key, { at: Date.now(), value });
  value.catch(() => { if (answers.get(key)?.value === value) answers.delete(key); });
  return value;
}

/** The scripts and checks find sync folders in the OS user's own profile, also when dev gives the app an isolated one. */
function scriptEnv(userHome: string): NodeJS.ProcessEnv {
  return { ...process.env, USERPROFILE: userHome };
}

export async function isWindowsCloudFolder(path: string, userHome: string): Promise<boolean> {
  const native = windowsNative();
  if (!native) throw new Error("Windows API access is unavailable");
  if (windowsCloudFolder(native, path, scriptEnv(userHome))) return true;
  // Tresorit Drive by its drive letter.
  return (await tresoritDriveRoots()).some((root) => windowsPathContains(root, win32.resolve(path)));
}

const TRESORIT_DRIVE = /^\\\\[^\\]+\.drive\.tresorit\.com\\/i;
/** A mapped drive's address is Tresorit Drive's: \\tresoritdrive_<id>.drive.tresorit.com\Tresorit Drive(<id>). */
export const isTresoritDrive = (address: string) => TRESORIT_DRIVE.test(address);
// Fixed code only, no input. One "letter|address" line per network drive.
const networkDrivesScript = "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=4' | ForEach-Object { $_.DeviceID + '|' + $_.ProviderName }";
let tresoritDrives: { at: number; roots: Promise<string[]> } | null = null;

/** Tresorit Drive's letters and addresses, asked of Windows at most every 5 minutes: only a mapped drive's letter needs it. */
function tresoritDriveRoots(): Promise<string[]> {
  if (tresoritDrives && Date.now() - tresoritDrives.at < 5 * 60_000) return tresoritDrives.roots;
  const executable = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const roots = new Promise<string>((resolveOutput, reject) => {
    execFile(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(networkDrivesScript, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 15_000, encoding: "utf8" }, (error, output) => error ? reject(error) : resolveOutput(output));
  }).then((output) => output.split(/\r?\n/).flatMap((line) => {
    const [letter, address] = line.trim().split("|");
    return letter && address && TRESORIT_DRIVE.test(address) ? [`${letter}\\`, address] : [];
  }), () => []);
  tresoritDrives = { at: Date.now(), roots };
  return roots;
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
export async function windowsCloudRoots(userHome: string): Promise<{ name: string; root: string; partial?: true }[]> {
  const native = windowsNative();
  if (!native) return [];
  const env = scriptEnv(userHome);
  const roots: { name: string; root: string; partial?: true }[] = [];
  const add = (name: string, root: string | null, partial?: true) => { const at = root && registeredRoot(root, env); if (at) roots.push({ name, root: at, ...(partial ? { partial } : {}) }); };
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
  // Only the tresors chosen to sync to this computer: Tresorit Drive has them all.
  if (existsSync(win32.join(env.LOCALAPPDATA ?? "", "Tresorit")) && existsSync(tresorit)) add("Tresorit", tresorit, true);
  // Tresorit Drive, by its drive letter and by the address paths resolve to.
  for (const root of await tresoritDriveRoots()) roots.push({ name: "Tresorit", root });
  return roots;
}
