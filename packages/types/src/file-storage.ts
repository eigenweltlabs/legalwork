import { z } from "zod";

const endpoint = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  }, "Use an HTTP(S) endpoint without credentials, query parameters, or a fragment.");
const prefix = z.string().default("");
const host = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[a-zA-Z0-9.:[\]-]+$/);
const port = z.number().int().min(1).max(65535);
const smbName = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^<>:"/\\|?*\x00-\x1f]+$/)
  .refine((v) => !/[. ]$/.test(v) && v !== "." && v !== "..");
/**
 * Where a drive connection's folder is, as every computer names it: a network
 * share (server, share and the path inside it), a sync app's folder (its
 * service and the path inside it) or, only for this computer, a folder here.
 * A folder chosen here is sent as `local`; the server stores where it is.
 */
export const drivePlaceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("network"), server: z.string().min(1).max(253), share: z.string().min(1).max(1024), path: z.string().max(4096).default("") }),
  z.object({ kind: z.literal("cloud"), service: z.string().min(1).max(100), path: z.string().max(4096).default("") }),
  z.object({ kind: z.literal("local"), path: z.string().min(1).max(4096) }),
]);
export type DrivePlace = z.infer<typeof drivePlaceSchema>;
const configSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("oauth"),
    provider: z.string().regex(/^[a-z][a-z0-9-]{1,50}$/),
    root: z.string().max(2048).default(""),
    /** Reuses a native connector account; never another OAuth grant. */
    accountId: z.string().min(1).max(500).optional(),
    // "team" (one account shared with everyone) is only read from older entries;
    // each member signs in, and sharing with "team" is refused.
    sharingMode: z.enum(["member", "team"]).optional(),
    driveId: z.string().min(1).max(1000).optional(),
  }),
  z.object({
    kind: z.literal("smb"),
    host,
    port: port.default(445),
    share: smbName,
    prefix,
    domain: z.string().default(""),
    username: z.string().min(1),
    encryption: z.enum(["required", "if-offered"]).default("if-offered"),
  }),
  z.object({ kind: z.literal("webdav"), endpoint, username: z.string().default("") }),
  /** A network drive or a sync app's folder (Tresorit, OneDrive…), or a folder in it, found on each computer. */
  z.object({ kind: z.literal("drive"), place: drivePlaceSchema }),
  z.object({
    kind: z.literal("s3"),
    endpoint: endpoint.optional(),
    bucket: z.string().min(1),
    region: z.string().min(1),
    prefix,
    accessKeyId: z.string().default(""),
    forcePathStyle: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal("azure"),
    endpoint: endpoint.optional(),
    accountName: z.string().min(1),
    container: z.string().min(1),
    prefix,
  }),
  z.object({
    kind: z.literal("gcs"),
    endpoint: endpoint.optional(),
    projectId: z.string().default(""),
    bucket: z.string().min(1),
    prefix,
  }),
  z.object({
    kind: z.literal("sftp"),
    host,
    port: port.default(22),
    username: z.string().min(1),
    rootPath: z.string().default("/"),
    hostFingerprint: z
      .string()
      .regex(
        /^(?:SHA256:[A-Za-z0-9+/]{43}=?|[a-fA-F0-9]{64})$/,
        "Enter the SHA256 connection fingerprint provided by your IT team.",
      ),
  }),
  z.object({
    kind: z.literal("ftp"),
    host,
    port: port.default(21),
    username: z.string().min(1),
    rootPath: z.string().default("/"),
    security: z.enum(["tls", "implicit", "none"]).default("tls"),
  }),
]);

