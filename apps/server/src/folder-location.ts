import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { basename, join, posix, relative, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import type { ProjectFolderLocation } from "@legalwork/types/workspace";
import { cloudPlace, cloudRoots, isCloudFolder } from "./cloud-folder.js";
import { isTresoritDrive, recentAnswer } from "./cloud-folder-windows.js";

const exec = promisify(execFile);

export type Share = { server: string; share: string; path: string };

/** A drive served by an app on this computer (Tresorit Drive over WebDAV, say): no colleague can reach it. */
function isLoopback(host: string): boolean {
  return /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)(?=$|[:@])/i.test(host);
}

/** One server under several names (fs01, fs01.firm.local, fs01._smb._tcp.local) is the same server. */
function serverName(host: string): string {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/:\d+$/, "");
  return /^[\d.]+$/.test(name) || name.includes(":") ? name : name.split(".")[0];
}

/** What a mounted filesystem's source names: SMB/AFP `//user@host/share`, NFS `host:/export`, WebDAV `https://host/path`. */
export function shareFromSource(source: string): Share | null {
  const decode = (value: string) => { try { return decodeURIComponent(value); } catch { return value; } };
  const smb = /^\/\/(?:[^@/]*@)?([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(source);
  const host = smb?.[1] ?? /^(?:https?:\/\/(?:[^@/]*@)?|)([^/:\s]+)/i.exec(source)?.[1] ?? "";
  if (isLoopback(host)) return null;
  if (smb) return { server: serverName(smb[1]), share: decode(smb[2]).toLowerCase(), path: decode(smb[3] ?? "") };
  const web = /^https?:\/\/(?:[^@/]*@)?([^/]+)(\/.*)?$/i.exec(source);
  if (web) return { server: serverName(web[1]), share: decode(web[2] ?? "/").replace(/\/+$/, "").toLowerCase() || "/", path: "" };
  const nfs = /^([^/:\s]+):(\/.*)$/.exec(source);
  if (nfs) return { server: serverName(nfs[1].replace(/^[^@]*@/, "")), share: nfs[2].replace(/\/+$/, "").toLowerCase() || "/", path: "" };
  return null;
}

/** The data lines of `df -P`: each filesystem's source and mount point. */
export function parseDfLines(output: string): { source: string; mount: string }[] {
  return output.trim().split(/\r?\n/).flatMap((line) => {
    const match = /^(.+?)\s+(?:\d+|-)\s+(?:\d+|-)\s+(?:\d+|-)\s+(?:\d+%|-)\s+(\/.*)$/.exec(line);
    return match ? [{ source: match[1], mount: match[2] }] : [];
  });
}

/** The data line of `df -P <path>`: its filesystem source and mount point. */
export function parseDf(output: string): { source: string; mount: string } | null {
  return parseDfLines(output).at(-1) ?? null;
}

function located(share: Share, inside: string, volume: string): ProjectFolderLocation {
  const path = [share.path, inside].filter(Boolean).join("/").replace(/^\/+|\/+$/g, "");
  return { kind: "network", server: share.server, share: share.share, path, volume };
}

async function unixLocation(path: string): Promise<ProjectFolderLocation> {
  const { stdout } = await exec("/bin/df", ["-P", path], { timeout: 5_000 });
  const mounted = parseDf(stdout);
  const share = mounted && shareFromSource(mounted.source);
  if (!mounted || !share) return { kind: "local" };
  return located(share, relative(mounted.mount, path).split("\\").join("/"), basename(mounted.mount) || share.share);
}

// Fixed code only. The drive letter travels as JSON on stdin, never as PowerShell.
const driveScript = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=[Text.Encoding]::UTF8
[Console]::OutputEncoding=[Text.Encoding]::UTF8
$drive=ConvertFrom-Json ([Console]::In.ReadToEnd())
if ($drive -notmatch '^[A-Za-z]:$') { exit 1 }
$disk=Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='" + $drive + "'")
if ($disk -and $disk.DriveType -eq 4) { $disk.ProviderName }
`;
const drivesScript = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
Get-CimInstance Win32_LogicalDisk -Filter "DriveType=4" | ForEach-Object { $_.DeviceID + '|' + $_.ProviderName }
`;

function powershell(script: string, input = ""): Promise<string> {
  const executable = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise<string>((resolveOutput, reject) => {
    const child = execFile(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 15_000, encoding: "utf8" },
      (error, output) => error ? reject(error) : resolveOutput(output.trim()));
    child.stdin?.on("error", reject);
    child.stdin?.end(input);
  });
}

const drives = new Map<string, { at: number; value: Promise<string> }>();
const mappedDrive = (drive: string) => recentAnswer(drives, drive, () => powershell(driveScript, JSON.stringify(drive)));

/** `\\server\share\rest` as a share, for UNC paths and the provider names of mapped drives. */
export function shareFromUnc(unc: string): Share | null {
  const match = /^\\\\([^\\?.][^\\]*)\\([^\\]+)(?:\\(.*))?$/.exec(unc.replace(/[\\/]+$/, ""));
  return match && !isLoopback(match[1]) ? { server: serverName(match[1]), share: match[2].toLowerCase(), path: (match[3] ?? "").split("\\").join("/") } : null;
}

async function windowsLocation(path: string): Promise<ProjectFolderLocation> {
  const unc = shareFromUnc(path);
  if (unc) return located(unc, "", unc.share);
  const drive = /^([A-Za-z]:)(?:\\(.*))?$/.exec(path);
  if (!drive) return { kind: "local" };
  const share = shareFromUnc(await mappedDrive(drive[1].toUpperCase()));
  return share ? located(share, (drive[2] ?? "").split("\\").join("/"), drive[1].toUpperCase()) : { kind: "local" };
}

/**
 * Where a folder lives, from filesystem metadata only (never its documents):
 * on this computer, in a cloud sync client's folder, or on a network share.
 * A share is named by server and share, which every colleague's computer
 * shares, not by its mount point or drive letter, which each one chooses.
 */
export async function folderLocation(path: string): Promise<ProjectFolderLocation> {
  const absolute = (process.platform === "win32" ? win32 : posix).isAbsolute(path) ? resolve(path) : path;
  const canonical = await realpath(absolute).catch(() => absolute);
  try {
    if (await isCloudFolder(canonical)) {
      const roots = await cloudRoots();
      const place = cloudPlace(canonical, roots) ?? cloudPlace(absolute, roots);
      return place ? { kind: "cloud", ...place } : { kind: "cloud" };
    }
    return await volumeLocation(canonical);
  } catch (error) {
    console.warn("[folder-location] Could not inspect the folder's volume; treating it as local.", error instanceof Error ? error.message : error);
    return { kind: "local" };
  }
}

const volumes = new Map<string, { at: number; location: ProjectFolderLocation }>();

async function volumeLocation(canonical: string, maxAgeMs = 0): Promise<ProjectFolderLocation> {
  const hit = volumes.get(canonical);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.location;
  const location = await (process.platform === "win32" ? windowsLocation(canonical) : unixLocation(canonical));
  volumes.set(canonical, { at: Date.now(), location });
  return location;
}

/**
 * Whether a folder is on a network share, without the cloud check. Sync asks
 * every round, and the lookup starts a process (PowerShell on Windows), so
 * an answer this recent is reused.
 */
export async function isNetworkFolder(path: string, maxAgeMs = 60_000): Promise<boolean> {
  const canonical = await realpath(resolve(path)).catch(() => resolve(path));
  try {
    return (await volumeLocation(canonical, maxAgeMs)).kind === "network";
  } catch {
    return false;
  }
}

/**
 * The network shares this computer has connected now, and where: mount points,
 * or mapped drive letters. `service`: a sync app's own drive (Tresorit Drive).
 */
export async function networkMounts(): Promise<{ share: Share; root: string; volume: string; service?: string }[]> {
  try {
    if (process.platform === "win32") {
      return (await recentAnswer(drives, "*", () => powershell(drivesScript))).split(/\r?\n/).flatMap((line) => {
        const [drive, provider] = line.trim().split("|");
        const share = /^[A-Za-z]:$/.test(drive ?? "") && provider ? shareFromUnc(provider) : null;
        return share ? [{ share, root: `${drive.toUpperCase()}\\`, volume: drive.toUpperCase(), ...(isTresoritDrive(provider) ? { service: "Tresorit" } : {}) }] : [];
      });
    }
    const { stdout } = await exec("/bin/df", ["-P"], { timeout: 5_000 });
    return parseDfLines(stdout).flatMap(({ source, mount }) => {
      const share = shareFromSource(source);
      return share ? [{ share, root: mount, volume: basename(mount) || share.share }] : [];
    });
  } catch (error) {
    console.warn("[folder-location] Could not list connected network drives.", error instanceof Error ? error.message : error);
    return [];
  }
}
