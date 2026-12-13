import { canonicalFilePath } from "./file-write-lock.js";
import { isSigningOut, syncDownloadSignal, syncUploadSignal } from "./signout-sync.js";
import { retainDownloadedCopyOwnership } from "./project-sync-ownership.js";
import { workspaceContentPath, projectHome } from "./project-storage.js";
import { calendarStore } from "./calendar/store.js";
import { updateProjectRemote } from "./project-store.js";
import { syncProjectRecord } from "./back-office/project-records.js";
import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { copyFile, mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import type {
  ProjectDetails,
  ProjectFolder,
  ProjectField,
  ProjectSyncOverview,
  ProjectSyncScope,
  ProjectSyncSettings,
  ProjectSyncSkipped,
  ProjectSyncState,
  ProjectSyncStatus,
} from "@legalwork/types/workspace";
import { z } from "zod";

import { announceSyncChange } from "./app-sync-events.js";
import { isCloudFolder } from "./cloud-folder.js";
import { isNetworkFolder } from "./folder-location.js";
import { stopMirrors } from "./legal-storage/mirrors.js";
import { connectionsChanged, layoutTwo, refreshMirrorDemand, resumeCopies, settleProjects } from "./project-connections.js";
import { ITEM_NAME_TAKEN, ITEM_NOT_SHARED, itemSyncReport, scheduleProjectItemSync, syncProjectItemRecords, unsentItemChanges } from "./project-item-records.js";
import { taskStore } from "./task-store.js";
import { driveReference, findSharedProjectFolder, joinProjectRemote, markSharedFolder, shareProjectFolders, splitProjectRemote, toRemoteFolder } from "./shared-folders.js";
import { readEigenweltConnection } from "./eigenwelt-connection-store.js";
import { requireIntakeClient, type IntakeClient } from "./eigenwelt-intake.js";
import { hashInWorker } from "./file-hash-worker.js";
import { platformBusyMs } from "./platform-answer-timeout.js";
import { eigenweltProjectStorage, type RemoteFileIndex } from "./eigenwelt-project-storage.js";
import {
  createRemoteProject,
  deleteRemoteProject,
  deleteRemoteProjectConnection,
  listRemoteProjectConnections,
  listRemoteProjects,
  putRemoteProjectConnection,
  patchRemoteProject,
  PROJECT_MAX_FILE_BYTES,
  type RemoteProject,
  type RemoteProjectConnection,
  type RemoteProjectCreate,
} from "./eigenwelt-projects.js";
import { ensureFreshPlatformToken } from "./eigenwelt-refresh.js";
import { syncCalendarSubscriptions } from "./calendar/subscriptions.js";
import { ApiError } from "./errors.js";
import type { StorageAdapter } from "./file-storage/common.js";
import { fileKey, hashFile, moveToSyncTrash, syncExcluded, syncProjectFiles, type BatchRemote, type FileSyncResult, type LocalEntry } from "./project-file-sync.js";
import { LocalTree } from "./project-local-tree.js";
import { projectSyncV2, projectSyncV2Limits } from "./project-sync-v2.js";
import { pendingReviewChanges, reviewDocumentKeys, syncProjectReviews } from "./project-review-sync.js";
import {
  defaultProjectRoot,
  ensureProjectId,
  readProjectDetails,
  setProjectSyncId,
  updateProjectDetails,
  updateProjectFolders,
  updateProjectSharedFolders,
  updateProjectPersonalization,
} from "./project-store.js";
import {
  projectSyncStore,
  recordingsBase,
  type FieldChange,
  type ProjectLink,
  type ProjectSyncOp,
  type ProjectSyncStore,
} from "./project-sync-store.js";
import { reviewRunActive } from "./reviews/service.js";
import { createLocalProjectFolder, registerLocalProject, renameRegisteredWorkspace, unregisterWorkspaces } from "./routes/workspaces.js";
import { connectedTaskOrgId } from "./tasks-api.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";
import { acknowledgeFirmDataset, newFirmDataset } from "./firm-dataset.js";
import { recordSyncState } from "./org-policy.js";

/**
 * Eigenwelt Sync for projects (Akten). A project is local until its owner
 * turns sync on; then the firm keeps it, and every colleague it is shared
 * with — named members, or the whole firm — gets it on their computer.
 *
 * One round:
 *   1. push the project writes made here, in order (turn on, rename, details,
 *      settings, stop) — project-sync-store.ts keeps them;
 *   2. pull what changed at the firm: projects that arrived get a folder here
 *      (or are recognised in one they already have, by the id kept in
 *      .legalwork/project.json, so a project never turns into a second copy),
 *      renames and details are taken over, and projects this member lost are
 *      removed — or, if changes made here had not reached the firm, kept
 *      back until the member decides;
 *   3. sync each project's Tabular Reviews (project-review-sync.ts), then its
 *      documents (project-file-sync.ts). A layout 2 project's notes and
 *      reviews are Back Office records instead (project-item-records.ts).
 *
 * What a project carries is its scope: documents, notes, tasks, recordings,
 * details, and Tabular Reviews with the documents they review. Tasks go through the task sync (task-sync.ts), which asks
 * project_links whether a task's project syncs its tasks. Chats never go
 * with a project: each chat is shared on its own, by its own sharing.
 */

/** The platform calls a round makes; injectable so a test can stand in for the platform. */
export type ProjectSyncPlatform = {
  listProjects: typeof listRemoteProjects;
  createProject: typeof createRemoteProject;
  patchProject: typeof patchRemoteProject;
  deleteProject: typeof deleteRemoteProject;
  /** A project's documents at the firm; `index` keeps their listing between rounds. */
  storage: (client: IntakeClient, projectId: string, index: RemoteFileIndex) => StorageAdapter;
  /** The firm's batch protocol for a project's uploads and deletions, when its server offers one (null: one file at a time). */
  batch?: (client: IntakeClient, projectId: string) => Promise<BatchRemote | null>;
  /** A layout 2 project's shared folder connections at the firm. */
  connections: { list: typeof listRemoteProjectConnections; put: typeof putRemoteProjectConnection; delete: typeof deleteRemoteProjectConnection };
};

const REAL_PLATFORM: ProjectSyncPlatform = {
  listProjects: listRemoteProjects,
  createProject: createRemoteProject,
  patchProject: patchRemoteProject,
  deleteProject: deleteRemoteProject,
  storage: eigenweltProjectStorage,
  batch: async (client, projectId) => {
    const limits = await projectSyncV2Limits(client, projectId);
    return limits && projectSyncV2(client, projectId, limits);
  },
  connections: { list: listRemoteProjectConnections, put: putRemoteProjectConnection, delete: deleteRemoteProjectConnection },
};

export const DEFAULT_PROJECT_SCOPE: ProjectSyncScope = {
  calendar: true,
  documents: true,
  notes: true,
  tasks: true,
  recordings: false,
  metadata: true,
  reviews: true,
};

/**
 * A layout 2 project has no folder of documents: its folders go as
 * connections, each with its own switch. Its notes, reviews, recordings,
 * tasks, calendar and details go as its owner chooses.
 */
const layoutTwoScope = (scope: ProjectSyncScope): ProjectSyncScope => ({ ...scope, documents: false });
const LAYOUT_TWO_SCOPE = layoutTwoScope(DEFAULT_PROJECT_SCOPE);

/** Pushes this long after a local change, so a burst is one round; a little longer than a file needs to settle. */
const CHANGE_DEBOUNCE_MS = 450;
/** A file changed more recently than this is still being written: it waits for the next round. */
const SETTLE_MS = 400;
/**
 * After a round left something to retry (a refused write, a file still being
 * written): the next one this soon, for those projects only, backing off while
 * it repeats. After the last step the usual rounds try again: what is refused
 * for good must not keep a round running every half minute.
 */
const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 15_000, 30_000];
/** The same after a review changed: a running review writes after every answer. */
const REVIEW_DEBOUNCE_MS = 15_000;
/** The background cadence while the app is open. */
const TIMER_INTERVAL_MS = 60_000;
/** The same while the firm pokes this computer (eigenwelt-sync-events.ts): only a safety net. */
const POKED_INTERVAL_MS = 5 * 60_000;

export type ProjectSyncResult = {
  ran: boolean;
  pushed: number;
  pulled: number;
  arrived: number;
  removed: number;
  error: string | null;
};

type Host = { onWorkspacesChanged: () => void };
type RoundState = { offline: boolean; error: string | null; at: number | null };

function keyOf(config: ServerConfig): string {
  return process.env.LEGALWORK_RUNTIME_DB?.trim() || config.configPath?.trim() || "default";
}

const hosts = new Map<string, Host>();
const revisions = new Map<string, number>();
/** Whether the firm's pokes reach this computer now. */
const poked = new Map<string, boolean>();
/** Per project, how often sync changed its files here: the app reloads what shows them when it moves. */
const contentRevisions = new Map<string, Map<string, number>>();
/** Projects sync took off this computer: the app forgets them in its own list too. */
const removedWorkspaces = new Map<string, Set<string>>();
const roundStates = new Map<string, RoundState>();
const rounds = new Map<string, { promise: Promise<ProjectSyncResult>; controller: AbortController; uploadOnly: boolean }>();
const pendingRounds = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * A change or poke came while a round ran, perhaps after it read: one more
 * round follows. null: for all projects; a set: a poke's round, with these to retry.
 */
const roundsAgain = new Map<string, ReadonlySet<string> | null>();
const watchers = new Map<string, Map<string, FSWatcher>>();
/** Watchers of layout 2 projects (`<key>\n<workspace>`): their notes and reviews are records. */
const layoutTwoWatched = new Set<string>();
/** Per project, its folder as change tracking knows it. */
const trees = new Map<string, Map<string, LocalTree>>();
/** The round waiting to start was asked for by local file changes only: it pushes them, nothing else. */
const pushOnly = new Map<string, boolean>();
/** The round waiting to start is a retry for these projects only; absent: for all of them. */
const retryOnly = new Map<string, Set<string>>();
/** The round waiting to start is a poke's: besides what it retries, it takes the projects the firm's list says changed. */
const changedToo = new Set<string>();
/** Per project, the firm's change time of it when a round last went through it: a poke's round leaves it alone until that moves. */
const walked = new Map<string, string | null>();
/** When a round last went through every project. */
const wholeAt = new Map<string, number>();
/** The firm's address as the last round knew it: whether it asked to be left alone (429) is kept by address. */
const addresses = new Map<string, string>();
const busyMs = (key: string) => platformBusyMs(addresses.get(key) ?? "");
/** Rounds in a row that left something to retry. */
const retries = new Map<string, number>();
/**
 * Per project, what its last round that left nothing to do saw (folder,
 * settings, listing). A background round that sees the same skips the
 * file-by-file comparison: nothing changed here or at the firm since.
 */
const quiet = new Map<string, string>();
/** What the app last heard about the projects' sync, to tell it only of a change. */
const announced = new Map<string, string>();

/** The firm's pokes reach this computer (or stopped reaching it): the timer steps back (or in again). */
export function setProjectSyncPoked(config: ServerConfig, live: boolean): void {
  poked.set(keyOf(config), live);
}

/** How the server hosting project sync hears that its project list changed. */
export function configureProjectSync(config: ServerConfig, host: Host): void {
  hosts.set(keyOf(config), host);
}

/** A project was set up here from its record (Open project): the app reloads its list. */
export const noteProjectArrived = (config: ServerConfig) => workspacesChanged(config);

/** The project list changed (a project arrived, left or was renamed): the app reloads it. */
function workspacesChanged(config: ServerConfig): void {
  const key = keyOf(config);
  revisions.set(key, (revisions.get(key) ?? 0) + 1);
  hosts.get(key)?.onWorkspacesChanged();
  announceSyncChange(config, "projects");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The platform cannot be reached at all (as opposed to refusing something). */
function unreachable(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "intake_unreachable" || error.status === 429 || error.status >= 500);
}

/** Nothing else will go through this round either. */
function roundStopper(error: unknown): boolean {
  return unreachable(error) || (error instanceof ApiError && error.status === 401);
}

/**
 * A project-relative path belongs to the part of the scope named by its top
 * folder. A document also goes with the reviews when they are shared and one
 * of them reviews it (`reviewed`: file keys, see reviewDocumentKeys).
 */
export function scopeIncludes(scope: ProjectSyncScope, path: string, reviewed?: Set<string>, attached?: Set<string>): boolean {
  if (scope.calendar !== false && attached?.has(fileKey(path))) return true;
  const top = path.split("/")[0].toLowerCase();
  if (top === "notes") return scope.notes;
  if (top === "recordings") return scope.recordings;
  return scope.documents || (scope.reviews && (reviewed?.has(fileKey(path)) ?? false));
}

/** The documents that go with the reviews, when reviews are shared without all documents. */
async function reviewedDocuments(scope: ProjectSyncScope, root: string): Promise<Set<string> | undefined> {
  return scope.reviews && !scope.documents ? reviewDocumentKeys(root) : undefined;
}