// These remain under secrets: gateways may require private API keys in headers.
// SDK-managed headers must not override signing, transport or conditional saves.
const reservedHeaders = new Set([
  "authorization",
  "host",
  "date",
  "connection",
  "content-length",
  "content-type",
  "content-encoding",
  "content-md5",
  "transfer-encoding",
  "trailer",
  "te",
  "expect",
  "upgrade",
  "proxy-authorization",
  "proxy-connection",
  "range",
]);
export const storageRequestHeadersSchema = z
  .string()
  .max(16_384)
  .transform((text, ctx) => {
    const headers = new Map<string, string>();
    for (const line of text.split(/\r?\n/).filter((line) => line.trim())) {
      const separator = line.indexOf(":");
      const name = line.slice(0, separator).trim().toLowerCase();
      const value = line.slice(separator + 1).trim();
      if (
        separator < 1 ||
        !/^[!#$%&'*+.^_`|~a-z0-9-]+$/.test(name) ||
        /[^\t\x20-\x7e]/.test(line) ||
        !value ||
        headers.has(name) ||
        headers.size >= 20
      ) {
        ctx.addIssue({ code: "custom", message: "Enter up to 20 unique headers, one Name: value per line." });
        return z.NEVER;
      }
      if (reservedHeaders.has(name) || name.startsWith("x-amz-") || name.startsWith("if-")) {
        ctx.addIssue({
          code: "custom",
          message: "Authentication, transport and conditional headers are managed automatically.",
        });
        return z.NEVER;
      }
      headers.set(name, value);
    }
    return Object.fromEntries(headers);
  });

export const storageSecretKeys = [
  "password",
  "privateKey",
  "passphrase",
  "secretAccessKey",
  "sessionToken",
  "requestHeaders",
  "accountKey",
  "sasToken",
  "serviceAccount",
  "nangoConnectionId",
  "nangoOwnerId",
] as const;
export const storageInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  config: configSchema,
  readOnly: z.boolean().default(false),
  enabled: z.boolean().default(true),
  // Older shared connections were always installed automatically.
  teamInstallation: z.enum(["automatic", "optional"]).optional(),
  secrets: z
    .partialRecord(z.enum(storageSecretKeys), z.string().max(32_768))
    .superRefine((secrets, ctx) => {
      if (secrets.requestHeaders === undefined) return;
      const result = storageRequestHeadersSchema.safeParse(secrets.requestHeaders);
      if (!result.success)
        for (const issue of result.error.issues)
          ctx.addIssue({ code: "custom", path: ["requestHeaders"], message: issue.message });
    })
    .default({}),
});

export type StorageInput = z.infer<typeof storageInputSchema>;
export type StorageConfig = StorageInput["config"];
export type StorageKind = StorageConfig["kind"];
export type StorageSecretKey = (typeof storageSecretKeys)[number];
export type StorageConnection = Omit<StorageInput, "secrets"> & {
  id: string;
  updatedAt: number;
  configuredSecrets: StorageSecretKey[];
  team?: { orgId: string; version: number; installed: boolean };
};
export type StorageTeamStatus = { connected: boolean; canManage: boolean; error?: string };
export type StorageRoot = {
  id: string;
  name: string;
  /**
   * Drives on this computer (Files page): `firm`, Legal storage; `disk`, a
   * network drive or a sync app's folder.
   */
  kind: StorageKind | "linked" | "firm" | "disk";
  writable: boolean;
  /** A drive on this computer, or a drive connection's folder here: its folder here. */
  localPath?: string;
  /** A `disk` drive's or `drive` connection's service: "Network drive", "Google Drive", "SharePoint"… */
  service?: string;
  /** A `disk` sync folder's icon as Finder shows it (its sync app's), a PNG data URL, where this computer has one. */
  icon?: string;
  /** The icon is the sync app's: a tile of its own in a transparent margin, rather than a free shape. */
  appIcon?: boolean;
  revision?: string;
  /** A linked folder already contained in this available connection. Browsers show the source once; tools keep the scoped root. */
  sourceConnectionId?: string;
  provider?: string;
};
export type StorageEntry = {
  tags?: FolderTag[];
  path: string;
  name: string;
  kind: "file" | "folder";
  size: number | null;
  modifiedAt: string | null;
  /** The version a conditional write names, when the provider lists it. */
  version?: string;
  id?: string;
  webUrl?: string;
  /** Native Google documents open as editable exports with a separate save destination. */
  exported?: boolean;
  /** A drive on this computer: the Back Office details of the folder's client or matter, or of the project's, for the Files page's columns. */
  details?: { matter?: string; client?: string; practiceArea?: string };
  /** A drive on this computer: where the file or folder is here, to open it in its own app. */
  localPath?: string;
  /** A drive on this computer: the Back Office client or matter this folder names (a project's own folder: the one in its details), with its name. */
  link?: FolderLink & { name: string };
  /** Legal storage: a folder above what is shared with this user, whose name and place only are theirs (limited access). */
  limited?: boolean;
  /** Legal storage: shared with anyone besides its owner, the folder itself or a folder it is in (not set on projects' folders). */
  shared?: boolean;
  /** Legal storage: what this user may do here (a file: its folder's role). */
  permission?: "viewer" | "editor" | "manager" | "limited";
};
/** The Back Office client or matter a folder on a drive names: projects made in it get that record. */
export const folderLinkSchema = z.object({
  directoryId: z.string().min(1).max(200),
  objectId: z.enum(["clients", "matters"]),
  recordId: z.string().min(1).max(200),
}).strict();
export type FolderLink = z.infer<typeof folderLinkSchema>;
/** A folder that names a client or matter, to add to a new project of it: in Legal storage (`path` there), or on a drive here (`path` here). */
export type RecordFolder = { private?: boolean } & (
  | { kind: "cloud"; connectionId: string; path: string; name: string; readOnly?: boolean }
  | { kind: "legal-storage"; folderId: string; name: string; path: string; readOnly?: boolean; records?: StorageFolder["records"] }
  | { kind: "local"; path: string; name: string });
