// Legal storage on the wire: exactly the shapes of packages/types/src/legal-storage.ts,
// which the local server and the app read. See docs/projects-and-legal-storage.md.

import { z } from "zod";

import type { dmsFiles, dmsFolders, dmsRevisions } from "../db/schema.ts";

export type DmsRole = "viewer" | "editor" | "manager";
export type DmsRecord = { kind: "client" | "matter"; id: string };
export type DmsMember = { userId: string; role: DmsRole };
export type DmsLimitedFolder = { id: string; parentId: string | null; name: string; permission: "limited" };
export type DmsFolder = {
  id: string;
  parentId: string | null;
  name: string;
  ownerUserId: string;
  permission: DmsRole;
  access: "org" | "members";
  orgRole: DmsRole;
  members: DmsMember[];
  record: DmsRecord | null;
  shared: boolean;
  createdAt: string;
  updatedAt: string;
};
export type DmsCrumb = { id: string; name: string; limited: boolean };
export type DmsFile = {
  id: string;
  folderId: string;
  name: string;
  revision: number;
  sha256: string;
  size: number;
  contentType: string;
  updatedAt: string;
  updatedByUserId: string;
};
export type DmsRevision = {
  number: number;
  sha256: string;
  size: number;
  contentType: string;
  createdAt: string;
  createdByUserId: string;
  restoredFrom: number | null;
};
export type DmsInherited = Pick<DmsFolder, "id" | "name" | "ownerUserId" | "access" | "orgRole" | "members">;
export type DmsTrashItem = { kind: "folder" | "file"; id: string; name: string; path: string[]; deletedAt: string; deletedByUserId: string };
export type DmsAuditEntry = {
  id: string;
  at: string;
  userId: string;
  action: string;
  folderId: string | null;
  fileId: string | null;
  revision: number | null;
  details: Record<string, unknown>;
};
export type DmsListing = { folder?: DmsFolder | DmsLimitedFolder; path: DmsCrumb[]; folders: (DmsFolder | DmsLimitedFolder)[]; files: DmsFile[] };
/** The live folders that name a client or matter and that the caller may open, each with its path from the top. */
export type DmsRecordFolders = { record: DmsRecord; folders: { folder: DmsFolder; path: DmsCrumb[] }[] };

export type FolderRow = typeof dmsFolders.$inferSelect;
export type FileRow = typeof dmsFiles.$inferSelect;
export type RevisionRow = typeof dmsRevisions.$inferSelect;

export const DmsRoleSchema = z.enum(["viewer", "editor", "manager"]);

/**
 * A folder's or file's name: NFC, trimmed, one path segment (mirrors join
 * names with `/`), no control characters, never `.` or `..`.
 */
export const DmsNameSchema = z.string().transform((name) => name.normalize("NFC").trim())
  .pipe(z.string().min(1).max(255).regex(/^[^/\\\x00-\x1f\x7f]+$/).refine((name) => name !== "." && name !== ".."));

export const DmsSharingSchema = z.object({
  access: z.enum(["org", "members"]),
  orgRole: DmsRoleSchema,
  members: z.array(z.object({ userId: z.string().min(1).max(255), role: DmsRoleSchema }).strict()).max(500),
}).strict();

export const DmsRecordSchema = z.object({ kind: z.enum(["client", "matter"]), id: z.string().min(1).max(200) }).strict();

export function toRevision(row: RevisionRow): DmsRevision {
  return {
    number: row.number,
    sha256: row.sha256,
    size: row.size,
    contentType: row.contentType,
    createdAt: row.createdAt.toISOString(),
    createdByUserId: row.createdBy,
    restoredFrom: row.restoredFrom,
  };
}

export function toFile(file: FileRow, revision: RevisionRow): DmsFile {
  return {
    id: file.id,
    folderId: file.folderId,
    name: file.name,
    revision: revision.number,
    sha256: revision.sha256,
    size: revision.size,
    contentType: revision.contentType,
    updatedAt: file.updatedAt.toISOString(),
    updatedByUserId: revision.createdBy,
  };
}

/** `name (2)`, `name (3)`, …; a file keeps its extension last. */
export function numberedName(name: string, n: number, file: boolean): string {
  const dot = file ? name.lastIndexOf(".") : -1;
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}
