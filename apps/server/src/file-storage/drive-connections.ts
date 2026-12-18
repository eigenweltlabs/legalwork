import { realpath, stat } from "node:fs/promises";
import type { DrivePlace, StorageInput } from "@legalwork/types/file-storage";
import { ApiError } from "../errors.js";
import { assertExternalFolder, isLegalStorageDrive, isLegalStorageMount, nativeFolderError } from "../legal-storage/native/mount.js";
import { folderLocation } from "../folder-location.js";
import { findSharedFolder, networkAddress, sharedPlaces, type Places } from "../shared-folders.js";
import type { ServerConfig } from "../types.js";
import { diskDriveAdapter } from "./disk-drive.js";
import { adapterBindings } from "./service.js";

/**
 * Drive connections: a network drive or a sync app's folder (Tresorit,
 * OneDrive…), or a folder in it, added in File storage like any other
 * connection, by a member or by an admin for the team. Stored as where the
 * folder is for everyone (its share, or its sync app and path there), so each
 * computer finds it wherever its drive letter or sync folder is.
 */
const NETWORK_DRIVE = "Network drive";
const segments = (path: string) => path.split(/[\\/]+/).filter(Boolean);
const isFolder = (path: string) => stat(path).then((info) => info.isDirectory(), () => false);

/** Where a folder chosen on this computer is, as every computer names it; a folder on this computer only keeps its path. */
export async function drivePlace(place: DrivePlace): Promise<DrivePlace> {
  if (isLegalStorageDrive(place)) throw nativeFolderError();
  if (place.kind !== "local") return { ...place, path: segments(place.path).join("/") };
  const path = await realpath(place.path).catch(() => {
    throw new ApiError(400, "storage_drive_missing", "This folder is not available on this computer. Choose another folder.");
  });
  if (!(await isFolder(path))) throw new ApiError(400, "storage_drive_missing", "Choose a folder, not a file.");
  assertExternalFolder(path);
  const location = await folderLocation(path);
  if (location.kind === "network") return { kind: "network", server: location.server, share: location.share, path: segments(location.path).join("/") };
  if (location.kind === "cloud" && location.service && location.path !== undefined) return { kind: "cloud", service: location.service, path: segments(location.path).join("/") };
  return { kind: "local", path };
}

/** The drive's service, as the Files page names drives: "Network drive", the sync app, or this computer. */
export function driveService(place: DrivePlace): string {
  return place.kind === "network" ? NETWORK_DRIVE : place.kind === "cloud" ? place.service : "This computer";
}

/** Where people find the folder: its share address, its sync app and path, or its path here. */
export function driveAddress(place: DrivePlace): string {
  if (place.kind === "network") return networkAddress(place);
  if (place.kind === "cloud") return place.path ? `${place.service} › ${place.path}` : place.service;
  return place.path;
}

/**
 * A sync app as a whole is its folder with all of its folders (Tresorit Drive),
 * before a sync folder with only those chosen for this computer (Tresorit's).
 * A folder in it is the same in both, so the synced one stays first there.
 */
export function wholeService(place: DrivePlace, places: Places): Places {
  if (place.kind !== "cloud" || place.path) return places;
  return { ...places, clouds: [...places.clouds].sort((a, b) => Number(Boolean(a.partial)) - Number(Boolean(b.partial))) };
}

const found = new Map<string, { at: number; value: Promise<string | undefined> }>();

/** The folder on this computer, when its drive is connected or its sync app has it here now. */
export function driveFolderHere(place: DrivePlace): Promise<string | undefined> {
  if (isLegalStorageDrive(place)) return Promise.resolve(undefined);
  const key = JSON.stringify(place);
  const cached = found.get(key);
  if (cached && Date.now() - cached.at < 30_000) return cached.value;
  const candidate = place.kind === "local"
    ? isFolder(place.path).then((folder) => folder ? place.path : undefined)
    : sharedPlaces().then((places) => findSharedFolder(place.kind === "network"
      ? { kind: "network", id: "", main: false, name: "", server: place.server, share: place.share, path: place.path }
      : { kind: "cloud", id: "", main: false, name: "", service: place.service, path: place.path }, wholeService(place, places)));
  // A previously saved connection or an alias may now resolve into our own mount.
  const value = candidate.then(async path => {
    if (!path) return undefined;
    const target = await realpath(path).catch(() => path);
    if (isLegalStorageMount(target)) return undefined;
    return place.kind === "local" ? path : target;
  });
  found.set(key, { at: Date.now(), value });
  return value;
}

/** A drive connection reads and writes its folder here; other connections are left as they are. */
export function bindDriveConnection<T extends StorageInput>(config: ServerConfig, item: T): T {
  if (item.config.kind !== "drive") return item;
  const place = item.config.place;
  adapterBindings.set(item, async () => {
    const folder = await driveFolderHere(place);
    if (!folder) throw new ApiError(404, "storage_not_found", `${driveAddress(place)} is not available on this computer. Connect the drive or open its sync app, then try again.`);
    return diskDriveAdapter(config, folder, driveService(place));
  });
  return item;
}
