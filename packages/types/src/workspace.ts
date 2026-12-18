import { z } from "zod";
import { projectFieldsSchema, type ProjectField } from "./project-fields.js";
export type { ProjectField, ProjectRecordReference } from "./project-fields.js";

/**
 * Shared wire contract for workspace records.
 *
 * Producers:
 * - legalwork-server (apps/server): `GET /workspaces` and friends — emits plain
 *   optionals (never null) plus the `opencode*` engine credential fields.
 * - desktop Electron IPC bridge (apps/desktop main.mjs): emits explicit nulls.
 *
 * Consumers (apps/app) must treat every optional field as possibly absent,
 * undefined, or null. Producer-side types assert assignability against this
 * shape (see apps/server/src/types.ts) so drift fails typecheck instead of
 * surfacing as runtime undefined-field bugs.
 */
export type WorkspaceKind = "local";

/** Luna writes both strings in full. The icon is a presentation hint only. */
export type FirstProjectStarter = {
  title: string;
  prompt: string;
  icon?: "mail" | "document" | "list" | "chat";
};

export type FirstProjectDetails = {
  name: string;
  client: string | null;
  matter: string | null;
};

export type FirstProjectSuggestion = FirstProjectDetails & {
  starters?: FirstProjectStarter[];
};

/** Read-only discriminator for archived records from versions with remote agent workspaces. */
export function isRetiredRemoteWorkspace(value: unknown): boolean {
  return typeof value === "object" && value !== null && "workspaceType" in value && value.workspaceType === "remote";
}

/** Project information travels with the folder; documents remain ordinary files. */


/** References only. Authentication and local connection bindings never travel with a project. */
export const remoteFolderSchema = z.object({
  id: z.string().uuid(),
  connectionId: z.string().min(1).max(200),
  connectionName: z.string().min(1).max(200),
  organizationId: z.string().max(200).optional(),
  connectionFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  folder: z.object({
    path: z.string().max(4096),
    name: z.string().min(1).max(255),
    id: z.string().max(512).optional(),
    namespace: z.string().max(512).optional(),
  }).strict(),
}).strict();
// Setup status also applies to local-only projects (folders: []).
export const projectRemoteSchema = z.object({
  version: z.literal(1),
  folders: z.array(remoteFolderSchema).max(30).refine((folders) => new Set(folders.map((folder) => folder.id)).size === folders.length),
  // Discard the retired summary when reading older local records or platform responses.
  context: z.string().max(24000).optional(),
  initialization: z.enum(["none", "pending", "ready"]),
}).strict().transform(({ context: _legacyContext, ...configuration }) => configuration);
export type ProjectRemoteFolder = z.infer<typeof remoteFolderSchema>;
export type ProjectRemote = z.infer<typeof projectRemoteSchema>;
export type RemoteFolderSelection = { sourceWorkspaceId: string; connectionId: string; path: string };
export type ProjectRemoteFolderStatus = {
  location: ProjectRemoteFolder;
  connectionId: string;
  status: "available" | "disconnected" | "missing" | "denied";
  path?: string;
  error?: string;
  limitations: string[];
};

/**
 * Where a folder on this computer lives. A network share is named as every
 * colleague's computer names it; a cloud folder by its service and the path
 * inside the sync app's folder, when LegalWork knows that folder.
 */
export type ProjectFolderLocation =
  | { kind: "local" }
  | { kind: "cloud"; service?: string; path?: string }
  | { kind: "network"; server: string; share: string; path: string; volume: string };

/**
 * A further folder on this computer that the user connected to the project. Only on this computer.
 * `auto`: connected by the app, because the project shares it and this computer had it.
 */
export const projectLocalFolderSchema = z.object({ id: z.string().uuid(), path: z.string().min(1).max(4096), auto: z.literal(true).optional() }).strict();
export type ProjectLocalFolder = z.infer<typeof projectLocalFolderSchema>;

/** The connection a folder on a network drive or in a sync app is shared by: where it is, never its files. */
export const SHARED_FOLDER_CONNECTION = "legalwork:shared-folder";

/** Personal account and saved connection IDs only resolve for the person who added them. */
export const portableFolderConnection = (id: string) => id === SHARED_FOLDER_CONNECTION || id.startsWith("team:");

/**
 * A project folder that something other than LegalWork syncs (a network
 * drive, or a cloud service's sync app), shared with a synced project as a
 * reference: colleagues open the same folder on their own computers, so its
 * files never travel through the firm. A network folder is named by server,
 * share and path; a cloud folder by its service and the path inside it.
 */
