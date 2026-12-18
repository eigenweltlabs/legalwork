import { execFile } from "node:child_process";
import { readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, posix, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import { isWindowsCloudFolder, syncedTresors, windowsCloudRoots } from "./cloud-folder-windows.js";

const exec = promisify(execFile);
const knownConfigRoots = new Map<string, string[]>();
const configWarnings = new Set<string>();

export function isWithinCloudRoot(path: string, roots: string[], platform = process.platform): boolean {
  const paths = platform === "win32" ? win32 : posix;
  if (!paths.isAbsolute(path)) return false;
  const normalize = (value: string) => {
    const normalized = paths.normalize(value).replace(/[\\/]+$/, "");
    return platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  const target = normalize(path);
  return roots.some(root => paths.isAbsolute(root) && (target === normalize(root) || target.startsWith(normalize(root) + paths.sep)));
}

export function isMacCloudFolder(path: string, userHome: string): boolean {
  return isWithinCloudRoot(path, [posix.join(userHome, "Library", "CloudStorage"), posix.join(userHome, "Library", "Mobile Documents", "com~apple~CloudDocs")], "darwin");
}

async function readConfig(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return undefined;
    throw error;
  }
}

function dropboxRoots(source: string): string[] {
  const data: unknown = JSON.parse(source);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid Dropbox folder configuration");
  return Object.values(data).flatMap(account => account && typeof account === "object" && "path" in account && typeof account.path === "string" ? [account.path] : []);
}

/**
 * macOS holds a read of another app's container (sandboxed Nextcloud) until
 * the user answers its privacy prompt, which may be never. One read per file
 * stays in flight; callers wait at most CONFIG_READ_MS and go on with what is
 * known, and the read's answer is learned whenever it comes.
 */
const CONFIG_READ_MS = 2_000;
const readsInFlight = new Map<string, Promise<string[] | undefined>>();
/** Reads that already kept a caller waiting: later callers don't wait for them again. */
const heldReads = new Set<string>();

function learnConfigRoots(path: string, parse: (source: string) => string[]): Promise<string[] | undefined> {
  const pending = readsInFlight.get(path);
  if (pending) return pending;
  const read = readConfig(path).then((source) => {
    // Clients may briefly remove their settings during an atomic replacement.
    if (source === undefined) return undefined;
    const roots = parse(source);
    knownConfigRoots.set(path, roots);
    configWarnings.delete(path);
    return roots;
  }).finally(() => { readsInFlight.delete(path); heldReads.delete(path); });
  readsInFlight.set(path, read);
  return read;
}

async function optionalConfigRoots(path: string, parse: (source: string) => string[]): Promise<string[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (heldReads.has(path)) return knownConfigRoots.get(path) ?? [];
    const slow = new Promise<never>((_, reject) => { timer = setTimeout(() => { heldReads.add(path); reject(new Error("Settings read is held")); }, CONFIG_READ_MS); });
    return await Promise.race([learnConfigRoots(path, parse), slow]) ?? knownConfigRoots.get(path) ?? [];
  } catch {
    // One broken hint must not cancel the OS probe or other clients' roots.
    // Keep positives already learned in this process during transient failures.
    if (!configWarnings.has(path)) {
      console.warn(`[cloud-folder] Could not inspect ${basename(path)}; retaining known roots and continuing other cloud checks.`);
      configWarnings.add(path);
    }
    return knownConfigRoots.get(path) ?? [];
  } finally {
    clearTimeout(timer);
  }
}

// QSettings INI strings can quote commas/spaces and escape Unicode or slashes.
// Parse only folder localPath keys, never server URLs or account credentials.
export function syncClientRoots(source: string): string[] {
  let section = "";
  const roots: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    const header = line.trim().match(/^\[([^\]]+)\]$/);
    if (header) { section = header[1]; continue; }
    if (section !== "Accounts") continue;
    const entry = line.match(/^\s*[^=\\]+\\(?:Folders|FoldersWithPlaceholders|Multifolders)\\[^=\\]+\\localPath\s*=(.*)$/);
    if (!entry) continue;
    const value = entry[1].trim().replace(/^"(.*)"$/, "$1");
    // Qt 5 also wrote UTF-8 bytes as consecutive hex escapes. Decode those
    // before the Qt 6 UTF-16 escapes, retaining non-UTF-8 sequences below.
    const unicode = value.replace(/(?:\\x[89a-fA-F][0-9a-fA-F]){2,}/g, escaped => {
      const bytes = Uint8Array.from(escaped.split("\\x").slice(1), byte => parseInt(byte, 16));
      try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { return escaped; }
    });
    roots.push(unicode.replace(/\\(x[0-9a-fA-F]{1,4}|[0-7]{1,3}|[\\"])/g, (_, escape: string) => {
      if (escape === "\\" || escape === '"') return escape;
      return String.fromCharCode(parseInt(escape.startsWith("x") ? escape.slice(1) : escape, escape.startsWith("x") ? 16 : 8));
    }));
  }
  return roots;
}