function nameOf(workspace: WorkspaceInfo): string {
  return workspace.displayName?.trim() || workspace.name;
}

function workspaceOf(config: ServerConfig, workspaceId: string): WorkspaceInfo | null {
  return config.workspaces.find((entry) => entry.id === workspaceId) ?? null;
}

/**
 * Why this project's files stay off the firm: its folder is in a cloud
 * service's sync app or on a network drive, which already carries them to
 * every colleague who has that service or drive. Its documents, notes and
 * recordings stay there. A copy of a project whose folder is such a folder
 * keeps its files off the firm too, wherever its own folder is.
 */
type FileSharingBlock = "cloud_folder" | "network_folder" | undefined;

async function fileSharingBlock(workspace: WorkspaceInfo, options: { fresh?: boolean } = {}): Promise<FileSharingBlock> {
  if (await layoutTwo(workspace)) return undefined;
  if (await isCloudFolder(workspaceContentPath(workspace), options)) return "cloud_folder";
  if (await isNetworkFolder(workspaceContentPath(workspace))) return "network_folder";
  const main = (await readProjectDetails(workspace.path).catch(() => null))?.sharedFolders?.find((folder) => folder.main);
  return main ? `${main.kind}_folder` : undefined;
}

function folderSettings(settings: ProjectSyncSettings, block: FileSharingBlock): ProjectSyncSettings {
  return block ? { ...settings, scope: { ...settings.scope, documents: false, notes: false, recordings: false } } : settings;
}

async function folderAvailable(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** A moment just before an ISO timestamp, so the next delta re-reads a project changed in the same millisecond. */
function justBefore(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms - 1).toISOString() : iso;
}

/** Per detail: added or changed (its new definition), removed (null); and the order when it moved. */
export function diffFields(before: ProjectField[], after: ProjectField[]): { changes: FieldChange[]; order: string[] | null } {
  const previous = new Map(before.map((field) => [field.id, JSON.stringify(field)]));
  const changes: FieldChange[] = after
    .filter((field) => previous.get(field.id) !== JSON.stringify(field))
    .map((field) => ({ id: field.id, field }));
  const remaining = new Set(after.map((field) => field.id));
  for (const field of before) if (!remaining.has(field.id)) changes.push({ id: field.id, field: null });
  const beforeOrder = before.map((field) => field.id).filter((id) => remaining.has(id));
  const afterOrder = after.map((field) => field.id).filter((id) => previous.has(id));
  const moved = beforeOrder.some((id, index) => afterOrder[index] !== id);
  return { changes, order: moved || changes.some((change) => change.field !== null && !previous.has(change.id)) ? after.map((field) => field.id) : null };
}

// --- Push ------------------------------------------------------------------------

async function pushOutbox(
  config: ServerConfig,
  platform: ProjectSyncPlatform,
  client: IntakeClient,
  store: ProjectSyncStore,
): Promise<number> {
  let pushed = 0;
  const blocked = new Set<string>();
  for (const entry of store.outbox()) {
    client.signal?.throwIfAborted();
    if (blocked.has(entry.projectId)) continue;
    const link = store.linkByProject(entry.projectId);
    try {
      await pushOne(config, platform, client, store, link, entry.op, entry.projectId);
      store.completeOutbox(entry.seq);
      pushed += 1;
    } catch (error) {
      if (roundStopper(error)) {
        store.failOutbox(entry.seq, messageOf(error));
        throw error;
      }
      if (error instanceof ApiError && (error.status === 404 || error.status === 400 || error.status === 403)) {
        // Gone, or never to be taken: the op is dropped, and the reason stays on
        // the project. A missing project is settled by the pull (`hidden`).
        store.completeOutbox(entry.seq);
        if (link) store.updateLink(link.workspaceId, { lastError: messageOf(error) });
        continue;
      }
      store.failOutbox(entry.seq, messageOf(error));
      blocked.add(entry.projectId);
    }
  }
  return pushed;
}

async function pushOne(
  config: ServerConfig,
  platform: ProjectSyncPlatform,
  client: IntakeClient,
  store: ProjectSyncStore,
  link: ProjectLink | null,
  op: ProjectSyncOp,
  projectId: string,
): Promise<void> {
  if (op.kind === "stop") {
    await platform.deleteProject(client, projectId).catch((error: unknown) => {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    });
    return;
  }
  // Sync was turned off again before this went out: nothing to say.
  if (!link) return;
  switch (op.kind) {
    case "create": {
      const workspace = workspaceOf(config, link.workspaceId);
      if (!workspace) return;
      // The project's folders on network drives and in cloud services go up as references with it (legacy layout).
      if (!await layoutTwo(workspace)) await shareProjectFolders(workspace).catch(() => false);
      const details = await readProjectDetails(workspace.path);
      const folders = details.layout === 2 ? null : joinProjectRemote(details.remote, details.sharedFolders);
      const layout: RemoteProjectCreate["layout"] = details.layout;
      const remote = await platform.createProject(client, {
        ...(layout ? { layout } : {}),
        id: link.projectId,
        name: nameOf(workspace),
        fields: link.settings.scope.metadata ? details.fields : [],
        ...(link.settings.scope.metadata ? { personalizationPrompt: details.personalizationPrompt ?? "" } : {}),
        ...(folders ? { remote: folders } : {}),
        scope: { ...link.settings.scope, calendar: link.settings.scope.calendar !== false },
        ...sharingOf(link.settings),
      });
      if (folders && remote.remote === null) {
        const repaired = await platform.patchProject(client, link.projectId, { remote: folders });
        if (!repaired.project?.remote) throw new ApiError(503, "project_remote_upgrade_required", "The team service needs an update before folder mappings can sync.");
      }
      if (folders && remote.remote === undefined) throw new ApiError(503, "project_remote_upgrade_required", "The team service needs an update before folder mappings can sync.");
      if (link.settings.scope.metadata && details.personalizationPrompt && remote.personalizationPrompt == null) {
        await pushPersonalization(platform, client, link.projectId, details.personalizationPrompt);
      }
      store.updateLink(link.workspaceId, {
        confirmed: true,
        ownerUserId: remote.ownerUserId,
        role: remote.role,
        remoteUpdatedAt: remote.updatedAt,
        lastError: null,
      });
      // Each connection on its own: one the firm refuses does not keep the others back.
      for (const folder of details.folders ?? []) {
        if (folder.shared) await pushConnection(config, platform, client, link, folder.id).catch((error: unknown) => {
          if (roundStopper(error)) throw error;
          store.enqueue(link.projectId, { kind: "connection", id: folder.id });
        });
      }
      return;
    }
    case "connection":
      await pushConnection(config, platform, client, link, op.id);
      return;
    case "connection-removed":
      await platform.connections.delete(client, projectId, op.id);
      return;
    case "remote": {
      const result = await platform.patchProject(client, projectId, { remote: op.remote, changedAt: op.changedAt });
      if (result.project && result.project.remote == null) throw new ApiError(503, "project_remote_upgrade_required", "The team service needs an update before folder mappings can sync.");
      return;
    }
    case "rename":
      await platform.patchProject(client, projectId, { name: op.name, changedAt: op.changedAt });
      return;
    case "personalization":
      if (link.settings.scope.metadata) await pushPersonalization(platform, client, projectId, op.prompt, op.changedAt);
      return;
    case "fields":
      await platform.patchProject(client, projectId, {
        fieldChanges: op.changes,
        ...(op.order === null ? {} : { fieldOrder: op.order }),
        changedAt: op.changedAt,
      });
      return;
    case "settings":
      // What it syncs is the owner's alone; who has it goes only when it changed.
      await platform.patchProject(client, projectId, {
        ...(op.sharing === false ? {} : sharingOf(op.settings)),
        ...(link.role === "owner" ? { scope: op.settings.scope } : {}),
      });
      return;
  }
}

/**
 * A shared connection goes to the firm as it is now, at its place in the
 * list. Gone or shared no more meanwhile, nothing goes: its own change
 * follows. Refused (not this member's to share), it stays on this computer.
 */
/**
 * This computer's own folders that a synced project shares from a drive or a
 * sync app carry its marker, for colleagues' computers to know them by
 * (shared-folders.ts); written once, also into folders shared before markers.
 * Best effort: a folder that takes none is found by where it is.
 */
async function markSharedFolders(config: ServerConfig, link: ProjectLink): Promise<void> {
  const workspace = config.workspaces.find((entry) => entry.id === link.workspaceId);
  const details = workspace ? await readProjectDetails(workspace.path).catch(() => null) : null;
  for (const folder of details?.layout === 2 ? details.folders ?? [] : []) {
    if (folder.kind !== "local" || !folder.shared || !folder.path || !await folderAvailable(folder.path)) continue;
    await markSharedFolder(folder.path, folder.id).catch((error: unknown) =>
      console.warn("[project-sync] A shared folder could not be marked; colleagues find it by where it is.", error instanceof Error ? error.message : error));
  }
}

async function pushConnection(config: ServerConfig, platform: ProjectSyncPlatform, client: IntakeClient, link: ProjectLink, id: string): Promise<void> {
  const workspace = workspaceOf(config, link.workspaceId);
  const folders = workspace ? (await readProjectDetails(workspace.path)).folders ?? [] : [];
  const position = folders.findIndex((folder) => folder.id === id);
  const folder = folders[position];
  if (!workspace || !folder?.shared) return;
  // A folder on a network drive or in a sync app goes as where it is, never its files: colleagues open it there.
  const reference = folder.kind === "local" && folder.path ? await driveReference(folder.path, id, position === 0) : undefined;
  const connection: RemoteProjectConnection | undefined = folder.kind !== "local"
    ? { id, position, kind: folder.kind, name: folder.name, folderId: folder.folderId ?? null, remote: folder.remote ?? null }
    : reference ? { id, position, kind: "cloud", name: folder.name, folderId: null, remote: toRemoteFolder(reference) } : undefined;
  if (!connection) return;
  try {
    await platform.connections.put(client, link.projectId, connection);
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 403)) throw error;
    await updateProjectFolders(workspace.path, (current) => current.map((entry) => entry.id === id ? { ...entry, shared: false } : entry));
  }
}

/**
 * The connections the firm has for a layout 2 project: this computer's
 * folders, plus those shared with the project, without those taken off here.
 * A connection shared no more leaves; its own folders stay where they are.
 */
async function pullConnections(config: ServerConfig, platform: ProjectSyncPlatform, client: IntakeClient, store: ProjectSyncStore, link: ProjectLink, workspace: WorkspaceInfo): Promise<void> {
  if (store.pendingOps(link.projectId).some((op) => op.kind === "connection" || op.kind === "connection-removed" || op.kind === "create")) return;
  const details = await readProjectDetails(workspace.path);
  const removed = new Set(details.removedSharedFolders ?? []);
  const firm = (await platform.connections.list(client, link.projectId)).sort((a, b) => a.position - b.position).flatMap((connection): ProjectFolder[] =>
    removed.has(connection.id) ? [] : [{ id: connection.id, kind: connection.kind, name: connection.name, ...(connection.folderId ? { folderId: connection.folderId } : {}), ...(connection.remote ? { remote: connection.remote } : {}), shared: true }]);
  const current = details.folders ?? [];
  const next = [
    ...current.flatMap((folder) => {
      if (!folder.shared) return [folder];
      const theirs = firm.find((entry) => entry.id === folder.id);
      // This computer's own folder on a drive stays as it is here; no longer at the firm, it is shared no more.
      if (folder.kind === "local") return [theirs ? folder : { ...folder, shared: false }];
      return theirs ? [{ ...theirs, ...(folder.path ? { path: folder.path } : {}) }] : [];
    }),
    ...firm.filter((entry) => !current.some((folder) => folder.id === entry.id)),
  ];
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  await updateProjectFolders(workspace.path, () => next);
  await connectionsChanged(config, workspace);
}

async function pushPersonalization(platform: ProjectSyncPlatform, client: IntakeClient, projectId: string, prompt: string, changedAt?: string): Promise<void> {
  const result = await platform.patchProject(client, projectId, { personalizationPrompt: prompt, changedAt });
  if (result.project && (result.project.personalizationPrompt === undefined || (result.project.scope.metadata && result.project.personalizationPrompt === null))) {
    throw new ApiError(503, "project_personalization_upgrade_required", "The team service needs an update before project instructions can sync.");
  }
}

// --- Pull ------------------------------------------------------------------------