const sharedFolderFields = {
  id: z.string().uuid(),
  /** The project's own folder, where its documents are; otherwise a further connected folder. */
  main: z.boolean(),
  path: z.string().max(4096),
  name: z.string().min(1).max(255),
};
export const projectSharedFolderSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("network"), ...sharedFolderFields, server: z.string().min(1).max(255), share: z.string().min(1).max(255) }).strict(),
  z.object({ kind: z.literal("cloud"), ...sharedFolderFields, service: z.string().min(1).max(100) }).strict(),
]);
export type ProjectSharedFolder = z.infer<typeof projectSharedFolderSchema>;

/** The project's folders on this computer, as the Files page lists them. */
export type UnconnectedProjectFolder = NonNullable<ProjectFolders["unconnected"]>[number];

export type ProjectFolders = {
  /** The project folder: the agent's working folder, where new files go. */
  main: { path: string; name: string; location: ProjectFolderLocation };
  /** `shared`: the shared folder this connected folder opens, when the project shares it with colleagues. */
  folders: (ProjectLocalFolder & { name: string; location: ProjectFolderLocation; available: boolean; shared?: { main: boolean } })[];
  /**
   * Network and cloud folders the project shares that this computer has not
   * connected yet. `address` names the folder as people know it; `found` is
   * where this computer already has it. Connecting the main one makes it the
   * project folder. Absent from servers older than shared folders.
   */
  unconnected?: { id: string; kind: ProjectSharedFolder["kind"]; service?: string; name: string; main: boolean; address: string; found?: string; /** Taken off this computer: waits for Connect. */ removed?: true }[];
};

/**
 * A project's folder connection (layout 2): only a reference to a folder in
 * Legal storage, a cloud drive (connector), or on this computer. The first
 * is the project's main folder. See docs/projects-and-legal-storage.md.
 */
export const projectFolderSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(["legal-storage", "cloud", "local"]),
  /** The folder's name when it was linked. */
  name: z.string().min(1).max(255),
  /** legal-storage: the DMS folder. */
  folderId: z.string().uuid().optional(),
  /** cloud: the connector reference. */
  remote: remoteFolderSchema.optional(),
  /** local: where it is on this computer. */
  path: z.string().min(1).max(4096).optional(),
  /** Goes with the project to its people: a local folder only on a network drive or in a sync app, as where it is. */
  shared: z.boolean(),
}).strict();
export type ProjectFolder = z.infer<typeof projectFolderSchema>;

/** An explicit private choice survives a suggestion from another record. Otherwise the server checks the location. */
export const projectFolderInputSchema = z.discriminatedUnion("kind", [
  z.object({ private: z.literal(true).optional(), kind: z.literal("legal-storage"), folderId: z.string().uuid() }).strict(),
  z.object({ private: z.literal(true).optional(), kind: z.literal("legal-storage-new"), parentId: z.string().uuid().nullable(), name: z.string().trim().min(1).max(255) }).strict(),
  z.object({ private: z.literal(true).optional(), kind: z.literal("local"), path: z.string().min(1).max(4096) }).strict(),
  /** A folder of a connected cloud storage; the server builds the reference. */
  z.object({ private: z.literal(true).optional(), kind: z.literal("cloud"), connectionId: z.string().min(1).max(200), path: z.string().max(4096) }).strict(),
]);
export type ProjectFolderInput = z.infer<typeof projectFolderInputSchema>;

export type ProjectFolderStatus = ProjectFolder & {
  /** A local folder without a network or sync address. Older servers leave this to the picker. */
  deviceOnly?: boolean;
  /** Where the agent reads it on this computer (local path or mirror); none for connected storage. */
  localPath?: string;
  /**
   * Where it is, for people: its folder names below the root the app names by
   * `kind` ("Legal storage", "On this computer" (below the home folder), or the
   * cloud connection's name), e.g. ["Clients", "Acme"].
   */
  location: string[];
  /**
   * local: the sync app it is in, when it is in a folder that app syncs on its
   * own, not in a drive of its own here (a tresor synced to a folder of its
   * choice). `location` is then its path in that app, e.g. ["Test", "1016-00004"].
   */
  service?: string;
  /** legal-storage: its path in the Files page's `firm` storage. */
  storagePath?: string;
  /** `online`: a folder of connected storage, never copied here; the agent reaches it through the connection. */
  state: "ready" | "online" | "syncing" | "copying" | "no-access" | "missing" | "offline";
  /** legal-storage: the caller may only read it, so the agent may only read it too. */
  readOnly?: boolean;
  /** Why it is not in step: its mirror's last round failed, or copying into it did. */
  error?: string;
  /**
   * cloud, no-access: no connection here opens it, which is no sync problem. `service`: `remote.connectionName` isn't
   * set up, installed or turned on here; connecting it in File storage settings opens it. `account`: a Google Drive or
   * Microsoft folder of another account than the one connected here (a colleague's); only that account opens it.
   */
  notConnected?: "service" | "account";
  /** legal-storage: deletions made here held back (many at once) until the user allows them (`.../allow-deletions`). */
  heldDeletions?: number;
  /** A colleague's folder on a drive, missing where they have it: a folder elsewhere here that may be it, to confirm (`.../here`). */
  found?: string;
};

