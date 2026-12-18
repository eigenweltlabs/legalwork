/**
 * Legal storage: the firm's document management system, served by the data
 * service under `/api/dms`. Wire contract shared by the data service, the
 * local server and the app. See docs/projects-and-legal-storage.md.
 */

export type DmsRole = "viewer" | "editor" | "manager";

/** A Back Office client or matter a folder refers to. */
export type DmsRecord = { kind: "client" | "matter"; id: string };

export type DmsMember = { userId: string; role: DmsRole };

/** A folder above something shared with the caller that the caller cannot open: name and place only. */
export type DmsLimitedFolder = { id: string; parentId: string | null; name: string; permission: "limited" };

export type DmsFolder = {
  id: string;
  parentId: string | null;
  name: string;
  ownerUserId: string;
  /** What the caller may do here, from this folder and the folders above. */
  permission: DmsRole;
  access: "org" | "members";
  orgRole: DmsRole;
  members: DmsMember[];
  record: DmsRecord | null;
  /** Someone besides the owner has access, here or from a folder above. */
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
  /** Made by restoring this earlier revision. */
  restoredFrom: number | null;
};

/** Who has access from a folder above, nearest first. */
export type DmsInherited = Pick<DmsFolder, "id" | "name" | "ownerUserId" | "access" | "orgRole" | "members">;

export type DmsTrashItem = {
  kind: "folder" | "file";
  id: string;
  name: string;
  /** Where it was: the folder names from the top. */
  path: string[];
  deletedAt: string;
  deletedByUserId: string;
};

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

/** An audit entry as the Files page shows it: with the item's path in the folder now (null when it is no longer there). */
export type DmsActivityEntry = DmsAuditEntry & { item: string | null };

export type DmsListing = { folder?: DmsFolder | DmsLimitedFolder; path: DmsCrumb[]; folders: (DmsFolder | DmsLimitedFolder)[]; files: DmsFile[] };
/** `GET /api/dms/folders?recordKind=&recordId=`: the live folders that name a client or matter and that the caller may open, each with its path from the top. */
export type DmsRecordFolders = { record: DmsRecord; folders: { folder: DmsFolder; path: DmsCrumb[] }[] };
export type DmsFolderInfo = { folder: DmsFolder; path: DmsCrumb[]; inherited: DmsInherited[] };
export type DmsFileInfo = { file: DmsFile; revisions: DmsRevision[]; path: DmsCrumb[] };
export type DmsTree = {
  folders: { id: string; path: string }[];
  files: { id: string; path: string; revision: number; sha256: string; size: number; updatedAt: string }[];
};
export type DmsAccess = { access: { userId: string; role: DmsRole | null }[] };
export type DmsSharingInput = { access: "org" | "members"; orgRole: DmsRole; members: DmsMember[] };