/** A registered local project whose folder already carries this firm project's id. */
async function registeredCopy(config: ServerConfig, store: ProjectSyncStore, projectId: string, sharedFolder?: string, owner = false): Promise<WorkspaceInfo | null> {
  for (const workspace of config.workspaces) {
    if (store.linkByWorkspace(workspace.id)) continue;
    const details = await readProjectDetails(workspace.path).catch(() => null);
    // Also the owner's own project of this id that is not at the firm yet (a colleague opened its record first).
    if (details?.syncProjectId === projectId || (owner && details?.projectId === projectId)) return workspace;
    // One of the member's own projects already is the project's shared folder.
    if (sharedFolder && resolve(workspaceContentPath(workspace)) === resolve(sharedFolder)) return workspace;
  }
  return null;
}

/** A folder in the projects folder that already is this project: left by an interrupted arrival, or a reinstall. */
async function unregisteredCopy(config: ServerConfig, root: string, projectId: string): Promise<string | null> {
  const registered = new Set(await Promise.all(config.workspaces.map(workspace => canonicalFilePath(workspace.path))));
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const path = await canonicalFilePath(join(root, entry.name));
    if (registered.has(path)) continue;
    const details = await readProjectDetails(path).catch(() => null);
    if (details?.syncProjectId === projectId) return path;
  }
  return null;
}

/** Take the firm's details, keeping each one with a change here still on its way up. */
async function applyRemoteDetails(config: ServerConfig, store: ProjectSyncStore, link: ProjectLink, workspace: WorkspaceInfo, remote: RemoteProject): Promise<void> {
  const pending = store.pendingOps(link.projectId);
  const dirty = new Set(pending.flatMap((op) => (op.kind === "fields" ? op.changes.map((change) => change.id) : [])));
  const orderDirty = pending.some((op) => op.kind === "fields" && op.order !== null);
  const current = await readProjectDetails(workspace.path);
  const local = new Map(current.fields.map((field) => [field.id, field]));
  const merged = remote.fields.flatMap((field) => {
    if (!dirty.has(field.id)) return [field];
    const mine = local.get(field.id);
    return mine ? [mine] : [];
  });
  for (const field of current.fields) {
    if (dirty.has(field.id) && !merged.some((entry) => entry.id === field.id)) merged.push(field);
  }
  const ordered = orderDirty
    ? [...merged].sort((a, b) => {
        const indexOf = (id: string) => current.fields.findIndex((field) => field.id === id);
        return indexOf(a.id) - indexOf(b.id);
      })
    : merged;
  const updated = JSON.stringify(ordered) === JSON.stringify(current.fields) ? current
    : await updateProjectDetails(workspace.path, { revision: current.revision, fields: ordered });
  if (pending.some((op) => op.kind === "personalization")) return;
  if (remote.personalizationPrompt === null && updated.personalizationPrompt) {
    // Existing shared projects gain instructions without erasing a saved local prompt.
    await noteProjectPersonalizationSaved(config, workspace.id, "", updated.personalizationPrompt);
  } else if (typeof remote.personalizationPrompt === "string" && remote.personalizationPrompt !== (updated.personalizationPrompt ?? "")) {
    await updateProjectPersonalization(workspace.path, { revision: updated.revision, customInstructions: remote.personalizationPrompt });
  }
}

/**
 * The firm's details, then the project's record brought to them: what an older
 * LegalWork version wrote to the firm's `projects.fields` goes into the record,
 * and what the record has goes back (docs/project-sync.md, "Project records").
 */
async function applyRemoteProjectDetails(config: ServerConfig, store: ProjectSyncStore, link: ProjectLink, workspace: WorkspaceInfo, remote: RemoteProject): Promise<void> {
  await applyRemoteDetails(config, store, link, workspace, remote);
  await syncProjectRecord(config, workspace).catch(() => undefined);
}

/**
 * A project of the firm this machine does not have yet. It is recognised in a
 * folder that already carries its id before a new folder is made for it, so
 * an interrupted arrival or a reinstall never leaves two copies of one Akte.
 * One of the member's own projects that carries it (the same folder on a
 * shared drive, say) is never taken over unasked: the member decides to use
 * it as their copy or keep the two apart, and until then nothing arrives.
 * A layout 2 project arrives as a record: its connections come with the
 * round's sync of its notes and reviews, its folders never go anywhere.
 */
async function arrive(config: ServerConfig, store: ProjectSyncStore, orgId: string, remote: RemoteProject): Promise<boolean> {
  // The project's folder on a network drive or in a cloud service, when this computer has it too.
  const shared = remote.remote && remote.layout !== 2 ? await findSharedProjectFolder(remote.remote).catch(() => undefined) : undefined;
  let registered = await registeredCopy(config, store, remote.id, shared, remote.role === "owner");
  if (registered && remote.role !== "owner") {
    if (store.isRemoved(remote.id)) return false;
    const offer = store.offer(remote.id);
    if (offer?.decision === "separate") registered = null;
    else if (offer?.decision !== "use") {
      if (!offer) {
        store.saveOffer({ projectId: remote.id, workspaceId: registered.id, orgId, name: remote.name, ownerUserId: remote.ownerUserId });
        workspacesChanged(config);
      }
      return false;
    }
  }
  if (!registered && store.isRemoved(remote.id)) return false;
  // Shared with everyone from a folder on a drive: whoever can open the folder gets the project, so it waits until this computer can.
  if (!registered && !shared && byFolderAccess(remote)) {
    store.saveWaiting(orgId, remote);
    return false;
  }
  store.dropWaiting(remote.id);
  let workspace = registered;
  // A folder the user brought stays theirs whoever owns the project, and so
  // does the owner's own; a copy sync made (now, or in a round that was
  // interrupted) is one it may take away again.
  let origin: ProjectLink["origin"] = registered || remote.role === "owner" ? "local" : "remote";
  // The copy is made on the shared folder, unless the member kept it apart from their own project there.
  if (!workspace && shared && store.offer(remote.id)?.decision !== "separate" && !(await unregisteredCopy(config, config.projectsDirectory || defaultProjectRoot(), remote.id))) {
    workspace = await registerLocalProject(config, { folderPath: shared, name: remote.name, preset: "starter", position: "last" })
      .then((registration) => registration.workspace, () => null);
    // The drive's or the service's folder, never sync's to delete.
    if (workspace) {
      await setProjectSyncId(workspace.path, remote.id);
      origin = "local";
    }
  }
  if (!workspace) {
    const root = config.projectsDirectory || defaultProjectRoot();
    const existing = await unregisteredCopy(config, root, remote.id);
    const folder = existing ? { folderPath: existing, ...(config.projectsDirectory ? { id: basename(existing) } : {}) } : await createLocalProjectFolder(config, remote.name);
    const folderPath = folder.folderPath;
    if (!existing) {
      await setProjectSyncId(config.projectsDirectory && folder.id ? projectHome(config, folder.id) : folderPath, remote.id);
      origin = "remote";
    }
    workspace = (await registerLocalProject(config, { ...folder, name: remote.name, preset: "starter", position: "last" })).workspace;
  }
  store.clearRemoved(remote.id);
  const link: ProjectLink = {
    workspaceId: workspace.id,
    projectId: remote.id,
    orgId,
    origin,
    role: remote.role,
    ownerUserId: remote.ownerUserId,
    settings: remoteSettings(remote),
    confirmed: true,
    remoteUpdatedAt: remote.updatedAt,
    filesReconciledAt: null,
    state: "active",
    allowDeletions: false,
    lastSyncAt: null,
    lastError: null,
    report: null,
  };
  store.saveLink(link);
  // The member's own folder used as their copy: from now on it is this project, with its id.
  if (registered) await ensureProjectId(workspace.path, remote.id);
  if (remote.layout === 2) await updateProjectFolders(workspace.path, (folders) => folders);
  // A layout 2 copy is its own folder only: that is what sync made, and may take away again.
  if (origin === "remote") store.ownCopy(workspace.id, remote.id, await canonicalFilePath(remote.layout === 2 ? workspace.path : workspaceContentPath(workspace)));
  if (remote.scope.metadata) await applyRemoteProjectDetails(config, store, link, workspace, remote);
  if (remote.remote && remote.layout !== 2) await applyRemoteFolders(workspace, remote.remote);
  return true;
}

/** A colleague's project shared with the whole firm whose own folder is on a network drive or in a cloud service. */
function byFolderAccess(remote: RemoteProject): boolean {
  return remote.role !== "owner" && remote.access === "org" && Boolean(remote.remote && splitProjectRemote(remote.remote).shared.some((folder) => folder.main));
}

/** The firm's folder references: storage links become the project's remote folders, network and cloud folders its shared folders. */
async function applyRemoteFolders(workspace: WorkspaceInfo, folders: NonNullable<RemoteProject["remote"]>): Promise<void> {
  const current = await readProjectDetails(workspace.path);
  const { remote, shared } = splitProjectRemote(folders);
  // Shared folders alone leave a project without storage links as it was.
  const unchanged = current.remote ? JSON.stringify(current.remote) === JSON.stringify(remote) : !remote.folders.length && remote.initialization === "none";
  if (!unchanged) await updateProjectRemote(workspace.path, remote, current.revision);
  if (JSON.stringify(current.sharedFolders ?? []) !== JSON.stringify(shared)) await updateProjectSharedFolders(workspace.path, () => shared);
}

async function applyRemote(config: ServerConfig, store: ProjectSyncStore, link: ProjectLink, remote: RemoteProject): Promise<void> {
  const pending = store.pendingOps(link.projectId);
  const settings = pending.some((op) => op.kind === "settings")
    ? link.settings
    : remoteSettings(remote);
  if (link.state === "revoked") {
    // Given access again after a while without it (its owner may have stopped
    // syncing it, which empties the firm's copy): what both sides last agreed
    // on no longer holds, so nothing missing at the firm counts as deleted there.
    store.clearFileBase(link.projectId);
    store.clearReviewBase(link.projectId);
    store.remoteIndex(link.projectId).clear();
  }
  store.updateLink(link.workspaceId, {
    role: remote.role,
    ownerUserId: remote.ownerUserId,
    settings,
    confirmed: true,
    remoteUpdatedAt: remote.updatedAt,
    // Given access again while a copy was held back: it syncs again, and the
    // changes made here meanwhile go up with the next reconcile.
    state: "active",
  });
  const workspace = workspaceOf(config, link.workspaceId);
  if (!workspace) return;
  if (!pending.some((op) => op.kind === "rename") && nameOf(workspace) !== remote.name) {
    await renameRegisteredWorkspace(config, workspace.id, remote.name);
    workspacesChanged(config);
  }
  if (remote.remote && remote.layout !== 2 && !pending.some((op) => op.kind === "remote") && await folderAvailable(workspace.path)) {
    await applyRemoteFolders(workspace, remote.remote);
  }
  if (settings.scope.metadata && (await folderAvailable(workspace.path))) {
    await applyRemoteProjectDetails(config, store, { ...link, settings }, workspace, remote);
  }
}

/** Where the files that sync are: a layout 2 project's notes, or a legacy project's whole folder. */
function filesRoot(workspace: WorkspaceInfo, items: boolean): string {
  return items ? join(workspace.path, "Notes") : resolve(workspaceContentPath(workspace));
}

/** Files here that differ from what both sides last agreed on, without reading their content. */
async function localChanges(config: ServerConfig, store: ProjectSyncStore, link: ProjectLink, root: string): Promise<{ pending: number; available: boolean }> {
  const workspace = workspaceOf(config, link.workspaceId);
  const stateRoot = workspace?.path || root;
  const items = workspace ? await layoutTwo(workspace) !== null : false;
  root = workspace ? filesRoot(workspace, items) : root;
  const supportAvailable = await folderAvailable(stateRoot);
  const pending = store.pendingOps(link.projectId).length
    + (supportAvailable && !items && link.settings.scope.reviews ? await pendingReviewChanges(stateRoot, store.reviewBase(link.projectId)) : 0);
  const owned = store.ownedCopy(link.workspaceId);
  // After a successful content deletion, missing files are the completed cleanup
  // phase, not an offline drive. Retain any newly queued support changes.
  if (link.origin === "remote" && owned?.projectId === link.projectId && owned.contentRemoved) return { pending, available: true };
  if (!supportAvailable || (!items && !await folderAvailable(root))) return { pending, available: false };
  // A layout 2 project: what of its notes and reviews the firm lacks, and its own folder, which never syncs.
  if (items && workspace) {
    const own = (await readdir(join(workspace.path, "files"), { recursive: true, withFileTypes: true }).catch(() => [])).filter((entry) => entry.isFile() && !syncExcluded(entry.name)).length;
    return { pending: pending + await unsentItemChanges(config, workspace, link.orgId) + own, available: true };
  }
  const block = workspace ? await fileSharingBlock(workspace) : await isCloudFolder(root) ? "cloud_folder" : undefined;
  const scope = folderSettings(link.settings, block).scope;
  const base = store.fileBase(link.projectId).entries();
  const reviewed = block ? undefined : await reviewedDocuments(scope, stateRoot);
  const attached = block ? undefined : new Set((await calendarStore(config)).list(link.workspaceId).flatMap(item => item.attachmentPaths.map(fileKey)));
  const includes = (path: string) => scopeIncludes(scope, path, reviewed, attached);
  const seen = new Set<string>();
  let changed = 0;
  const folders = [root];
  while (folders.length > 0) {
    const folder = folders.pop() ?? root;
    for (const item of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      if (syncExcluded(item.name)) continue;
      const abs = join(folder, item.name);
      if (item.isDirectory()) folders.push(abs);
      if (!item.isFile()) continue;
      const path = abs.slice(root.length + 1).split(sep).join("/").normalize("NFC");
      if (!includes(path)) continue;
      const key = fileKey(path);
      seen.add(key);
      const info = await stat(abs);
      const known = base.get(key);
      // A time that moved alone (a touch, another runtime's rounding) is no change: the content says.
      if (!known || known.size !== info.size || (known.mtimeMs !== info.mtimeMs && (await hashFile(abs)) !== known.sha256)) changed += 1;
    }
  }
  for (const key of base.keys()) if (!seen.has(key)) changed += 1;
  return { pending: changed + pending, available: true };
}