/** The folder a drive's listing is of: the project it is or is in, and the record it names. */
export type StorageFolder = {
  tags?: FolderTag[]; folderId?: string;
  localPath?: string; link?: FolderLink & { name: string };
  /** The nearest matter and client the folder or the folders above it name: what a new project here gets. */
  records?: { matter?: FolderLink & { name: string }; client?: FolderLink & { name: string } };
  /** Legal storage: this user sees only the folder's name and what is shared with them in it; nothing goes in. */
  limited?: boolean;
  /** Legal storage: the folder, or one it is in, is shared with anyone besides its owner. */
  shared?: boolean;
  /** Legal storage: what this user may do in the folder. */
  permission?: "viewer" | "editor" | "manager" | "limited";
};
// Window navigation transfers retain the source connection, never just its
// temporary local working path (which would lose read-only/publish semantics).
export const storageFileSourceSchema = z.object({
  workspaceId: z.string(),
  root: z.object({
    id: z.string(), name: z.string(), writable: z.boolean(),
    kind: z.enum(["oauth", "smb", "webdav", "drive", "s3", "azure", "gcs", "sftp", "ftp", "linked", "firm", "disk"]),
    revision: z.string().optional(), sourceConnectionId: z.string().optional(), provider: z.string().optional(),
  }),
  file: z.object({
    path: z.string(), name: z.string(), kind: z.enum(["file", "folder"]),
    size: z.number().nullable(), modifiedAt: z.string().nullable(), version: z.string().optional(),
    id: z.string().optional(), webUrl: z.string().optional(), exported: z.boolean().optional(),
  }),
});

/** Who may do what with a folder of Legal storage: viewers read, editors also write, managers also share. */
export type FolderRole = "viewer" | "editor" | "manager";
export type FolderGrant = { userId: string; role: FolderRole };
export type FolderSharingInput = { access: "org" | "members"; orgRole: FolderRole; members: FolderGrant[] };
type FolderAccess = FolderSharingInput & { id: string; name: string; ownerUserId: string };
/** A folder's sharing at the firm, and what the folders above it pass down (nearest first); `not_synced` before it is there. */
export type FolderSharing = { state: "ready"; folder: FolderAccess & { permission: FolderRole }; inherited: FolderAccess[] } | { state: "not_synced" };
export type StoragePage = { entries: StorageEntry[]; nextCursor?: string; truncated?: boolean; folder?: StorageFolder };
export const storageTransferSchema = z.object({
  path: z.string().min(1).max(4096),
  kind: z.enum(["file", "folder"]),
  destinationId: z.string().min(1).max(200),
  destinationPath: z.string().max(4096),
  mode: z.enum(["move", "copy"]).default("copy"),
});
export type StorageTransfer = z.infer<typeof storageTransferSchema>;
export const storageTransferProgressSchema = z.object({
  phase: z.enum(["scanning", "transferring", "verifying", "removing", "completed"]),
  completedFiles: z.number().int().nonnegative(),
  totalFiles: z.number().int().nonnegative().nullable(),
  elapsedMs: z.number().nonnegative(),
  currentFile: z.string().optional(),
});
export type StorageTransferProgress = z.infer<typeof storageTransferProgressSchema>;
export type StorageTransferUpdate = Omit<StorageTransferProgress, "elapsedMs">;
export const storageTransferEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("progress"), progress: storageTransferProgressSchema }),
  z.object({ type: z.literal("result"), path: z.string() }),
  z.object({ type: z.literal("error"), status: z.number(), code: z.string(), message: z.string() }),
]);
export type StorageTransferEvent = z.infer<typeof storageTransferEventSchema>;
/** Literal, case-insensitive metadata search over files, including unopened folders. */
export const storageFilenameSearchSchema = z.object({
  query: z.string().trim().min(1).max(512),
  path: z.string().max(4096).default(""),
  match: z.enum(["filename", "path"]).optional(),
  cursor: z.string().min(1).max(65_536).optional(),
});
export type StorageFilenameSearch = z.infer<typeof storageFilenameSearchSchema>;
export type StorageFilenameSearchPage = StoragePage & { scanned: number; complete: boolean };
export type StorageFile = { dataBase64: string; contentType: string; version: string; writable: boolean };
export type StorageWorkingCopy = {
  localPath: string;
  /** The same copy's full path on this computer, for the desktop app to open it. */
  absolutePath?: string;
  contentType: string;
  version: string;
  size: number;
  updatedAt: number;
  writable: boolean;
  localWritable: boolean;
};
/** Only legacy inline/base64 responses are bounded; file transfers stream. */
export const STORAGE_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const STORAGE_PAGE_SIZE = 100;