/** Read only known client configuration files outside project folders. */
export async function configuredCloudRoots(platform: NodeJS.Platform, userHome: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const paths = platform === "win32" ? win32 : posix;
  const dropbox = platform === "win32"
    ? [env.APPDATA || paths.join(userHome, "AppData", "Roaming"), env.LOCALAPPDATA || paths.join(userHome, "AppData", "Local")].map(path => paths.join(path, "Dropbox", "info.json"))
    : [paths.join(userHome, ".dropbox", "info.json")];
  const config = platform === "darwin"
    ? [paths.join(userHome, "Library", "Preferences"), paths.join(userHome, "Library", "Containers", "com.nextcloud.desktopclient", "Data", "Library", "Preferences")]
    : [platform === "win32" ? env.APPDATA || paths.join(userHome, "AppData", "Roaming") : env.XDG_CONFIG_HOME || paths.join(userHome, ".config")];
  const clients = config.flatMap(root => [paths.join(root, "Nextcloud", "nextcloud.cfg"), paths.join(root, "ownCloud", "owncloud.cfg"), paths.join(root, "ownCloud", "ownCloud.cfg")]);
  const results = await Promise.all([
    ...dropbox.map(path => optionalConfigRoots(path, dropboxRoots)),
    ...clients.map(path => optionalConfigRoots(path, syncClientRoots)),
  ]);
  return [...new Set(results.flat())].filter(path => paths.isAbsolute(path));
}

/**
 * The OS user's home, where sync apps keep their folders. The dev app gives
 * the engine an isolated HOME and passes the user's own home separately.
 */
function osUserHome(): string {
  return process.env.LEGALWORK_PLUGIN_DISCOVERY_HOME?.trim() || homedir();
}

/** How long an OS probe answer is reused. Sync roots are registered when a
 * storage client is installed or set up, which is rare; project registration
 * changes clear the cache at once (`forgetCloudFolderAnswers`). */
export const cloudProbeTtlMs = 5 * 60_000;
const probes = new Map<string, { expires: number; answer: Promise<boolean> }>();

/** Concurrent callers share one probe; answers are reused for `cloudProbeTtlMs`.
 * Failures are never remembered, so callers keep failing closed and retry. */
export function rememberedCloudProbe(key: string, probe: () => Promise<boolean>, fresh = false): Promise<boolean> {
  const known = probes.get(key);
  if (!fresh && known && known.expires > Date.now()) return known.answer;
  const entry = { expires: Infinity, answer: probe() };
  probes.set(key, entry);
  entry.answer.then(() => { entry.expires = Date.now() + cloudProbeTtlMs; }, () => { if (probes.get(key) === entry) probes.delete(key); });
  return entry.answer;
}

/** A project was registered, moved or removed: ask the OS again. */
export function forgetCloudFolderAnswers(): void {
  probes.clear();
}

async function osCloudProbe(canonical: string): Promise<boolean> {
  if (process.platform === "win32") return await isWindowsCloudFolder(canonical, osUserHome());
  if (process.platform === "darwin") {
    // Legacy Google Drive streams use a dedicated filesystem, at any mount
    // location. stat reads directory metadata, not a file in the project.
    const { stdout } = await exec("/usr/bin/stat", ["-f", "%T", canonical], { timeout: 5_000 });
    return stdout.trim() === "dfsfuse_DFS";
  }
  return false;
}

/** Metadata only; never enumerate or open the folder's documents. `fresh`
 * skips the remembered OS answer (use it where a "no" would enable sharing). */
export async function isCloudFolder(path: string, options: { fresh?: boolean } = {}): Promise<boolean> {
  const userHome = osUserHome();
  const absolute = resolve(path);
  const canonical = await realpath(absolute).catch(() => undefined);
  const target = canonical ?? absolute;
  if (process.platform === "darwin" && (isMacCloudFolder(absolute, userHome) || isMacCloudFolder(target, userHome))) return true;
  const roots = await configuredCloudRoots(process.platform, userHome, process.env);
  if (isWithinCloudRoot(absolute, roots) || isWithinCloudRoot(target, roots)) return true;
  // A configured sync root can itself be a link into a different volume.
  const resolved = await Promise.all(roots.map(root => realpath(root).catch(() => root)));
  if (isWithinCloudRoot(target, resolved)) return true;
  if (process.platform === "darwin" && (await macSyncedTresors(userHome)).some((tresor) => isWithinCloudRoot(target, [tresor.root], "darwin"))) return true;
  // Only remember answers for folders that exist: a missing folder may be a
  // drive or client that is not connected yet.
  if (!canonical || (process.platform !== "win32" && process.platform !== "darwin")) return await osCloudProbe(target);
  return await rememberedCloudProbe(process.platform === "win32" ? canonical.toLowerCase() : canonical, () => osCloudProbe(canonical), options.fresh);
}