/** The project stays here as a local project: nothing about it syncs any more. */
async function keepAsLocal(config: ServerConfig, store: ProjectSyncStore, link: ProjectLink): Promise<void> {
  const workspace = workspaceOf(config, link.workspaceId);
  (await calendarStore(config)).keepAsOwn(link.workspaceId);
  // A member's own folder may be the owner's too (a shared drive): its id is not the member's to clear.
  const ownFolder = link.origin === "local" && link.role !== "owner";
  if (workspace && !ownFolder && (await folderAvailable(workspace.path))) await setProjectSyncId(workspace.path, null, link.role !== "owner");
  // A colleague's copy kept here is a project of its own now, with an id (and record) of its own.
  else if (workspace && ownFolder && (await folderAvailable(workspace.path))) await ensureProjectId(workspace.path, randomUUID());
  store.discardOutbox(link.projectId);
  store.removeLink(link.workspaceId);
  workspacesChanged(config);
}

/**
 * The copy this machine was given leaves it: the project, its folder, and its
 * tasks. A folder the member brought themselves is never deleted: it stays,
 * as their own local project.
 */
async function removeCopy(config: ServerConfig, store: ProjectSyncStore, link: ProjectLink): Promise<void> {
  if (link.origin === "local") await keepAsLocal(config, store, link);
  else await removeCopies(config, store, [link]);
}

/**
 * Copies leave together: every folder first, then the projects leave the list
 * in one step, so the engine's settings change once, not once per copy.
 */
async function removeCopies(config: ServerConfig, store: ProjectSyncStore, links: ProjectLink[], preserveUnowned = false, lap = (_step: string) => {}): Promise<void> {
  const removed: Array<{ link: ProjectLink; workspace: WorkspaceInfo | null }> = [];
  try {
    for (const link of links) removed.push({ link, workspace: await removeCopyFolder(config, store, link, preserveUnowned) });
  } finally {
    lap("project folders");
    const workspaces = removed.flatMap(({ workspace }) => workspace ? [workspace] : []);
    if (workspaces.length > 0) await unregisterWorkspaces(config, workspaces);
    // Legal storage folders no project here connects any more stop syncing.
    if (workspaces.length > 0) await refreshMirrorDemand(config).catch(() => undefined);
    lap("project list");
    for (const { link, workspace } of removed) {
      if (workspace) removedWorkspaces.set(keyOf(config), (removedWorkspaces.get(keyOf(config)) ?? new Set<string>()).add(workspace.id));
      store.discardOutbox(link.projectId);
      store.removeLink(link.workspaceId);
    }
    if (removed.length > 0) workspacesChanged(config);
  }
}

/** The copy's folder goes; its workspace, still listed, is returned. */
async function removeCopyFolder(config: ServerConfig, store: ProjectSyncStore, link: ProjectLink, preserveUnowned: boolean): Promise<WorkspaceInfo | null> {
  const workspace = workspaceOf(config, link.workspaceId);
  if (workspace && await layoutTwo(workspace)) {
    // A layout 2 copy is its own folder only; its connections' folders are never its to delete. It goes only when
    // sync made it and nothing in it is only here (files in its own folder, notes not synced yet); else it stays, as unowned folders do.
    const home = await canonicalFilePath(workspace.path);
    const owned = store.ownedCopy(workspace.id);
    const ours = owned?.projectId === link.projectId && owned.contentPath === home && home.startsWith(await canonicalFilePath(config.projectsDirectory || defaultProjectRoot()) + sep);
    const changes = await localChanges(config, store, link, workspace.path);
    if (ours && changes.available && changes.pending === 0) await rm(home, { recursive: true, force: true });
  } else if (workspace) {
    // Only a folder sync made itself is deleted; a folder the member brought is theirs.
    const root = await canonicalFilePath(config.projectsDirectory || defaultProjectRoot());
    const owned = await retainDownloadedCopyOwnership(config, workspace);
    // A completed content phase must not probe that drive again on retry.
    const content = owned?.contentRemoved ? resolve(workspaceContentPath(workspace)) : await canonicalFilePath(workspaceContentPath(workspace));
    const home = await canonicalFilePath(workspace.path);
    if (owned && (owned.projectId !== link.projectId || owned.contentPath !== content)) throw new ApiError(409, "project_copy_ownership", "The downloaded content folder no longer matches its saved ownership. Its files were preserved.");
    const local = home.startsWith(root + sep);
    const separate = content !== home && !content.startsWith(home + sep);
    // Sign-out may detach a legacy copy, but missing evidence never grants deletion.
    const preserve = preserveUnowned && separate && !owned;
    if (local && separate) {
      if (!owned && !preserve) throw new ApiError(409, "project_copy_ownership", "The original downloaded folder's ownership could not be verified. Its files and project were preserved.");
      if (owned && !owned.contentRemoved) {
        const actual = await realpath(content).catch(() => undefined);
        if (actual !== content || !(await stat(content).catch(() => null))?.isDirectory()) throw new ApiError(503, "project_copy_unavailable", "Reconnect the downloaded project folder before removing its local copy. Cleanup remains pending.");
        await rm(content, { recursive: true, force: true });
        store.markCopyContentRemoved(workspace.id);
      }
    }
    if (local && !preserve) {
      await rm(home, { recursive: true, force: true });
    }
  }
  return workspace;
}

/**
 * The firm no longer shows this project to the member: its owner stopped
 * syncing it, or took the member off it. The owner's own folder becomes a
 * local project again. A copy that came from the firm leaves this machine —
 * unless changes made here never reached the firm; then it waits for the
 * member to keep it as a local project or remove it.
 */
async function onHidden(config: ServerConfig, store: ProjectSyncStore, link: ProjectLink): Promise<boolean> {
  if (link.state === "revoked") return false;
  if (link.origin === "local") {
    await keepAsLocal(config, store, link);
    return true;
  }
  const workspace = workspaceOf(config, link.workspaceId);
  const changes = workspace ? await localChanges(config, store, link, workspace.path) : undefined;
  if (changes && (!changes.available || changes.pending > 0)) {
    store.updateLink(link.workspaceId, { state: "revoked" });
    workspacesChanged(config);
    return false;
  }
  await removeCopy(config, store, link);
  return true;
}

async function pullChanges(
  config: ServerConfig,
  platform: ProjectSyncPlatform,
  client: IntakeClient,
  store: ProjectSyncStore,
  orgId: string,
): Promise<{ pulled: number; arrived: number; removed: number }> {
  const since = store.pullCursor(orgId);
  let pageCursor: string | null = null;
  let newest: string | null = null;
  let pulled = 0;
  let arrived = 0;
  let removed = 0;
  const hidden = new Set<string>();
  const listed = new Set<string>();
  do {
    const page = await platform.listProjects(client, { updatedSince: since, cursor: pageCursor });
    for (const remote of page.projects) {
      listed.add(remote.id);
      const link = store.linkByProject(remote.id);
      if (link) await applyRemote(config, store, link, remote);
      else if (await arrive(config, store, orgId, remote)) arrived += 1;
      if (newest === null || remote.updatedAt > newest) newest = remote.updatedAt;
      pulled += 1;
    }
    for (const id of page.hidden) hidden.add(id);
    pageCursor = page.nextCursor;
  } while (pageCursor !== null);
  // Projects waiting for their folder: each round looks again whether this computer opens it now.
  for (const remote of store.waiting(orgId)) {
    if (hidden.has(remote.id)) store.dropWaiting(remote.id);
    else if (!listed.has(remote.id) && await arrive(config, store, orgId, remote)) arrived += 1;
  }
  for (const id of hidden) {
    const link = store.linkByProject(id);
    if (link && (await onHidden(config, store, link))) removed += 1;
    // Removed from this computer by the member: shared with them again later, it comes back.
    if (!link) store.clearRemoved(id);
    // No longer shared with them: nothing left to decide.
    if (store.offer(id)?.decision === null) {
      store.dropOffer(id);
      workspacesChanged(config);
    }
  }
  if (arrived > 0) workspacesChanged(config);
  store.setPullCursor(orgId, newest === null ? since : justBefore(newest));
  return { pulled, arrived, removed };
}

// --- Documents -----------------------------------------------------------------------

/**
 * Recordings linked to the project go into its `recordings/` folder once each
 * (audio and transcript, as the recorder exports them), and from there sync
 * like any document. A recorder that is not there (a server without the
 * desktop) has nothing to add.
 */
async function exportRecordings(config: ServerConfig, store: ProjectSyncStore, link: ProjectLink, root: string): Promise<void> {
  const recorder = config.recorder;
  if (!recorder?.listProjectRecordings || !recorder.exportProjectRecording) return;
  const exported = store.exportedRecordings(link.projectId);
  try {
    for (const recording of await recorder.listProjectRecordings(link.workspaceId)) {
      if (recording.status !== "complete" || exported.has(recording.id)) continue;
      if (await recorder.exportProjectRecording(link.workspaceId, recording.id, root)) {
        store.markRecordingExported(link.projectId, recording.id);
      }
    }
  } catch {
    // The documents still sync; the recording is copied on a later round.
  }
}

/**
 * A layout 2 project's recordings: the recorder's own, in step with a copy in
 * the project's folder (`recordings/<id>/`) that syncs with the firm's
 * project storage. The recorder hands over what is finished, takes in what
 * arrived, and lets go of what left elsewhere.
 */
async function syncRecordings(
  config: ServerConfig, platform: ProjectSyncPlatform, client: IntakeClient, store: ProjectSyncStore, link: ProjectLink,
  workspace: WorkspaceInfo, runner: { name: string | null }, uploadOnly: boolean,
): Promise<FileSyncResult | null> {
  const share = config.recorder?.shareProjectRecordings;
  if (!share) return null;
  const folder = join(workspace.path, "recordings");
  const inStep = async () => store.setSharedRecordings(link.projectId, await share(link.workspaceId, folder, [...store.exportedRecordings(link.projectId)], runner.name));
  await inStep();
  const result = await syncProjectFiles({
    root: workspace.path,
    remote: platform.storage(client, link.projectId, store.remoteIndex(link.projectId)),
    base: store.fileBase(recordingsBase(link.projectId)),
    includes: (path) => /^recordings\//i.test(path),
    reconcile: !uploadOnly,
    signal: client.signal,
    hash: (file) => hashInWorker(file.abs, client.signal),
    allowDeletions: link.allowDeletions,
    label: runner.name ?? "LegalWork",
    maxFileBytes: PROJECT_MAX_FILE_BYTES,
  });
  if (!uploadOnly) await inStep();
  return result;
}