/** Provider-native search only; these connections are not a LegalMemory index. */
export const storageSearchModeSchema = z.enum(["path_prefix", "name", "content"]);
export const storageSearchSchema = z.object({
  mode: storageSearchModeSchema,
  query: z.string().min(1).max(512),
  path: z.string().default(""),
  cursor: z.string().min(1).max(16_384).optional(),
});
export type StorageSearchMode = z.infer<typeof storageSearchModeSchema>;
export type StorageSearch = z.infer<typeof storageSearchSchema>;
export type StorageSearchPage = StoragePage & { truncated?: boolean; scope?: "folder" | "subtree"; path?: string };
export type StorageCapabilities = {
  rename: boolean;
  deleteFile: boolean;
  deleteFolder: boolean;
  read: boolean;
  write: boolean;
  createFolder: boolean;
  search: { modes: StorageSearchMode[]; pagination: boolean; scope?: "folder" | "subtree" };
};

/** Public connection metadata only. OAuth tokens are held in a separate encrypted local vault. */
export type StorageOAuthProvider = { id: string; name: string; rootHint: string };
export type StorageOAuthStatus = { connected: boolean; pending: boolean; error?: string };

const folderLocation = z.object({ storageId: z.string().min(1).max(500), path: z.string().max(4096) }).strict();
export type FolderLocation = z.infer<typeof folderLocation>;
const recordTarget = z.object({ localCopy: z.boolean().optional(), expectedUserId:z.string().min(1).max(500), directoryId: z.string().min(1).max(200), recordId: z.uuid(), fieldId: z.string().max(120).optional() });
const folderSelection = z.union([folderLocation, z.object({ localPath: z.string().min(1).max(4096) }).strict()]);
const folderCreation = recordTarget.extend({ projectName: z.string().max(120).optional(), clientId: z.uuid().optional(), destination: folderLocation.optional(),
  visibility: z.enum(["private","inherited"]).optional() });
export const folderFieldRequest = z.discriminatedUnion("action", [
  recordTarget.extend({ action: z.literal("list") }),
  recordTarget.extend({ action: z.literal("reconnect"), linkId: z.uuid(), revision: z.number().int().nonnegative(), selection: folderSelection }),
  recordTarget.extend({ action: z.literal("attach"), selection: folderSelection,
    visibility: z.enum(["private","inherited"]).optional() }),
  folderCreation.extend({
    action: z.literal("preview"), clientDestination: folderLocation.optional(),
    // Preview only. A draft can never be used in place of a stored record for a write.
    draftMatter: z.object({
      name: z.string().trim().min(1).max(500), fileNumber: z.string().max(500).optional(),
      client: z.object({ id: z.uuid(), name: z.string().trim().min(1).max(500) }).strict().optional(),
    }).strict().optional(),
  }),
  folderCreation.extend({ action: z.literal("provision"), expectedPlan: z.string().length(64).optional() }),
  recordTarget.extend({ action: z.literal("change"), linkId: z.uuid(), revision: z.number().int().nonnegative(),
    change: z.enum(["primary","remove","up","down","private","inherited"]) }),
]);
export type FolderFieldRequest = z.infer<typeof folderFieldRequest>;
export type FolderFieldEntry = {
  linkId: string; revision: number; fieldId: string; primary: boolean; visibility: "private" | "inherited"; owned: boolean;
  location?: FolderLocation; folder?: RecordFolder; deviceOnly?: boolean; personalOnly?: boolean;
};
export type FolderCreationPlan = {
  locations: FolderLocation[]; targetIndex: number; token: string;
  status: "new" | "folder" | "file" | "limited" | "unavailable";
  error?: string;
  /** Parents to be created on confirmation. They cannot be listed by the picker yet. */
  pendingParents: string[];
  privateParent?: boolean;
  /** A matching parent is safe to browse. Claiming it for a client needs a separate choice. */
  existingClient?: { recordId: string; fieldId: string; name: string; location: FolderLocation };
};
export type FolderFieldResult = { canShare?:boolean; entries: FolderFieldEntry[]; legacy?: RecordFolder[]; preview?: FolderCreationPlan };
export type FolderTag = { fieldIds?: string[]; objectId: string; recordId: string; name: string; private: boolean };