/** For the Share dialog: who of the project's people cannot open a shared Legal storage folder. */
export type ProjectFolderAccessGap = { folderConnectionId: string; folderId: string; name: string; userIds: string[] };

export type ProjectDetails = {
  version: 1;
  revision: number;
  fields: ProjectField[];
  /** 2: the project is a record with folder connections (`folders`), not a folder. Absent: legacy layout. */
  layout?: 2;
  /** Layout 2: the folder connections, main first. */
  folders?: ProjectFolder[];
  /** User-provided writing preferences for every chat in this project. */
  personalizationPrompt?: string;
  remote?: ProjectRemote;
  localFolders?: ProjectLocalFolder[];
  /** Network and cloud folders shared with the synced project as references (see projectSharedFolderSchema). */
  sharedFolders?: ProjectSharedFolder[];
  /** Ids of shared folders and storage links taken off the project on this computer: they wait for Connect there and never come back by themselves. */
  removedSharedFolders?: string[];
  /**
   * The firm's id for this project once it syncs. Kept with the folder, so a
   * folder added again (or found again after a reinstall) is recognised as the
   * same project rather than becoming a second copy of it.
   */
  syncProjectId?: string;
  /**
   * The project's one id: its Back Office record's id and, once the firm keeps
   * it, the firm's id for it (`syncProjectId`). Given when the project is made,
   * or the first time this version opens it.
   */
  projectId?: string;
  /** The details from before records (templates, own fields) moved to the matter and Back Office once (docs/back-office.md, "Earlier project details"). */
  detailsMoved?: true;
};

/**
 * What a synced project carries to the firm. Chats are never part of it:
 * each chat is shared on its own, through its own sharing.
 */
export type ProjectSyncScope = {
  calendar?: boolean;
  documents: boolean;
  notes: boolean;
  tasks: boolean;
  recordings: boolean;
  metadata: boolean;
  /** Tabular Reviews and their earlier runs, with the documents they review (even with `documents` off). */
  reviews: boolean;
};

export type ProjectSyncAccess = "org" | "members";
/** A role on a project at the firm: viewers read, editors write, managers also share. */
export type ProjectSyncRole = "viewer" | "editor" | "manager";

/** What the owner chooses when turning sync on, or changing it later (who has it: also its managers). */
export type ProjectSyncSettings = {
  access: ProjectSyncAccess;
  /** Colleagues who see a `members` project besides its owner. */
  memberIds: string[];
  scope: ProjectSyncScope;
  /** The firm's role on an `org` project; editor when absent (and from firms that send no roles). */
  orgRole?: ProjectSyncRole;
  /** Each member's role; editor for one not named. */
  roles?: Record<string, ProjectSyncRole>;
};

/**
 * Where a project stands, as the project's sync status shows it:
 * `local` — not synced; `pending` — changes on their way; `synced` — up to
 * date; `offline` — the firm cannot be reached; `error` — the last attempt
 * failed; `unavailable` — the project folder is missing; `conflict` — both
 * sides changed a file and a copy was kept; `paused` — many files were
 * deleted here and sync waits for a decision; `revoked` — access ended while
 * changes made here had not been uploaded.
 */
export type ProjectSyncState =
  | "local"
  | "pending"
  | "synced"
  | "offline"
  | "error"
  | "unavailable"
  | "paused"
  | "revoked"
  /** Shared with this member, and one of their own projects' folders already is it: theirs to decide. */
  | "offered";

export type ProjectSyncConflict = {
  /** The file as the firm has it. */
  path: string;
  /** Where this computer's version was kept. */
  copyPath: string;
  at: string;
};

export type ProjectSyncSkipped = {
  path: string;
  /**
   * A layout 2 project's notes and reviews: `item_too_large` (over 10 MB), `not_shared` (not shared with this user any more), `name_taken` (a colleague's note has the name),
   * `erased_renamed` (an erased note had this name: the note is `newPath` now), `erase_waiting` (an erased item's file could not
   * be removed yet), `rename_waiting` (a note under an erased note's name could not be renamed yet); both are tried again.
   */
  reason: "too_large" | "name_clash" | "failed" | "item_too_large" | "not_shared" | "name_taken" | "erased_renamed" | "erase_waiting" | "rename_waiting";
  newPath?: string;
};