async function syncDocuments(
  config: ServerConfig,
  platform: ProjectSyncPlatform,
  client: IntakeClient,
  store: ProjectSyncStore,
  link: ProjectLink,
  runner: { userId: string; name: string | null },
  uploadOnly = false,
  tracked = false,
): Promise<{ stale: boolean; waiting: boolean }> {
  const settled = { stale: false, waiting: false };
  const label = runner.name ?? "LegalWork";
  // A project leaves sync only when it is removed from the list (noteProjectRemoved),
  // never because a server with another project list does not know it.
  const workspace = workspaceOf(config, link.workspaceId);
  // A layout 2 project syncs its shared connections and its recordings; its notes and reviews are records (project-item-records.ts).
  const items = workspace ? await layoutTwo(workspace) !== null : false;
  if (!workspace || !(await folderAvailable(items ? workspace.path : workspaceContentPath(workspace)))) return settled;
  /** The firm no longer has it for us (the next pull says how: `hidden`), or its server no longer offers the batch protocol (the next round asks again). */
  const failed = (error: unknown) => {
    if (roundStopper(error)) throw error;
    if (error instanceof ApiError && error.status === 404) {
      store.updateLink(link.workspaceId, { filesReconciledAt: null, lastError: messageOf(error) });
      settled.stale = true;
      return settled;
    }
    store.updateLink(link.workspaceId, { lastError: messageOf(error) });
    return settled;
  };
  if (items) {
    try {
      if (!uploadOnly) await pullConnections(config, platform, client, store, link, workspace);
      // Its recordings go as its own, through the firm's project storage: never through a folder.
      const recordings = link.settings.scope.recordings ? await syncRecordings(config, platform, client, store, link, workspace, runner, uploadOnly) : null;
      for (const conflict of recordings?.conflicts ?? []) store.addConflict(link.projectId, conflict.path, conflict.copyPath);
      if (recordings && recordings.downloaded + recordings.removedLocal + recordings.conflicts.length > 0) contentChanged(config, link.workspaceId);
      settled.stale = Boolean(recordings && (recordings.stale || recordings.conflicts.length > 0));
      settled.waiting = recordings?.waiting ?? false;
      store.updateLink(link.workspaceId, {
        allowDeletions: recordings && recordings.heldDeletions > 0 ? link.allowDeletions : false,
        lastSyncAt: Date.now(),
        lastError: null,
        report: { pending: recordings?.pending ?? 0, skipped: recordings?.skipped.map(({ path, reason }) => ({ path, reason })) ?? [], heldDeletions: recordings?.heldDeletions ?? 0 },
      });
    } catch (error) {
      return failed(error);
    }
    return settled;
  }
  const block = await fileSharingBlock(workspace);
  const scope = folderSettings(link.settings, block).scope;
  if (!scope.documents && !scope.notes && !scope.recordings && !scope.reviews && scope.calendar === false) {
    store.updateLink(link.workspaceId, { lastSyncAt: Date.now(), lastError: null, report: null });
    return settled;
  }
  const reconcile = !uploadOnly && (link.filesReconciledAt === null || link.filesReconciledAt !== link.remoteUpdatedAt);
  if (scope.recordings) await exportRecordings(config, store, link, workspaceContentPath(workspace));
  if (!scope.reviews) store.clearReviewBase(link.projectId);
  let rewound = false;
  const index: RemoteFileIndex = { ...store.remoteIndex(link.projectId), rewound: () => { rewound = true; } };
  // One listing for the round: its reviews and its documents.
  const remote = platform.storage(client, link.projectId, index);
  try {
    if (reconcile && remote.listFiles) {
      // Listed first: if the firm's server went back in time (an older backup restored), what both
      // sides agreed before no longer holds there. Forgotten, its older versions become conflicts
      // beside the newer ones here, never downloads over them or deletions.
      await remote.listFiles("");
      if (rewound) {
        store.clearFileBase(link.projectId);
        store.clearReviewBase(link.projectId);
        console.warn("[project-sync] The firm's server is behind this computer for a project; its files are compared afresh.");
      }
    }
    // Reviews first: with only reviews shared, they say which documents go with them.
    const reviews = scope.reviews
      ? await syncProjectReviews({
          root: workspace.path,
          remote,
          base: store.reviewBase(link.projectId),
          reconcile,
          signal: client.signal,
          runningHere: (id) => reviewRunActive(workspace.path, id),
          runner,
        })
      : null;
    // Reviews and calendar attachments must not re-enable document copying.
    const reviewed = block ? undefined : await reviewedDocuments(scope, workspace.path);
    const attached = block ? undefined : new Set((await calendarStore(config)).list(link.workspaceId).flatMap(item => item.attachmentPaths.map(fileKey)));
    const root = resolve(workspaceContentPath(workspace));
    const tree = localTree(config, link, workspace, root);
    const quietKey = `${keyOf(config)}\n${link.workspaceId}`;
    const seen = () => JSON.stringify([tree.version, link.settings, link.filesReconciledAt, link.allowDeletions, scope, reviewed && [...reviewed].sort(), attached && [...attached].sort()]);
    const reviewsIdle = reviews === null || (reviews.uploaded + reviews.downloaded + reviews.removedLocal + reviews.removedRemote === 0 && !reviews.stale && reviews.pending === 0);
    if (tracked && !reconcile && reviewsIdle && quiet.get(quietKey) === seen()) {
      store.updateLink(link.workspaceId, { lastSyncAt: Date.now() });
      return settled;
    }
    const files = await syncProjectFiles({
      enabled: block === undefined || scope.notes || scope.recordings,
      batch: platform.batch ? await platform.batch(client, link.projectId) : null,
      localFiles: () => tree.entries(!tracked),
      hash: async (file: LocalEntry) => {
        const sha256 = tree.knownHash(file) ?? (await hashInWorker(file.abs, client.signal));
        tree.rememberHash(file, sha256);
        return sha256;
      },
      onWrite: (path: string, after: { size: number; mtimeMs: number } | null) => tree.wrote(path, after),
      settleMs: SETTLE_MS,
      root,
      stateRoot: workspace.path,
      remote,
      base: store.fileBase(link.projectId),
      includes: (path) => scopeIncludes(scope, path, reviewed, attached),
      reconcile,
      signal: client.signal,
      allowDeletions: link.allowDeletions,
      label,
      maxFileBytes: PROJECT_MAX_FILE_BYTES,
    });
    for (const conflict of files.conflicts) store.addConflict(link.projectId, conflict.path, conflict.copyPath);
    if (files.downloaded + files.removedLocal + files.conflicts.length + (reviews ? reviews.downloaded + reviews.removedLocal : 0) > 0) contentChanged(config, link.workspaceId);
    const moved = (result: { uploaded: number; downloaded: number; removedLocal: number; removedRemote: number } | null) =>
      result !== null && result.uploaded + result.downloaded + result.removedLocal + result.removedRemote > 0;
    const stale = files.stale || (reviews?.stale ?? false);
    // Refused as stale (someone wrote first) or left in conflict: a reconcile settles it now, not at the next timer.
    settled.stale = stale || files.conflicts.length > 0;
    settled.waiting = files.waiting;
    const nothingLeft = !settled.stale && !settled.waiting && files.pending === 0 && files.heldDeletions === 0 && reviewsIdle;
    // The firm had something the kept listing did not: list it whole next time.
    if (stale) index.clear();
    store.updateLink(link.workspaceId, {
      // Our own uploads move the project's time: the next round reconciles once more.
      filesReconciledAt: block || stale ? null : reconcile ? link.remoteUpdatedAt : link.filesReconciledAt,
      allowDeletions: files.heldDeletions > 0 ? link.allowDeletions : false,
      lastSyncAt: Date.now(),
      lastError: null,
      report: {
        pending: files.pending + (reviews?.pending ?? 0),
        skipped: files.skipped.map(({ path, reason }) => ({ path, reason })),
        heldDeletions: files.heldDeletions,
      },
    });
    if (moved(reviews)) scheduleProjectSync(config);
    const after = store.linkByWorkspace(link.workspaceId);
    if (nothingLeft && after) quiet.set(quietKey, JSON.stringify([tree.version, after.settings, after.filesReconciledAt, after.allowDeletions, scope, reviewed && [...reviewed].sort(), attached && [...attached].sort()]));
    else quiet.delete(quietKey);
  } catch (error) {
    return failed(error);
  }
  return settled;
}

/** Sync changed a project's files here: the app reloads what shows them. */
function contentChanged(config: ServerConfig, workspaceId: string): void {
  const counts = contentRevisions.get(keyOf(config)) ?? new Map<string, number>();
  counts.set(workspaceId, (counts.get(workspaceId) ?? 0) + 1);
  contentRevisions.set(keyOf(config), counts);
}

/** A pass of a layout 2 project's notes and reviews changed them here (project-item-records.ts), or what it reports: the app hears of it now. */
export function noteProjectItemsSynced(config: ServerConfig, workspaceId: string, changedHere: boolean): void {
  if (changedHere) contentChanged(config, workspaceId);
  announceSyncChange(config, "projects");
}

/** The project's folder as change tracking knows it, with its watcher running before it is read. */
function localTree(config: ServerConfig, link: ProjectLink, workspace: WorkspaceInfo, root: string): LocalTree {
  const key = keyOf(config);
  const projects = trees.get(key) ?? new Map<string, LocalTree>();
  trees.set(key, projects);
  let tree = projects.get(link.workspaceId);
  if (tree?.root !== root) {
    tree = new LocalTree(root);
    projects.set(link.workspaceId, tree);
  }
  const current = watchers.get(key) ?? new Map<string, FSWatcher>();
  watchers.set(key, current);
  if (!current.has(link.workspaceId)) watchFolder(config, current, link.workspaceId, workspaceContentPath(workspace));
  return tree;
}

// --- Rounds --------------------------------------------------------------------------

/** One full round, now. Concurrent callers share the round in flight. */
export function runProjectSync(
  config: ServerConfig,
  options: { platform?: ProjectSyncPlatform; uploadOnly?: boolean; push?: boolean; tracked?: boolean; only?: ReadonlySet<string>; changed?: boolean } = {},
): Promise<ProjectSyncResult> {
  const key = keyOf(config);
  const inFlight = rounds.get(key);
  if (isSigningOut(config) && !options.uploadOnly) return inFlight?.promise ?? Promise.resolve({ ran: false, pushed: 0, pulled: 0, arrived: 0, removed: 0, error: null });
  if (inFlight) {
    if (options.uploadOnly && !inFlight.uploadOnly) {
      inFlight.controller.abort();
      return inFlight.promise.then(() => runProjectSync(config, options));
    }
    return inFlight.promise;
  }
  // This round handles the pending changes; its old timer must not start another round later.
  const pending = pendingRounds.get(key);
  if (pending) clearTimeout(pending);
  pendingRounds.delete(key);
  const controller = new AbortController(), uploadOnly = options.uploadOnly === true;
  const signal = AbortSignal.any([controller.signal, uploadOnly ? syncUploadSignal(config) : syncDownloadSignal(config)]);
  const round = runRound(config, options.platform ?? REAL_PLATFORM, uploadOnly, signal, options.push === true, options.tracked === true, options.only, options.changed === true).finally(() => {
    if (rounds.get(key)?.promise === round) rounds.delete(key);
    const again = roundsAgain.get(key);
    roundsAgain.delete(key);
    if (again) scheduleProjectSync(config, 0, false, again, true);
    else if (again === null) scheduleProjectSync(config, 0);
  });
  rounds.set(key, { promise: round, controller, uploadOnly });
  return round;
}

/**
 * Another copy of the firm's data answers (an operator connected a new, possibly empty
 * database). Every project is compared with it afresh, so nothing missing there counts as
 * deleted here; the owner's computer shares each of its projects again under the same ID,
 * which brings its files back, and calendar items go to it again from every copy.
 */
async function refillNewDataset(config: ServerConfig, store: ProjectSyncStore, orgId: string): Promise<void> {
  const dataset = await newFirmDataset(config, "projects");
  if (dataset?.orgId !== orgId) return;
  for (const link of store.links(orgId)) {
    store.clearFileBase(link.projectId);
    store.clearReviewBase(link.projectId);
    store.remoteIndex(link.projectId).clear();
    store.updateLink(link.workspaceId, { filesReconciledAt: null });
    if (link.role === "owner" && link.state === "active" && link.confirmed && !store.pendingOps(link.projectId).some((op) => op.kind === "create"))
      store.enqueue(link.projectId, { kind: "create" });
  }
  store.setPullCursor(orgId, null);
  await acknowledgeFirmDataset(config, "projects", dataset);
  console.warn("[project-sync] The firm's server has another copy of the firm's data; projects are compared with it afresh and their owners share them again.");
}

/**
 * Legal storage's mirrors on this computer (legal-storage/mirrors.ts): kept
 * for the folders layout 2 projects connect, and each project's folders
 * settled where their mirrors are. A problem here leaves
 * the projects' own sync be.
 */
async function syncLegalStorage(config: ServerConfig): Promise<void> {
  try {
    // The mirrors sync on their own timer; a round keeps what they are for, and where projects find them.
    await refreshMirrorDemand(config);
    await settleProjects(config);
    await resumeCopies(config);
  } catch (error) {
    console.warn("[legal-storage] LegalStorage could not sync this round.", messageOf(error));
  }
}

/**
 * One round. `push`: only local changes go up (a folder change asked for
 * it): nothing is pulled, and documents are not compared with a listing.
 * `tracked`: a background round, which takes the folders as their watchers
 * reported them; any other round walks them. `only`: a retry, for these
 * projects (workspace IDs) and nothing that concerns the others. `changed`,
 * with `only`: a poke's round, which also takes the projects the firm's list
 * says changed since a round last went through them. The list is asked with
 * the member's own access, so the poke need not name a project.
 */