/**
 * A sync app's folder on this computer: the service, and where its files
 * start. `partial`: it holds only the folders chosen for this computer.
 * `path`: the folder in the service it is, when it is one synced on its own
 * (a tresor synced to a folder of its choice).
 */
export type CloudRoot = { service: string; root: string; partial?: true; path?: string };

/**
 * The service a sync folder belongs to, from its folder or registration
 * name. The rest of that name (often the account) never leaves this computer.
 */
export function cloudService(name: string): string {
  const services: [RegExp, string][] = [
    [/^OneDrive-SharedLibraries/i, "SharePoint"], [/^OneDrive/i, "OneDrive"], [/^GoogleDrive/i, "Google Drive"],
    [/^Dropbox/i, "Dropbox"], [/^Box\b/i, "Box"], [/^(iCloud|com~apple~CloudDocs)/i, "iCloud Drive"],
    [/^Nextcloud/i, "Nextcloud"], [/^ownCloud/i, "ownCloud"], [/^Tresorit/i, "Tresorit"],
  ];
  return services.find(([pattern]) => pattern.test(name))?.[1] ?? (name.split(/[-!|]/)[0].trim() || "Cloud");
}

/** On a Mac, the tresors synced to this computer, from Tresorit Drive's links to them. */
async function macSyncedTresors(userHome: string): Promise<CloudRoot[]> {
  const storage = posix.join(userHome, "Library", "CloudStorage");
  const drives = (await readdir(storage, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && cloudService(entry.name) === "Tresorit").map((entry) => posix.join(storage, entry.name));
  return (await syncedTresors(drives)).map(({ name, ...root }) => ({ service: cloudService(name), ...root }));
}

/** The OS mirror of the firm's global LegalStorage is already available via
 * its native DMS connection. Match only our mount paths, never a generic
 * "LegalStorage" folder inside Dropbox, iCloud or a network share. */
export function isLegalStorageMount(path: string, platform = process.platform): boolean {
  if (platform === "darwin") {
    return /\/Library\/CloudStorage\/LegalWork(?: ?Dev)?-LegalStorage(?: \([^/]+\))?(?: \d+)?(?:\/|$)/i.test(posix.normalize(path));
  }
  return platform === "win32" && /\\legalstorage-explorer\\[a-f0-9]{64}\\LegalStorage(?:\\|$)/i.test(win32.normalize(path));
}

/** Every sync app's folder on this computer. Names of the folders only, never their documents. */
export async function cloudRoots(): Promise<CloudRoot[]> {
  const userHome = osUserHome();
  const roots: CloudRoot[] = [];
  if (process.platform === "darwin") {
    // A synced tresor's own folder before Tresorit Drive's online one: its files are here already.
    roots.push(...await macSyncedTresors(userHome));
    const storage = posix.join(userHome, "Library", "CloudStorage");
    for (const entry of await readdir(storage, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) roots.push({ service: cloudService(entry.name), root: posix.join(storage, entry.name) });
    }
    roots.push({ service: "iCloud Drive", root: posix.join(userHome, "Library", "Mobile Documents", "com~apple~CloudDocs") });
  }
  if (process.platform === "win32") roots.push(...(await windowsCloudRoots(userHome).catch(() => [])).map(({ name, ...root }) => ({ service: cloudService(name), ...root })));
  for (const root of await configuredCloudRoots(process.platform, userHome, process.env)) roots.push({ service: cloudService(basename(root)), root });
  return roots.filter(item => !isLegalStorageMount(item.root));
}

/** Where a folder is inside a sync app's folder: its service and the path from that folder's start. */
export function cloudPlace(path: string, roots: CloudRoot[], platform: NodeJS.Platform = process.platform): { service: string; path: string } | undefined {
  const paths = platform === "win32" ? win32 : posix;
  const root = roots.filter((item) => isWithinCloudRoot(path, [item.root], platform)).sort((a, b) => b.root.length - a.root.length)[0];
  if (!root) return undefined;
  return { service: root.service, path: [root.path, ...paths.relative(root.root, path).split(/[\\/]+/)].filter(Boolean).join("/") };
}
