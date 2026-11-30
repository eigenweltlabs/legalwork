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
  // Tresorit syncs tresors into a plain folder, Tresorit in the profile by
  // default, without registering it with Windows. Require its installation.
  if (existsSync(win32.join(env.LOCALAPPDATA ?? "", "Tresorit")) && inside(win32.join(env.USERPROFILE ?? "", "Tresorit"))) return true;
  // Covers OneDrive/SharePoint, iCloud, Dropbox and other CFAPI providers,
  // regardless of hydration state. Unexpected API errors propagate.
  return native.isUnderCloudSyncRoot(target);
}

export async function isWindowsCloudFolder(path: string): Promise<boolean> {
  const native = windowsNative();
  if (!native) throw new Error("Windows API access is unavailable");
  return windowsCloudFolder(native, path);
}

// Fixed code only, no input. One "service|root" line per sync app folder.
const rootsScript = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
function Read-Key([string]$key) {
  if (Test-Path -LiteralPath $key) { Get-Item -LiteralPath $key }
}
function Root([string]$root) {
  $root=[Environment]::ExpandEnvironmentVariables($root)
  if ($root -match '^[A-Za-z]:?$') { $root=$root.Substring(0,1)+':\' }
  if ([IO.Path]::IsPathRooted($root)) { [IO.Path]::GetFullPath($root) }
}
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$providers=Read-Key 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager'
if ($providers) {
  foreach ($provider in (Get-ChildItem -LiteralPath $providers.PSPath)) {
    $parts=$provider.PSChildName.Split('!')
    if ($parts.Length -gt 1 -and $parts[1] -ne $sid) { continue }
    $roots=Read-Key ($provider.PSPath+'\UserSyncRoots')
    if ($roots -and $roots.GetValue($sid)) { $parts[0]+'|'+(Root $roots.GetValue($sid)) }
  }
}
$share=Read-Key 'HKCU:\Software\Google\DriveFS\Share'
if ($share) {
  foreach ($key in @($share)+@(Get-ChildItem -LiteralPath $share.PSPath -Recurse)) {
    if ($key.GetValue('MountPoint')) { 'GoogleDrive|'+(Root $key.GetValue('MountPoint')) }
  }
}
if (Test-Path -LiteralPath (Join-Path $env:USERPROFILE 'Box')) { 'Box|'+(Join-Path $env:USERPROFILE 'Box') }
if ((Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'Tresorit')) -and (Test-Path -LiteralPath (Join-Path $env:USERPROFILE 'Tresorit'))) { 'Tresorit|'+(Join-Path $env:USERPROFILE 'Tresorit') }
`;

/** Every sync app's folder on this computer, by its registration with Windows or the app: its registration name and root. */
export async function windowsCloudRoots(): Promise<{ name: string; root: string }[]> {
  const executable = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const stdout = await new Promise<string>((resolveOutput, reject) => {
    execFile(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(rootsScript, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 15_000, encoding: "utf8" },
      (error, output) => error ? reject(error) : resolveOutput(output));
  });
  return stdout.split(/\r?\n/).flatMap((line) => {
    const [name, root] = line.trim().split("|");
    return name && root ? [{ name, root }] : [];
  });
}