async function runRound(
  config: ServerConfig, platform: ProjectSyncPlatform, uploadOnly: boolean, signal: AbortSignal, push = false, tracked = false, only?: ReadonlySet<string>, changed = false,
): Promise<ProjectSyncResult> {
  await ensureFreshPlatformToken(config, { signal }).catch(() => null);
  const connection = await readEigenweltConnection(config);
  const orgId = connectedTaskOrgId(connection);
  const result: ProjectSyncResult = { ran: false, pushed: 0, pulled: 0, arrived: 0, removed: 0, error: null };
  if (orgId === null || signal.aborted) return result;
  result.ran = true;
  const key = keyOf(config);
  const store = await projectSyncStore(config);
  const followUp = { stale: false, waiting: false, links: new Set<string>() };
  const local = uploadOnly || push;
  const held = await syncHeld(config);
  try {
    const client: IntakeClient = { ...requireIntakeClient(connection), signal };
    addresses.set(key, client.platformURL);
    // A round outlives a token: each request asks for the current one, a 401 refreshes it once.
    client.renew = async (force) => {
      await ensureFreshPlatformToken(config, { force });
      const target = requireIntakeClient(await readEigenweltConnection(config));
      return target.platformURL === client.platformURL ? target.platformToken : null;
    };
    signal.throwIfAborted();
    if (!local && !held) await refillNewDataset(config, store, orgId);
    if (!local) for (const workspace of config.workspaces) await recordProject(config, workspace);
    if (!held) result.pushed = await pushOutbox(config, platform, client, store);
    if (!local && !held) {
      const pull = await pullChanges(config, platform, client, store, orgId);
      result.pulled = pull.pulled;
      result.arrived = pull.arrived;
      result.removed = pull.removed;
    }
    const runner = {
      userId: connection.account?.userId ?? "",
      name: connection.account?.userName?.trim() || connection.account?.userEmail?.trim() || null,
    };
    const moved = (link: ProjectLink) => walked.get(`${key}\n${link.workspaceId}`) !== link.remoteUpdatedAt;
    const scope = only && changed && !local
      ? new Set([...only, ...store.links(orgId).filter(moved).map((link) => link.workspaceId)])
      : only;
    for (const link of held ? [] : store.links(orgId)) {
      signal.throwIfAborted();
      if (link.state !== "active" || !link.confirmed) continue;
      if (scope && !scope.has(link.workspaceId)) continue;
      await markSharedFolders(config, link);
      const settled = await syncDocuments(config, platform, client, store, link, runner, local, tracked);
      followUp.stale ||= settled.stale;
      followUp.waiting ||= settled.waiting;
      if (settled.stale || settled.waiting) followUp.links.add(link.workspaceId);
      // Gone through as the firm's list had it: a poke's round leaves it alone until that moves.
      else if (!local && store.linkByWorkspace(link.workspaceId)?.lastError === null) walked.set(`${key}\n${link.workspaceId}`, link.remoteUpdatedAt);
    }
    signal.throwIfAborted();
    roundStates.set(key, { offline: false, error: null, at: Date.now() });
    if (!local && !only) wholeAt.set(key, Date.now());
  } catch (error) {
    result.error = messageOf(error);
    roundStates.set(key, { offline: unreachable(error), error: result.error, at: Date.now() });
    // Offline or busy: try again soon (backing off), so changes made meanwhile go as soon as the firm answers again.
    if (unreachable(error)) {
      followUp.stale = true;
      // Whatever the round was for is still to do.
      followUp.links = new Set(only);
    }
  }
  // Last, so the folders of projects that arrived this round are there already; also when the round failed.
  if (!local && !only && !signal.aborted) await syncLegalStorage(config);
  if (platform === REAL_PLATFORM && !local && !only && !signal.aborted) {
    try { await syncCalendarSubscriptions(config); }
    catch (error) { result.error ??= messageOf(error); }
  }
  if (!uploadOnly && !signal.aborted) {
    const layouts = new Map<string, boolean>();
    for (const workspace of config.workspaces) layouts.set(workspace.id, await layoutTwo(workspace) !== null);
    refreshWatchers(config, store.links(orgId), layouts);
  }
  if (!uploadOnly && !signal.aborted) {
    // Something was refused, is still being written, or the firm could not be reached: another round soon, backing off while that repeats.
    if (followUp.stale || followUp.waiting) {
      const count = retries.get(key) ?? 0;
      retries.set(key, count + 1);
      const delay = RETRY_DELAYS_MS[count];
      // No project named: the firm could not be reached in a whole round, which is tried again whole; a poke's round stays one.
      if (delay !== undefined) scheduleProjectSync(config, delay, !followUp.stale, followUp.links.size > 0 ? followUp.links : undefined, changed);
    } else retries.delete(key);
  }
  // What the round changed (states, files, conflicts) shows in the app now; a round that changed nothing says nothing.
  const seen = JSON.stringify([
    store.links(orgId).map((link) => [link.workspaceId, link.state, link.confirmed, link.role, link.lastError, link.report, link.settings, store.conflicts(link.projectId)]),
    roundStates.get(key)?.error ?? null,
    roundStates.get(key)?.offline ?? false,
    revisions.get(key) ?? 0,
    [...(contentRevisions.get(key) ?? [])],
    [...(removedWorkspaces.get(key) ?? [])],
  ]);
  if (announced.get(key) !== seen) {
    announced.set(key, seen);
    announceSyncChange(config, "projects");
  }
  return result;
}

/**
 * A round soon, coalescing a burst of changes into one. `push`: asked for by
 * local file changes only, so the round only pushes them; any other reason
 * pending makes it a whole round. `only`: a retry for these projects.
 * `changed`: the firm poked; the round takes the projects its list says
 * changed. Any other reason pending makes it a round for all of them.
 */
export function scheduleProjectSync(config: ServerConfig, delayMs: number = CHANGE_DEBOUNCE_MS, push = false, only?: ReadonlySet<string>, changed = false): void {
  const key = keyOf(config);
  const pending = pendingRounds.get(key);
  if (pending) clearTimeout(pending);
  pushOnly.set(key, push && (!pending || pushOnly.get(key) === true));
  // Nothing pending: this is the only reason. A round for all projects pending: it stays one.
  const others = pending ? retryOnly.get(key) : new Set<string>();
  if ((only || changed) && others) retryOnly.set(key, new Set([...others, ...only ?? []]));
  else retryOnly.delete(key);
  if (changed || (pending && changedToo.has(key))) changedToo.add(key);
  else changedToo.delete(key);
  const timer = setTimeout(() => {
    pendingRounds.delete(key);
    const pushing = pushOnly.get(key) === true;
    pushOnly.delete(key);
    const scope = retryOnly.get(key);
    retryOnly.delete(key);
    const byPoke = changedToo.delete(key);
    // The round running now may have read before this change or poke, or be
    // failing against an address the firm just left: it does not count.
    if (rounds.has(key)) {
      const before = roundsAgain.get(key);
      // A poke's round stays one, with what it retries; anything else is a round for all.
      roundsAgain.set(key, scope && byPoke && before !== null ? new Set([...before ?? [], ...scope]) : null);
      return;
    }
    void runProjectSync(config, { push: pushing, tracked: true, only: scope, changed: byPoke }).catch(() => undefined);
  // The firm said it is busy (429): no background round before the time it named.
  }, Math.max(delayMs, busyMs(key)));
  timer.unref?.();
  pendingRounds.set(key, timer);
}

/** Changes in a synced project's folder start a round soon, rather than waiting for the timer. */
function refreshWatchers(config: ServerConfig, links: ProjectLink[], layouts: Map<string, boolean>): void {
  const key = keyOf(config);
  const current = watchers.get(key) ?? new Map<string, FSWatcher>();
  watchers.set(key, current);
  const wanted = new Map<string, string>();
  for (const link of links) {
    const workspace = link.state === "active" ? workspaceOf(config, link.workspaceId) : null;
    // A layout 2 project's notes, reviews and recordings are in its own folder; its connections' mirrors watch themselves.
    if (workspace && layouts.get(workspace.id)) {
      wanted.set(link.workspaceId, workspace.path);
      layoutTwoWatched.add(`${key}\n${link.workspaceId}`);
    } else if (workspace) {
      wanted.set(link.workspaceId, workspaceContentPath(workspace));
      if (workspace.contentPath) wanted.set(`${link.workspaceId}:support`, workspace.path);
      layoutTwoWatched.delete(`${key}\n${link.workspaceId}`);
    }
  }
  for (const [workspaceId, watcher] of current) {
    if (wanted.has(workspaceId)) continue;
    watcher.close();
    current.delete(workspaceId);
    trees.get(key)?.delete(workspaceId);
  }
  for (const [workspaceId, path] of wanted) {
    if (!current.has(workspaceId)) watchFolder(config, current, workspaceId, path);
  }
}

/**
 * Watch one folder of a synced project (`id`: its workspace, or
 * `<workspace>:support`). A change starts a round that pushes it, unless it
 * is one sync made itself (a download, a move, a file put into the trash).
 */
function watchFolder(config: ServerConfig, current: Map<string, FSWatcher>, id: string, path: string): void {
  const key = keyOf(config);
  const tree = () => trees.get(key)?.get(id);
  try {
    const watcher = watch(path, { recursive: true }, (_event, name) => projectFolderChanged(config, id, name));
    watcher.on("error", () => {
      watcher.close();
      current.delete(id);
      tree()?.lost();
    });
    current.set(id, watcher);
    // Whatever changed before it watched is unknown to it.
    tree()?.lost();
  } catch {
    // Not watchable here (a network drive, say): the timer still covers it, and the folder is walked each round.
    tree()?.lost();
  }
}

/**
 * What changed in a watched folder of a synced project (`id`: its workspace,
 * or `<workspace>:support`; `name` relative to it, null when the system could
 * not say) starts a round that pushes it, unless sync made the change itself
 * (a download, a move, a file put into the trash). In a layout 2 project a
 * note or review starts a pass of its records instead (project-item-records.ts).
 */
export function projectFolderChanged(config: ServerConfig, id: string, name: string | null): void {
  const key = keyOf(config);
  const parts = name?.split(/[\\/]/) ?? [];
  if (layoutTwoWatched.has(`${key}\n${id}`)) {
    if (!name || parts[0] === "Notes" || parts.slice(0, 3).join("/") === ".opencode/legalwork/reviews") scheduleProjectItemSync(config);
    if (name && parts[0] !== "recordings") return;
  }
  const tree = trees.get(key)?.get(id);
  if (!name) {
    // The system could not say what changed (too many changes at once, say).
    tree?.lost();
    scheduleProjectSync(config, CHANGE_DEBOUNCE_MS, true);
    return;
  }
  // Sync's own bookkeeping and hidden files are not changes to carry; reviews are.
  if (parts[0] && !syncExcluded(parts[0])) {
    tree?.changed(name);
    if (!tree) scheduleProjectSync(config, CHANGE_DEBOUNCE_MS, true);
    else void tree.ownWrite(name).then((own) => { if (!own) scheduleProjectSync(config, CHANGE_DEBOUNCE_MS, true); });
  } else if (parts.slice(0, 3).join("/") === ".opencode/legalwork/reviews") scheduleProjectSync(config, REVIEW_DEBOUNCE_MS);
}

/** Rounds in the background while the server is up. Returns the stop function. */
export function startProjectSyncTimer(
  config: ServerConfig,
  intervalMs: number = TIMER_INTERVAL_MS,
  firstRoundDelayMs = 4_000,
): () => void {
  const key = keyOf(config);
  const timer = setInterval(() => {
    // Every layout 2 project's notes and reviews, linked or not: an edit no watcher saw (an agent's, a project not synced) goes too.
    void syncProjectItemRecords(config).catch(() => undefined);
    // While pokes come the timer is a safety net; a round that failed is tried again at the usual pace.
    const last = roundStates.get(key);
    // Counted from the last round through every project: a poke's round, or one that only pushed, is not one.
    if (poked.get(key) && last?.error === null && Date.now() - (wholeAt.get(key) ?? 0) < POKED_INTERVAL_MS) return;
    if (busyMs(key) > 0) return;
    void runProjectSync(config, { tracked: true }).catch(() => undefined);
  }, intervalMs);
  timer.unref?.();
  scheduleProjectSync(config, firstRoundDelayMs);
  // The mirrors projects here connect start with the server, whether or not a round gets through.
  void syncLegalStorage(config);
  return () => {
    clearInterval(timer);
    const pending = pendingRounds.get(key);
    if (pending) clearTimeout(pending);
    pendingRounds.delete(key);
    roundsAgain.delete(key);
    for (const watcher of watchers.get(key)?.values() ?? []) watcher.close();
    watchers.delete(key);
    for (const watched of layoutTwoWatched) if (watched.startsWith(`${key}\n`)) layoutTwoWatched.delete(watched);
    trees.delete(key);
    stopMirrors(config);
  };
}

// --- What the app sees and does ----------------------------------------------------

/**
 * The firm keeps no projects of this member now (`records.sync` off, or no
 * subscription): every project stays here as it is, nothing goes up or comes
 * down, and nothing counts as a sync problem. Turned on again, sync resumes.
 */
