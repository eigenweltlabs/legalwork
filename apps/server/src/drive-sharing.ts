import { readEigenweltConnection } from "./eigenwelt-connection-store.js";
import { patchRemoteFolder, readRemoteFolder, type FolderRole, type RemoteFolder } from "./eigenwelt-drive.js";
import { requireIntakeClient } from "./eigenwelt-intake.js";
import { ensureFreshPlatformToken } from "./eigenwelt-refresh.js";
import { ApiError } from "./errors.js";
import { readFolderId, writeFolderId } from "./file-storage/disk-drive.js";
import { projectSyncStore } from "./project-sync-store.js";
import { scheduleProjectSync } from "./project-sync.js";
import type { ServerConfig } from "./types.js";

/** Who has access to a folder above, and so to this one too. */
export type InheritedSharing = Pick<RemoteFolder, "id" | "name" | "ownerUserId" | "access" | "orgRole" | "members">;
/**
 * A folder of Legal storage's sharing, as the Share dialog shows it: its
 * own, and what the folders above it pass down. `not_synced` before the
 * folder is at the firm (not signed in, or a service without folders yet).
 */
export type FolderSharing = { state: "ready"; folder: RemoteFolder; inherited: InheritedSharing[] } | { state: "not_synced" };
export type FolderSharingInput = { access: "org" | "members"; orgRole: FolderRole; members: { userId: string; role: FolderRole }[] };

async function firm(config: ServerConfig) {
  await ensureFreshPlatformToken(config).catch(() => null);
  return requireIntakeClient(await readEigenweltConnection(config));
}

async function syncedId(config: ServerConfig, folder: string): Promise<string | null> {
  const id = await readFolderId(folder);
  return id && (await projectSyncStore(config)).driveFolder(id) ? id : null;
}

export async function folderSharing(config: ServerConfig, folder: string): Promise<FolderSharing> {
  const id = await syncedId(config, folder);
  if (!id) return { state: "not_synced" };
  const client = await firm(config);
  const remote = await readRemoteFolder(client, id);
  const inherited: InheritedSharing[] = [];
  // The folders above that this user sees, nearest first.
  for (let parent = remote.parentId, depth = 0; parent && depth < 64; depth++) {
    const above = await readRemoteFolder(client, parent).catch(() => null);
    if (!above) break;
    inherited.push({ id: above.id, name: above.name, ownerUserId: above.ownerUserId, access: above.access, orgRole: above.orgRole, members: above.members });
    parent = above.parentId;
  }
  return { state: "ready", folder: remote, inherited };
}

/** A manager shares the folder: everything in it follows at the firm, and on every computer with the next round. */
export async function shareFolder(config: ServerConfig, folder: string, input: FolderSharingInput): Promise<FolderSharing> {
  const id = await syncedId(config, folder);
  if (!id) throw new ApiError(409, "folder_not_synced", "This folder is not at your firm yet. Sign in to your firm and wait for Legal storage to sync.");
  const folderAfter = await patchRemoteFolder(await firm(config), id, input);
  // Shown as shared right away; the next round tells the rest of the folder too.
  if (folderAfter) await writeFolderId(folder, id, { shared: folderAfter.access === "org" || folderAfter.members.length > 0 });
  scheduleProjectSync(config, 0);
  return folderSharing(config, folder);
}
