import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { ProjectSharedFolder } from "@legalwork/types/workspace";
import { SHARED_FOLDER_CONNECTION } from "../project-schema.js";
import type { FolderLocation } from "@legalwork/types/file-storage";
import type { FolderLocator } from "../back-office/schema.js";
import { folderIdentity, type FolderDirectory } from "../back-office/folder-directory.js";
import { certainPlace, driveReference, locateSharedFolder, markSharedFolder, sharedFolderOf, toRemoteFolder, type Places } from "../shared-folders.js";
import { storagePath } from "./common.js";

/** Use the same portable address as a project. A drive letter, mount point or sync account's home stays here. */
export async function captureDrive(dir: FolderDirectory, path: string, location?: FolderLocation): Promise<FolderLocator> {
  const reference = await driveReference(path, randomUUID(), false);
  if (!reference) return dir.bind(path, location, undefined, (await folderIdentity(path)).stamp);
  const remote = toRemoteFolder(reference);
  const locator: FolderLocator = {
    kind: "storage", storageId: remote.connectionId, fingerprint: remote.connectionFingerprint,
    namespace: remote.folder.namespace, path: remote.folder.path, id: reference.id,
  };
  dir.bind(path, location, locator);
  return locator;
}

export function driveOfLocator(locator: FolderLocator): ProjectSharedFolder | undefined {
  if (locator.kind !== "storage" || locator.storageId !== SHARED_FOLDER_CONNECTION || !locator.id) return;
  const reference = sharedFolderOf({
    id: locator.id, connectionId: locator.storageId, connectionName: "Drive", connectionFingerprint: locator.fingerprint,
    folder: { namespace: locator.namespace, path: locator.path, name: basename(locator.path) || "Drive" },
  });
  if (!reference || toRemoteFolder(reference).connectionFingerprint !== locator.fingerprint) return;
  storagePath(reference.path);
  return reference;
}

/** Never open a same-named folder in someone else's personal sync area without proof it is the one linked. */
export async function resolveDrive(dir: FolderDirectory, locator: FolderLocator, page?: { paths: ReadonlySet<string>; places: () => Promise<Places> }) {
  const reference = driveOfLocator(locator);
  if (!reference) return;
  const binding = dir.driveBinding(locator);
  const local = dir.path(binding);
  if (local) return { path: local, location: dir.location(binding) };
  const { at } = await locateSharedFolder(reference, await page?.places(), page?.paths);
  if (at) return { path: at };
}

/** Only an opaque ID goes in a sync folder's marker, and only on an explicit shared attachment or publication. */
export async function markRecordDrive(dir: FolderDirectory, locator: FolderLocator) {
  const reference = driveOfLocator(locator);
  if (!reference || certainPlace(reference)) return;
  const path = dir.path(dir.driveBinding(locator));
  if (path) await markSharedFolder(path, reference.id).catch(() => undefined);
}