async function syncHeld(config: ServerConfig): Promise<boolean> {
  return (await recordSyncState(config, "projects")) !== "on";
}

async function connectedOrg(config: ServerConfig): Promise<{ orgId: string | null; userId: string | null }> {
  const connection = await readEigenweltConnection(config);
  return { orgId: connectedTaskOrgId(connection), userId: connection.account?.userId ?? null };
}

function stateOf(
  link: ProjectLink,
  available: boolean,
  connected: boolean,
  round: RoundState | undefined,
  pendingChanges: number,
  held: boolean,
): ProjectSyncState {
  if (link.state === "revoked") return "revoked";
  if (held) return "local";
  if (!available) return "unavailable";
  if (!connected || round?.offline) return "offline";
  if ((link.report?.heldDeletions ?? 0) > 0) return "paused";
  if (link.lastError !== null || (round?.error ?? null) !== null) return "error";
  if (pendingChanges > 0 || !link.confirmed || link.lastSyncAt === null) return "pending";
  return "synced";
}

export async function projectSyncStatus(config: ServerConfig, workspace: WorkspaceInfo): Promise<ProjectSyncStatus> {
  // A copy that just left the project has no folder left to look at.
  const fileSharingDisabledReason = await fileSharingBlock(workspace).catch(async (error: unknown) => {
    if (await folderAvailable(workspace.path)) throw error;
    return undefined;
  });
  const store = await projectSyncStore(config);
  const { orgId, userId } = await connectedOrg(config);
  const link = store.linkByWorkspace(workspace.id);
  if (!link || (orgId !== null && link.orgId !== orgId)) {
    const offer = orgId === null ? undefined : store.pendingOffers(orgId).find((entry) => entry.workspaceId === workspace.id);
    return {
      workspaceId: workspace.id,
      connected: orgId !== null,
      mode: "local",
      role: null,
      viewerUserId: userId,
      // Whoever turns sync on here owns the project.
      ownerUserId: userId,
      settings: folderSettings({ access: "members", memberIds: [], scope: DEFAULT_PROJECT_SCOPE }, fileSharingDisabledReason),
      fileSharingDisabledReason,
      state: offer ? "offered" : "local",
      lastSyncAt: null,
      error: null,
      pendingChanges: 0,
      conflicts: [],
      skipped: [],
      notesPaused: null,
      notesBlockedBy: null,
      pausedDeletions: 0,
      ownFolder: false,
      offer: offer ? { projectId: offer.projectId, name: offer.name, ownerUserId: offer.ownerUserId } : null,
    };
  }
  const round = roundStates.get(keyOf(config));
  const held = await syncHeld(config);
  const conflicts = store.conflicts(link.projectId);
  const available = await folderAvailable(workspaceContentPath(workspace));
  // A layout 2 project's notes and reviews: what the last pass of their records left (project-item-records.ts), and whether the firm can take them.
  const layout = await layoutTwo(workspace) !== null;
  const items = layout ? itemSyncReport(config, workspace.id) : { pending: 0, skipped: [] };
  const tasks = layout && orgId !== null ? await taskStore(config) : null;
  const notesBlock = tasks && orgId !== null ? tasks.firmBlock(orgId, "notes") : null;
  const notesPaused = !tasks || orgId === null ? null : notesBlock ? "blocked" : tasks.firmModel(orgId, "notes") === "without-tasks" ? "server_update" : null;
  // A copy held back no longer syncs, so no round reports on it: count what it is held for.
  const pendingChanges =
    link.state === "revoked"
      ? (await localChanges(config, store, link, workspace.path)).pending
      : store.pendingOps(link.projectId).length + (link.report?.pending ?? 0) + items.pending;
  return {
    workspaceId: workspace.id,
    connected: orgId !== null,
    mode: "synced",
    role: link.role,
    viewerUserId: userId,
    ownerUserId: link.ownerUserId,
    settings: folderSettings(link.settings, fileSharingDisabledReason),
    fileSharingDisabledReason,
    state: stateOf(link, available, orgId !== null, round, pendingChanges, held),
    lastSyncAt: link.lastSyncAt === null ? null : new Date(link.lastSyncAt).toISOString(),
    error: held ? null : link.lastError ?? round?.error ?? null,
    pendingChanges,
    conflicts,
    skipped: [...link.report?.skipped ?? [], ...items.skipped.map(({ path, reason, detail }): ProjectSyncSkipped => ({ path,
      reason: reason === "too_large" ? "item_too_large" : detail === ITEM_NOT_SHARED ? "not_shared" : detail === ITEM_NAME_TAKEN ? "name_taken" : reason }))],
    notesPaused,
    notesBlockedBy: notesBlock?.plural ?? null,
    pausedDeletions: link.report?.heldDeletions ?? 0,
    ownFolder: link.origin === "local" && link.role === "member",
    offer: null,
  };
}

export async function projectSyncOverview(config: ServerConfig): Promise<ProjectSyncOverview> {
  const store = await projectSyncStore(config);
  const { orgId } = await connectedOrg(config);
  const round = roundStates.get(keyOf(config));
  const held = await syncHeld(config);
  const states: Record<string, ProjectSyncState> = {};
  const roles: Record<string, "owner" | "member"> = {};
  const shared: Record<string, boolean> = {};
  for (const link of store.links(orgId ?? undefined)) {
    const workspace = workspaceOf(config, link.workspaceId);
    if (!workspace) continue;
    roles[link.workspaceId] = link.role;
    shared[link.workspaceId] = link.role === "member" || link.settings.access === "org" || link.settings.memberIds.length > 0;
    const pendingChanges = store.pendingOps(link.projectId).length + (link.report?.pending ?? 0);
    states[link.workspaceId] = stateOf(
      link,
      await folderAvailable(workspaceContentPath(workspace)),
      orgId !== null,
      round,
      pendingChanges,
      held,
    );
  }
  if (orgId !== null) {
    for (const offer of store.pendingOffers(orgId)) {
      if (workspaceOf(config, offer.workspaceId)) states[offer.workspaceId] = "offered";
    }
  }
  return {
    connected: orgId !== null,
    revision: revisions.get(keyOf(config)) ?? 0,
    states,
    roles,
    shared,
    contents: Object.fromEntries(contentRevisions.get(keyOf(config)) ?? []),
    removed: [...(removedWorkspaces.get(keyOf(config)) ?? [])],
  };
}

/**
 * A layout 2 project is a record at the firm from the start, its notes and
 * reviews items there: on this computer's firm, private to its owner until
 * they share it. Without a firm it waits here, and goes up once signed in.
 * One its owner stopped syncing stays here.
 */
export async function recordProject(config: ServerConfig, workspace: WorkspaceInfo, sharing: Omit<ProjectSyncSettings, "scope"> = { access: "members", memberIds: [] }): Promise<void> {
  const { orgId } = await connectedOrg(config);
  if (orgId === null || workspace.preset === "wiki" || workspace.preset === "main-assistant" || await syncHeld(config)) return;
  const store = await projectSyncStore(config);
  if (store.linkByWorkspace(workspace.id) || store.isStopped(workspace.id, orgId) || store.pendingOffers(orgId).some((offer) => offer.workspaceId === workspace.id) || !await layoutTwo(workspace)) return;
  await saveProjectSyncSettings(config, workspace, { ...sharing, scope: LAYOUT_TWO_SCOPE })
    .catch((error: unknown) => console.warn("[project-sync] A project could not be recorded at the firm yet.", messageOf(error)));
}

/** What a synced project syncs, and stopping it, are its owner's; a local one's are whoever has it. */
function requireOwner(link: ProjectLink | null): void {
  if (link && link.role !== "owner") {
    throw new ApiError(403, "project_sync_not_owner", "Only the project's owner can change what it syncs.");
  }
}

/** Who has the project with which role, as the firm takes it; roles only once known (firms from before send none). */
function sharingOf(settings: ProjectSyncSettings) {
  return {
    access: settings.access,
    memberIds: settings.memberIds,
    ...(settings.orgRole ? { orgRole: settings.orgRole } : {}),
    ...(settings.roles ? { members: settings.memberIds.map((userId) => ({ userId, role: settings.roles?.[userId] ?? "editor" as const })) } : {}),
  };
}

function sameSharing(a: ProjectSyncSettings, b: ProjectSyncSettings): boolean {
  return JSON.stringify(sharingOf({ ...a, memberIds: [...a.memberIds].sort() })) === JSON.stringify(sharingOf({ ...b, memberIds: [...b.memberIds].sort() }));
}

/** A project's settings as the firm has them, roles included where it sends them. */
function remoteSettings(remote: RemoteProject): ProjectSyncSettings {
  return {
    access: remote.access, memberIds: remote.memberIds, scope: remote.scope,
    ...(remote.orgRole ? { orgRole: remote.orgRole } : {}),
    ...(remote.members ? { roles: Object.fromEntries(remote.members.map((member) => [member.userId, member.role])) } : {}),
  };
}

/**
 * Turn sync on for a project (its owner, on this machine), or change what it
 * syncs and who sees it. Changing the scope takes effect here at once: tasks
 * leaving the scope stay on this machine, tasks entering it go up.
 */
export async function saveProjectSyncSettings(
  config: ServerConfig,
  workspace: WorkspaceInfo,
  settings: ProjectSyncSettings,
): Promise<ProjectSyncStatus> {
  const { orgId, userId } = await connectedOrg(config);
  if (orgId === null) {
    throw new ApiError(409, "project_sync_not_connected", "Sign in with Eigenwelt to sync this project with your firm.");
  }
  const sync = await recordSyncState(config, "projects");
  if (sync !== "on") {
    throw new ApiError(403, "org_policy_sharing_disabled", sync === "off" ? "Your firm has turned off sync." : "Sharing needs a subscription.");
  }
  const store = await projectSyncStore(config);
  const link = store.linkByWorkspace(workspace.id);
  // Someone else's project: who has it goes to the firm, which decides whether they may (its managers, a firm admin).
  if (link && link.role !== "owner") {
    if (JSON.stringify(settings.scope) !== JSON.stringify(link.settings.scope)) requireOwner(link);
    const next = { ...settings, scope: link.settings.scope };
    if (!sameSharing(link.settings, next)) {
      store.updateLink(workspace.id, { settings: next, lastError: null });
      store.enqueue(link.projectId, { kind: "settings", settings: { ...next, scope: { ...next.scope, calendar: next.scope.calendar !== false } } });
      scheduleProjectSync(config, 500);
    }
    return projectSyncStatus(config, workspace);
  }
  // Ask the OS again: a remembered "no" must never be what turns document sharing on.
  const block = await fileSharingBlock(workspace, { fresh: true });
  if (settings.scope.documents && block === "cloud_folder") {
    throw new ApiError(409, "project_sync_cloud_folder", "Files in a cloud folder are not uploaded: colleagues open them from their own sync app.");
  }
  if (settings.scope.documents && block === "network_folder") {
    throw new ApiError(409, "project_sync_network_folder", "Files on a network drive are not uploaded: colleagues open them from the same drive.");
  }
  settings = await layoutTwo(workspace) ? { ...settings, scope: layoutTwoScope(settings.scope) } : folderSettings(settings, block);
  if (!link && store.pendingOffers(orgId).some((offer) => offer.workspaceId === workspace.id)) {
    throw new ApiError(409, "project_sync_offer_pending", "This folder is already a project shared with you: decide first whether to use it as your copy.");
  }
  if (!link) {
    // Shared again after its owner stopped: the same project at the firm, not a second one.
    // The project's own id (its record's), so the firm's project and its record are one.
    const projectId = store.takeStopped(workspace.id, orgId) ?? (await ensureProjectId(workspace.path)).projectId ?? randomUUID();
    await setProjectSyncId(workspace.path, projectId);
    store.saveLink({
      workspaceId: workspace.id,
      projectId,
      orgId,
      origin: "local",
      role: "owner",
      ownerUserId: userId,
      settings,
      confirmed: false,
      remoteUpdatedAt: null,
      filesReconciledAt: null,
      state: "active",
      allowDeletions: false,
      lastSyncAt: null,
      lastError: null,
      report: null,
    });
    store.enqueue(projectId, { kind: "create" });
  } else {
    store.updateLink(workspace.id, { settings, lastError: null });
    store.enqueue(link.projectId, { kind: "settings", settings: { ...settings, scope: { ...settings.scope, calendar: settings.scope.calendar !== false } },
      ...(sameSharing(link.settings, settings) ? { sharing: false } : {}) });
    if (!link.settings.scope.metadata && settings.scope.metadata && await folderAvailable(workspace.path)) {
      const details = await readProjectDetails(workspace.path);
      store.enqueue(link.projectId, { kind: "personalization", prompt: details.personalizationPrompt ?? "", changedAt: new Date().toISOString() });
    }
  }
  scheduleProjectSync(config, 500);
  // The project gets its record, if it has none yet; the firm shares it as the project.
  await syncProjectRecord(config, workspace).catch(() => undefined);
  return projectSyncStatus(config, workspace);
}

