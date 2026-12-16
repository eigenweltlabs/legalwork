import { execFile } from "node:child_process";
import { lstat, readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { cloudProbeTtlMs, isCloudFolder } from "./cloud-folder.js";
import { windowsNative } from "./windows-native/index.js";

type PinResult = "requested" | "unsupported";
const attempts = new Map<string, { identity: string; expires: number; work: Promise<void> }>();
const warnings = new Set<string>();
/** Folders known to lie outside every cloud sync root, until the time noted. */
const localFolders = new Map<string, number>();

function knownLocal(directory: string): boolean {
  return (localFolders.get(directory) ?? 0) > Date.now();
}

/** A folder outside every sync root is not inside one, and neither is its parent. */
function rememberLocal(root: string): void {
  const expires = Date.now() + cloudProbeTtlMs;
  localFolders.set(root, expires);
  localFolders.set(dirname(root), expires);
}
const pinAttribute = "com.apple.fileprovider.pinned#PX";

function run(command: string, args: string[], input?: string): Promise<string> {
  return new Promise((done, reject) => {
    const child = execFile(command, args, { windowsHide: true, timeout: 30_000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => error ? reject(error) : done(stdout));
    child.stdin?.on("error", reject);
    child.stdin?.end(input);
  });
}

/** Do not follow custom helper links into documents or another project. */
async function entries(directory: string): Promise<string[]> {
  const info = await lstat(directory);
  if (info.isSymbolicLink()) return [];
  if (info.isFile()) return [directory];
  if (!info.isDirectory()) return [];
  const children = await readdir(directory);
  return [directory, ...(await Promise.all(children.map(name => entries(join(directory, name))))).flat()];
}

async function directories(root: string): Promise<string[]> {
  const result: string[] = [];
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop();
    if (!directory) continue;
    result.push(directory);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(join(directory, entry.name));
    }
  }
  return result;
}

async function pinMac(directory: string): Promise<PinResult> {
  // macOS has no public third-party setter for Finder's persistent pin. Use
  // Finder's File Provider attribute only after its own diagnostic identifies
  // the item, and require provider acknowledgement instead of trusting xattr.
  const before = await run("/usr/bin/fileproviderctl", ["evaluate", directory]).catch(async error => {
    if (!await isCloudFolder(directory)) return "";
    throw error;
  });
  if (!/\bisKeepDownloaded\s*=\s*[01];/.test(before)) return "unsupported";
  // Pin folders, as Finder does. Files inherit their containing folder's policy. Writing
  // an attribute onto every cloud-only helper can itself hydrate its contents
  // and make a large batch time out after the folder was already pinned.
  await run("/usr/bin/xattr", ["-s", "-w", pinAttribute, "1", directory]);
  const folders = await directories(directory);
  for (let offset = 1; offset < folders.length; offset += 50) {
    await run("/usr/bin/xattr", ["-s", "-w", pinAttribute, "1", ...folders.slice(offset, offset + 50)]);
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    const after = await run("/usr/bin/fileproviderctl", ["evaluate", directory]);
    if (/\bisKeepDownloaded\s*=\s*1;/.test(after)) return "requested";
    await new Promise(done => setTimeout(done, 250));
  }
  throw new Error("File Provider did not acknowledge Keep Downloaded");
}

/** Cloud Files pins through the Windows API: no helper process, no compiler. */
export async function requestWindowsFolderPin(directory: string): Promise<PinResult> {
  const paths = await entries(directory);
  const native = windowsNative();
  if (!native) throw new Error("Windows API access is unavailable");
  if (!(await stat(directory)).isDirectory()) throw new Error("Project state folder is unavailable");
  // Any answer other than "under a sync root" means there is nothing to pin.
  let cloud = false;
  try { cloud = native.isUnderCloudSyncRoot(directory); } catch { /* not a cloud folder */ }
  if (!cloud) return "unsupported";
  for (const [index, path] of paths.entries()) {
    // Each entry was enumerated without following links. Pinning directories
    // also establishes inheritance for subsequently added files.
    native.pinCloudEntry(path);
    if (index % 64 === 63) await new Promise(done => setImmediate(done));
  }
  return "requested";
}

/** Requests persistent offline availability, not sync exclusion. Downloading
 * remains asynchronous and provider-owned; a successful request is not proof
 * that every descendant is already resident. Failures do not fail startup. */
export async function keepProjectStateDownloaded(root: string, options: { managedHome?: boolean } = {}): Promise<void> {
  if (process.platform !== "darwin" && process.platform !== "win32") return;
  const home = resolve(root);
  // LegalWork creates managed project homes itself, so a home is never a sync
  // root of its own: when its parent is outside every root, so is the home.
  const parent = localFolders.get(dirname(home));
  if (options.managedHome && parent && parent > Date.now()) localFolders.set(home, parent);
  // The state folders are LegalWork's own and never sync roots either.
  if (knownLocal(home)) return;
  await Promise.all([".opencode", ".legalwork"].map(async name => {
    const directory = join(home, name);
    try {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) return;
      const identity = `${info.dev}:${info.ino}`;
      const previous = attempts.get(directory);
      if (previous?.identity === identity && previous.expires > Date.now()) return await previous.work;
      const work = (async () => {
        const result = process.platform === "darwin" ? await pinMac(directory) : await requestWindowsFolderPin(directory);
        if (result === "unsupported") {
          if (process.platform === "darwin" && await isCloudFolder(directory)) throw new Error("Storage client does not expose a supported offline pin");
          rememberLocal(home);
        } else {
          console.info(`[project-availability] Keep Downloaded requested for ${directory}`);
          const attempt = attempts.get(directory);
          if (attempt?.identity === identity) attempt.expires = Infinity;
        }
        warnings.delete(directory);
      })();
      // Retry unsuccessful requests later. Acknowledged pins persist; do not
      // rewrite every helper attribute on each project metadata refresh.
      attempts.set(directory, { identity, expires: Date.now() + 60_000, work });
      await work;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      if (!warnings.has(directory)) {
        warnings.add(directory);
        console.warn(`[project-availability] Could not confirm Keep Downloaded for ${directory}; use the storage client's offline option. Project access will continue.`);
      }
    }
  }));
}
