import { chmod, cp, lstat, mkdir, readdir, utimes } from "node:fs/promises";
import { join } from "node:path";
import { excludeProjectSupport } from "./project-storage-exclusions.js";

/** A missing entry (ENOENT) is none; any other failure stands. */
export function gone(error: unknown): undefined {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
  throw error;
}

/** Keep native file/symlink copying and metadata preservation, reporting files
 * only after their copy completes. No source links are followed. An entry gone
 * between listing and copying (an atomic write's temporary file) is skipped:
 * the move compares source and copy afterwards (project-storage.ts). */
export async function copyProjectSupport(source: string, destination: string, copied: () => void): Promise<void> {
  const info = await lstat(source).catch(gone);
  if (!info || await excludeProjectSupport(source, info)) return;
  if (!info.isDirectory()) {
    if (!await cp(source, destination, { recursive: true, dereference: false, verbatimSymlinks: true, preserveTimestamps: true, errorOnExist: true, force: false }).then(() => true, gone)) return;
    copied();
    return;
  }
  await mkdir(destination, { mode: 0o700 });
  for (const name of await readdir(source).catch(gone) ?? []) await copyProjectSupport(join(source, name), join(destination, name), copied);
  await chmod(destination, info.mode);
  await utimes(destination, info.atime, info.mtime);
}