/**
 * The owner stops syncing the project: it stays here as a local project with
 * everything in it, and leaves the firm and every colleague's computer.
 */
export async function stopProjectSync(config: ServerConfig, workspace: WorkspaceInfo): Promise<ProjectSyncStatus> {
  const store = await projectSyncStore(config);
  const link = store.linkByWorkspace(workspace.id);
  if (!link) return projectSyncStatus(config, workspace);
  requireOwner(link);
  const confirmed = link.confirmed;
  await keepAsLocal(config, store, link);
  if (confirmed) {
    store.enqueue(link.projectId, { kind: "stop" });
    store.markStopped(workspace.id, link.projectId, link.orgId);
  }
  // A round under way may be uploading this project: it ends now, and the next one takes the stop to the firm.
  const inFlight = rounds.get(keyOf(config));
  if (inFlight && !inFlight.uploadOnly) inFlight.controller.abort();
  scheduleProjectSync(config, 500);
  // Its record stays (the firm makes it its owner's alone when the stop arrives).
  await syncProjectRecord(config, workspace).catch(() => undefined);
  return projectSyncStatus(config, workspace);
}

export const projectSyncActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("keep_local") }),
  z.object({ action: z.literal("remove"), force: z.boolean().optional() }),
  z.object({ action: z.literal("delete_files") }),
  z.object({ action: z.literal("restore_files") }),
  // Both sides changed a file, and this computer's version was kept beside it as a copy:
  // keep both (the copy stays), take the firm's version (the copy goes), or keep this one
  // (it replaces the firm's, and the copy goes).
  z.object({ action: z.literal("dismiss_conflict"), copyPath: z.string().min(1).max(2048) }),
  z.object({ action: z.literal("use_theirs"), copyPath: z.string().min(1).max(2048) }),
  z.object({ action: z.literal("keep_mine"), copyPath: z.string().min(1).max(2048) }),
  z.object({ action: z.literal("use_folder") }),
  z.object({ action: z.literal("keep_apart") }),
]);
export type ProjectSyncAction = z.infer<typeof projectSyncActionSchema>;

/**
 * The member's answers to what sync could not decide alone: use their own
 * folder as their copy of a project shared with them, or keep the two apart;
 * keep a project whose access ended (as a local copy) or remove it; take this
 * computer's held-back deletions to the firm, or bring the files back; put a
 * conflict copy away.
 */
export async function resolveProjectSync(
  config: ServerConfig,
  workspace: WorkspaceInfo,
  input: ProjectSyncAction,
): Promise<ProjectSyncStatus> {
  const store = await projectSyncStore(config);
  if (input.action === "use_folder" || input.action === "keep_apart") {
    const offer = store.pendingOffers().find((entry) => entry.workspaceId === workspace.id);
    if (!offer) throw new ApiError(404, "project_offer_not_found", "There is nothing to decide for this project.");
    store.decideOffer(offer.projectId, input.action === "use_folder" ? "use" : "separate");
    // The project was passed over when it was listed: the next pull lists everything again.
    store.setPullCursor(offer.orgId, null);
    workspacesChanged(config);
    // Folder inspection can be asynchronous (client config / native metadata).
    // Do not start a background round before this action has returned its status.
    const status = await projectSyncStatus(config, workspace);
    scheduleProjectSync(config, 0);
    return status;
  }
  const link = store.linkByWorkspace(workspace.id);
  if (!link) throw new ApiError(404, "project_not_synced", "This project does not sync.");
  switch (input.action) {
    case "keep_local":
      await keepAsLocal(config, store, link);
      break;
    case "remove": {
      const changes = await localChanges(config, store, link, workspace.path);
      if ((!changes.available || changes.pending > 0) && input.force !== true) {
        throw new ApiError(409, "project_changes_pending", changes.available ? `${changes.pending} change(s) made on this computer have not reached the firm yet.` : "The connected folder is unavailable. Reconnect it before removing this copy, or explicitly discard local changes.", {
          pending: Math.max(changes.pending, changes.available ? 0 : 1),
        });
      }
      if (link.state !== "revoked") store.markRemoved(link.projectId, link.orgId);
      // Shared with them again later, they are asked again.
      store.dropOffer(link.projectId);
      await removeCopy(config, store, link);
      break;
    }
    case "delete_files":
      store.updateLink(workspace.id, { allowDeletions: true });
      break;
    case "restore_files": {
      // Files missing here are no longer "deleted here": the next reconcile
      // finds them only at the firm, and brings them back.
      const base = store.fileBase(link.projectId);
      const root = filesRoot(workspace, await layoutTwo(workspace) !== null);
      for (const [key, entry] of base.entries()) {
        const present = await stat(join(root, ...entry.path.split("/"))).catch(() => null);
        if (!present) base.drop(key);
      }
      store.updateLink(workspace.id, {
        filesReconciledAt: null,
        allowDeletions: false,
        report: link.report && { ...link.report, heldDeletions: 0 },
      });
      break;
    }
    case "dismiss_conflict":
      store.dismissConflict(link.projectId, input.copyPath);
      break;
    case "use_theirs":
    case "keep_mine": {
      // The paths come from the conflict as sync recorded it, never from the request.
      const conflict = store.conflicts(link.projectId).find((entry) => entry.copyPath === input.copyPath);
      if (!conflict) throw new ApiError(404, "project_conflict_not_found", "There is no such conflicting copy.");
      const root = filesRoot(workspace, await layoutTwo(workspace) !== null);
      const copy = join(root, ...conflict.copyPath.split("/"));
      const present = await stat(copy).catch(() => null);
      if (input.action === "keep_mine") {
        if (!present) throw new ApiError(409, "project_conflict_copy_missing", "Your version is no longer there.");
        // An edit here like any other: the next round takes it to the firm.
        await copyFile(copy, join(root, ...conflict.path.split("/")));
      }
      // Recoverable for a while, like everything sync removes; the next round removes it at the firm too.
      if (present) await moveToSyncTrash(root, conflict.copyPath, undefined, workspace.path);
      store.dismissConflict(link.projectId, conflict.copyPath);
      break;
    }
  }
  scheduleProjectSync(config, 500);
  // A conflict put away or a version kept: a layout 2 project's notes take it at once.
  scheduleProjectItemSync(config, 0);
  return projectSyncStatus(config, workspace);
}

// --- Local edits the firm has to hear about -----------------------------------------------

export async function noteProjectPersonalizationSaved(config: ServerConfig, workspaceId: string, before: string, after: string): Promise<void> {
  if (before === after) return;
  const store = await projectSyncStore(config);
  const link = store.linkByWorkspace(workspaceId);
  if (!link || link.state !== "active" || !link.settings.scope.metadata) return;
  store.enqueue(link.projectId, { kind: "personalization", prompt: after, changedAt: new Date().toISOString() });
  scheduleProjectSync(config);
}

export async function noteProjectDetailsSaved(
  config: ServerConfig,
  workspaceId: string,
  before: ProjectField[],
  after: ProjectField[],
): Promise<void> {
  const store = await projectSyncStore(config);
  const link = store.linkByWorkspace(workspaceId);
  if (!link || link.state !== "active" || !link.settings.scope.metadata) return;
  const { changes, order } = diffFields(before, after);
  if (changes.length === 0 && order === null) return;
  store.enqueue(link.projectId, { kind: "fields", changes, order, changedAt: new Date().toISOString() });
  scheduleProjectSync(config);
}

export async function noteProjectRenamed(config: ServerConfig, workspaceId: string, name: string): Promise<void> {
  workspacesChanged(config);
  const store = await projectSyncStore(config);
  const link = store.linkByWorkspace(workspaceId);
  if (!link || link.state !== "active") return;
  store.enqueue(link.projectId, { kind: "rename", name, changedAt: new Date().toISOString() });
  scheduleProjectSync(config);
}

/** Removed from the project list here: it stops syncing here, and a pull does not bring it back. */
export async function noteProjectRemoved(config: ServerConfig, workspaceId: string): Promise<void> {
  // Its Legal storage folders' mirrors stay only while another project connects them.
  await refreshMirrorDemand(config).catch(() => undefined);
  const store = await projectSyncStore(config);
  const link = store.linkByWorkspace(workspaceId);
  if (!link) return;
  store.markRemoved(link.projectId, link.orgId);
  store.discardOutbox(link.projectId);
  store.removeLink(workspaceId);
}

// --- Sign-out -------------------------------------------------------------------------------

export type ProjectSignOutResult = { ok: true; removed: number } | { ok: false; pending: number };

/**
 * What signing out means for synced projects: one last round, then the copies
 * that came from the firm leave this machine. The member's own projects stay,
 * with everything in them, and pick up where they were when the member signs
 * in to the same firm again (their tasks leave with the firm's tasks, and
 * come back then). Changes to a copy that still could not reach the firm
 * stop the sign-out unless `force` says otherwise.
 */
export async function signOutOfFirmProjects(
  config: ServerConfig,
  options: { force?: boolean; platform?: ProjectSyncPlatform; apply?: boolean; skipSync?: boolean; lap?: (step: string) => void } = {},
): Promise<ProjectSignOutResult> {
  const { orgId } = await connectedOrg(config);
  if (orgId === null) return { ok: true, removed: 0 };
  const store = await projectSyncStore(config);
  const unsent = async (links: ProjectLink[]) => {
    let pending = 0;
    for (const link of links) {
      const workspace = workspaceOf(config, link.workspaceId);
      if (workspace) {
        const changes = await localChanges(config, store, link, workspace.path);
        pending += Math.max(changes.pending, changes.available ? 0 : 1);
      }
    }
    return pending;
  };
  if (!options.skipSync) {
    // A round already running (the sign-out stopped it) ends first. Then only
    // what still waits goes up: with nothing to send, no round and no request.
    const inFlight = rounds.get(keyOf(config));
    if (inFlight && !inFlight.uploadOnly) inFlight.controller.abort();
    await inFlight?.promise.catch(() => undefined);
    if (store.outbox().length > 0 || (await unsent(store.links(orgId))) > 0)
      await runProjectSync(config, { platform: options.platform, uploadOnly: true }).catch(() => undefined);
  }
  const copies = store.links(orgId).filter((link) => link.origin === "remote");
  // `force` removes them anyway: no need to walk their folders.
  const pending = options.force ? 0 : await unsent(copies);
  if (pending > 0) return { ok: false, pending };
  // Checked only: the caller has more to check before anything leaves.
  if (options.apply === false) return { ok: true, removed: 0 };
  await removeCopies(config, store, copies, true, options.lap);
  store.forgetOrg(orgId);
  workspacesChanged(config);
  return { ok: true, removed: copies.length };
}

export async function noteProjectFoldersChanged(config: ServerConfig, workspaceId: string): Promise<void> {
  const store = await projectSyncStore(config);
  const link = store.linkByWorkspace(workspaceId);
  const workspace = workspaceOf(config, workspaceId);
  if (!link || link.state !== "active" || !workspace) return;
  const details = await readProjectDetails(workspace.path);
  const remote = joinProjectRemote(details.remote, details.sharedFolders);
  // A layout 2 project's links are its cloud connections, which go as connections.
  if (!remote || details.layout === 2) return;
  store.enqueue(link.projectId, { kind: "remote", remote, changedAt: new Date().toISOString() });
  scheduleProjectSync(config);
}

/** A layout 2 project's shared connections changed (`put`) or were taken off the project (`removed`): the firm hears of each. */
export async function noteConnectionChanges(config: ServerConfig, workspaceId: string, put: string[], removed: string[]): Promise<void> {
  const store = await projectSyncStore(config);
  const link = store.linkByWorkspace(workspaceId);
  if (!link || link.state !== "active" || put.length + removed.length === 0) return;
  for (const id of put) store.enqueue(link.projectId, { kind: "connection", id });
  for (const id of removed) store.enqueue(link.projectId, { kind: "connection-removed", id });
  scheduleProjectSync(config);
}

/**
 * A copy's project folder is now the project's shared folder: the drive's or
 * the cloud service's, never sync's to delete, and changes are watched there.
 */
export async function noteProjectFolderMoved(config: ServerConfig, workspaceId: string): Promise<void> {
  const store = await projectSyncStore(config);
  store.updateLink(workspaceId, { origin: "local" });
  store.releaseCopy(workspaceId);
  const current = watchers.get(keyOf(config));
  current?.get(workspaceId)?.close();
  current?.delete(workspaceId);
  workspacesChanged(config);
  scheduleProjectSync(config);
}

/** This computer's relation to a synced project, or null for a project only here. */
export async function projectSyncRole(config: ServerConfig, workspaceId: string): Promise<"owner" | "member" | null> {
  return (await projectSyncStore(config)).linkByWorkspace(workspaceId)?.role ?? null;
}