export type ProjectSyncStatus = {
  workspaceId: string;
  /** Signed in with a firm, so sync is possible at all. */
  connected: boolean;
  mode: "local" | "synced";
  /** This member's relation to a synced project; only the owner changes its settings. */
  role: "owner" | "member" | null;
  /** The signed-in member looking at it. */
  viewerUserId: string | null;
  ownerUserId: string | null;
  settings: ProjectSyncSettings;
  /** Local folder policy, enforced even for projects shared by an older app. */
  fileSharingDisabledReason?: "cloud_folder" | "network_folder";
  state: ProjectSyncState;
  lastSyncAt: string | null;
  error: string | null;
  /** Changes made here that have not reached the firm yet. */
  pendingChanges: number;
  conflicts: ProjectSyncConflict[];
  skipped: ProjectSyncSkipped[];
  /**
   * A layout 2 project's notes, Tabular Reviews and folder connections stay on
   * this computer while signed in: the firm's server has no folder connections
   * yet (`server_update`), or a type of the firm's own holds them back
   * (`blocked`, by `notesBlockedBy`).
   */
  notesPaused: "server_update" | "blocked" | null;
  notesBlockedBy: string | null;
  /** Files deleted here that sync holds back until the user decides. */
  pausedDeletions: number;
  /** A member's copy that is a folder they brought themselves: leaving keeps it as their own project. */
  ownFolder: boolean;
  /** A project shared with this member whose folder this local project already is, waiting for their decision. */
  offer: { projectId: string; name: string; ownerUserId: string } | null;
};

/** Every project's state at once, for the sidebar; `revision` moves when projects arrive, leave or are renamed. */
export type ProjectSyncOverview = {
  connected: boolean;
  revision: number;
  states: Record<string, ProjectSyncState>;
  /** Owner or recipient for each linked project. Absent on older servers. */
  roles?: Record<string, "owner" | "member">;
  /** Per linked project: whether anyone besides its owner has it. Absent on older servers. */
  shared?: Record<string, boolean>;
  /** Per project: moves whenever sync changed its files on this computer, so what shows them reloads. */
  contents: Record<string, number>;
  /** Projects sync took off this computer while the server ran: the app's own list forgets them too. */
  removed: string[];
};

export type WorkspaceWire = {
  id: string;
  name: string;
  path: string;
  /** Local engine home is path; ordinary documents stay in this directory. */
  contentPath?: string | null;
  /** Original native location, retained only for verified history migration. */
  previousPath?: string | null;
  preset: string;
  workspaceType: WorkspaceKind;
  baseUrl?: string | null;
  directory?: string | null;
  displayName?: string | null;
  /**
   * Vocabulary differs per producer today ("docker" | "microsandbox" on the
   * desktop, "none" | "docker" | "container" in legalwork-server), so the wire
   * stays a plain string until the backends converge.
   */
  sandboxBackend?: string | null;
  sandboxRunId?: string | null;
  sandboxContainerName?: string | null;
  /** Connection metadata only; engine credentials remain private to the host. */
  opencode?: {
    baseUrl?: string;
    directory?: string;
  } | null;
};

/** A bounded project inventory shared by the agent tools and chat cards. */
const kind = z.enum(["tasks", "notes", "files", "recordings", "sessions"]);
const item = z.object({
  id: z.string(), kind, title: z.string(), preview: z.string().optional(), status: z.string().optional(),
  dueDate: z.string().nullable().optional(), attachmentCount: z.number().optional(),
  directory: z.boolean().optional(), size: z.number().optional(), durationMs: z.number().optional(),
  segmentCount: z.number().optional(),
});
export const projectContentsSchema = z.object({
  version: z.literal(1),
  project: z.object({
    id: z.string(), name: z.string(),
    fields: projectFieldsSchema,
  }),
  sections: z.array(z.object({ kind, path: z.string(), items: z.array(item), nextCursor: z.string().nullable(), unavailable: z.boolean().optional() })),
});

export type ProjectContentKind = z.infer<typeof kind>;
export type ProjectContentItem = z.infer<typeof item>;
export type ProjectContentSection = z.infer<typeof projectContentsSchema>["sections"][number];
export type ProjectContents = z.infer<typeof projectContentsSchema>;

export * from "./project-fields.js";

/** Document root; legacy records used one directory for documents and support data. */
export function workspaceContentPath(workspace: { path: string; contentPath?: string | null }): string {
  return workspace.contentPath || workspace.path;
}

/** Existing attachment links retain their suffix while their base moves locally. */
export function workspaceFileRoot(workspace: { path: string; contentPath?: string | null; notesInHome?: boolean }, file: string): string {
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//, "");
  // A layout 2 project's notes are in its own folder, beside its data, not in a connected one.
  return /^(?:\.opencode|\.legalwork)(?:\/|$)/.test(normalized) || (workspace.notesInHome && /^Notes(?:\/|$)/.test(normalized)) ? workspace.path : workspaceContentPath(workspace);
}
