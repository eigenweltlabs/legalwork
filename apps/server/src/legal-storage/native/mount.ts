import { posix, resolve, win32 } from "node:path";
import type { DrivePlace } from "@legalwork/types/file-storage";
import { ApiError } from "../../errors.js";
import { canonicalFilePath } from "../../file-write-lock.js";

/** The OS mirror of the firm's global LegalStorage is already available via
 * its native DMS connection. Match only our mount paths, never a generic
 * "LegalStorage" folder inside Dropbox, iCloud or a network share. */
export function isLegalStorageMount(path: string, platform = process.platform): boolean {
  if (platform === "darwin") {
    return /\/Library\/CloudStorage\/(?:(?:LegalWork(?: ?Dev)?|LegalStorage)-)?LegalStorage(?: \([^/]+\))?(?: \d+)?(?:\/|$)/i.test(posix.normalize(path));
  }
  return platform === "win32" && /\\legalstorage-explorer\\[a-f0-9]{64}\\LegalStorage(?:\\|$)/i.test(win32.normalize(path));
}

/** A saved sync-client reference predating the discovery filter can have
 * only the OS provider key, with no machine-specific path. Never match a
 * user-supplied connection name, network share or relative folder name. */
export function isLegalStorageDrive(place: DrivePlace): boolean {
  if (place.kind === "local") return isLegalStorageMount(place.path);
  return place.kind === "cloud" && /^(?:LegalWork(?: ?Dev)?(?:-LegalStorage)?|LegalStorage)$/i.test(place.service.trim());
}

export function nativeFolderError() {
  return new ApiError(409, "legal_storage_native_folder", "This folder is already in LegalStorage. Choose it there.");
}

/** Use when the caller has already resolved links. */
export function assertExternalFolder(canonical: string) {
  if (isLegalStorageMount(canonical)) throw nativeFolderError();
}

/** Check before creating anything. A not-yet-created child can also have
 * an existing parent that is an alias of the Finder or Explorer location. */
export async function checkFolderConnection(path: string) {
  if (process.platform !== "darwin" && process.platform !== "win32") return;
  const absolute = resolve(path.trim());
  assertExternalFolder(absolute);
  assertExternalFolder(await canonicalFilePath(absolute));
}
