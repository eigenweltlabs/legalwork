import { z } from "zod";
import { intakeRequest, type IntakeClient } from "./eigenwelt-intake.js";
import { parsed } from "./eigenwelt-projects.js";

/**
 * The folders of Legal storage at the firm's data service: each with the
 * folder it is in, who has access with which role, and this user's own role.
 * Their files move like a project's documents (eigenwelt-project-storage.ts,
 * with the id `folder:<id>`).
 */
const roleSchema = z.enum(["viewer", "editor", "manager"]);
export const remoteFolderSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  ownerUserId: z.string(),
  permission: roleSchema,
  access: z.enum(["org", "members"]),
  orgRole: roleSchema,
  members: z.array(z.object({ userId: z.string(), role: roleSchema })),
  parentId: z.string().uuid().nullable(),
  updatedAt: z.string(),
});
export type RemoteFolder = z.infer<typeof remoteFolderSchema>;
export type FolderRole = z.infer<typeof roleSchema>;
export type RemoteFolderSharing = { access?: "org" | "members"; orgRole?: FolderRole; members?: { userId: string; role: FolderRole }[] };

const path = (id: string) => `/api/drive/folders/${encodeURIComponent(id)}`;

/** A folder above what is shared with this user, that they do not see themselves: its name and place only (limited access). */
const limitedFolderSchema = z.object({ id: z.string().uuid(), name: z.string(), parentId: z.string().uuid().nullable() });
export type LimitedFolder = z.infer<typeof limitedFolderSchema>;

/**
 * The folders this user sees, changed since a time, and those no longer in
 * view. The first page also names, each time, all folders above them that
 * the user sees by name only; a service from before sends none.
 */
export async function listRemoteFolders(client: IntakeClient, params: { updatedSince?: string | null; cursor?: string | null }): Promise<{ folders: RemoteFolder[]; nextCursor: string | null; hidden: string[]; limited?: LimitedFolder[] }> {
  const query = new URLSearchParams();
  if (params.updatedSince) query.set("updatedSince", params.updatedSince);
  if (params.cursor) query.set("cursor", params.cursor);
  const page = parsed(z.object({ folders: z.array(remoteFolderSchema), nextCursor: z.string().nullable(), hidden: z.array(z.string()).optional(), limited: z.array(limitedFolderSchema).optional() }),
    await intakeRequest(client, "GET", `/api/drive/folders${query.size ? `?${query}` : ""}`));
  return { folders: page.folders, nextCursor: page.nextCursor, hidden: page.hidden ?? [], ...(page.limited ? { limited: page.limited } : {}) };
}

export async function readRemoteFolder(client: IntakeClient, id: string): Promise<RemoteFolder> {
  return parsed(z.object({ folder: remoteFolderSchema }), await intakeRequest(client, "GET", path(id))).folder;
}

export async function createRemoteFolder(client: IntakeClient, input: { id: string; name: string; parentId: string | null }): Promise<RemoteFolder> {
  return parsed(z.object({ folder: remoteFolderSchema }), await intakeRequest(client, "POST", "/api/drive/folders", input)).folder;
}

export async function patchRemoteFolder(client: IntakeClient, id: string, patch: RemoteFolderSharing & { name?: string; parentId?: string | null; changedAt?: string }): Promise<RemoteFolder | null> {
  return parsed(z.object({ folder: remoteFolderSchema.nullable() }), await intakeRequest(client, "PATCH", path(id), patch)).folder;
}

export async function deleteRemoteFolder(client: IntakeClient, id: string): Promise<void> {
  await intakeRequest(client, "DELETE", path(id));
}
