import { readEigenweltConnection } from "./eigenwelt-connection-store.js";
import { patchRemoteFolder, readRemoteFolder, type FolderRole, type RemoteFolder } from "./eigenwelt-drive.js";
import { requireIntakeClient, type IntakeClient } from "./eigenwelt-intake.js";
import { patchRemoteProject, readRemoteProject, type RemoteProject } from "./eigenwelt-projects.js";
import { ensureFreshPlatformToken } from "./eigenwelt-refresh.js";
import { ApiError } from "./errors.js";
import { readFolderId, writeFolderId } from "./file-storage/disk-drive.js";
import { projectSyncStore } from "./project-sync-store.js";
import { scheduleProjectSync } from "./project-sync.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

/** Who has access to a folder above, and so to this one too. */
export type InheritedSharing = Pick<RemoteFolder, "id" | "name" | "ownerUserId" | "access" | "orgRole" | "members">;
/**
 * A folder of Legal storage's sharing, as the Share dialog shows it: its
 * own, and what the folders above it pass down. `not_synced` before the
 * folder is at the firm (not signed in, or a service without folders yet).
 * A project there is a folder like any other, shared the same way.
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

/** A project's link to the firm, once the firm has it. */
async function syncedProject(config: ServerConfig, project: WorkspaceInfo) {
  const link = (await projectSyncStore(config)).linkByWorkspace(project.id);
  return link?.confirmed ? link : null;
}

/** A project at the firm, as a folder: an older service names no roles, so its people edit. */
function asFolder(project: RemoteProject): RemoteFolder {
  return {
    id: project.id, name: project.name, ownerUserId: project.ownerUserId, access: project.access, updatedAt: project.updatedAt,
    permission: project.permission ?? (project.role === "owner" ? "manager" : "editor"), orgRole: project.orgRole ?? "editor",
    members: project.members ?? project.memberIds.map((userId) => ({ userId, role: "editor" as const })), parentId: project.parentId ?? null,
  };
}

/** The folders above that this user sees, nearest first, with who has access to them. */
async function above(client: IntakeClient, parentId: string | null): Promise<InheritedSharing[]> {
  const inherited: InheritedSharing[] = [];
  for (let parent = parentId, depth = 0; parent && depth < 64; depth++) {
    const folder = await readRemoteFolder(client, parent).catch(() => null);
    if (!folder) break;
    inherited.push({ id: folder.id, name: folder.name, ownerUserId: folder.ownerUserId, access: folder.access, orgRole: folder.orgRole, members: folder.members });
    parent = folder.parentId;
  }
  return inherited;
}

export async function folderSharing(config: ServerConfig, folder: string, project?: WorkspaceInfo): Promise<FolderSharing> {
  const ready = async (client: IntakeClient, remote: RemoteFolder): Promise<FolderSharing> => ({ state: "ready", folder: remote, inherited: await above(client, remote.parentId) });
  if (project) {
    const link = await syncedProject(config, project);
    if (!link) return { state: "not_synced" };
    const client = await firm(config);
    return ready(client, asFolder(await readRemoteProject(client, link.projectId)));
  }
  const id = await syncedId(config, folder);
  if (!id) return { state: "not_synced" };
  const client = await firm(config);
  return ready(client, await readRemoteFolder(client, id));
}

/** A manager shares the folder, or the project: everything in it follows at the firm, and on every computer with the next round. */
export async function shareFolder(config: ServerConfig, folder: string, input: FolderSharingInput, project?: WorkspaceInfo): Promise<FolderSharing> {
  const notYet = () => new ApiError(409, "folder_not_synced", "This folder is not at your firm yet. Sign in to your firm and wait for Legal storage to sync.");
  if (project) {
    const link = await syncedProject(config, project);
    if (!link) throw notYet();
    await patchRemoteProject(await firm(config), link.projectId, input);
    // Its sync knows right away; the next round brings the firm's word on the rest.
    (await projectSyncStore(config)).updateLink(project.id, { settings: { ...link.settings, access: input.access, memberIds: input.members.map((member) => member.userId) } });
  } else {
    const id = await syncedId(config, folder);
    if (!id) throw notYet();
    const changed = await patchRemoteFolder(await firm(config), id, input);
    // Shown as shared right away; the next round tells the rest of the folder too.
    if (changed) await writeFolderId(folder, id, { shared: changed.access === "org" || changed.members.length > 0 });
  }
  scheduleProjectSync(config, 0);
  return folderSharing(config, folder, project);
}
