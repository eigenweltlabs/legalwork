import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProjectDetails, ProjectFolder } from "@legalwork/types/workspace";

import { announceSyncChange } from "./app-sync-events.js";
import { folderLocation } from "./folder-location.js";
import { isTimekeepingProject } from "./native-shared-values.js";
import { connectionsChanged, layoutTwo } from "./project-connections.js";
import { workspaceContentPath } from "./project-storage.js";
import { convertProjectToConnections, ensureProjectId, projectLinkedFolders, readProjectDetails } from "./project-store.js";
import { projectSyncStore } from "./project-sync-store.js";
import { sameSharedFolder, sharedFolderOf, sharedReference, toRemoteFolder } from "./shared-folders.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

/**
 * A project made before folder connections (legacy: the project is its
 * folder) becomes a record with folder connections (layout 2) on its owner's
 * computer, once (docs/projects-and-legal-storage.md §7). No document moves:
 * its folder is its main connection, its further folders, storage links and
 * colleagues' folder references are connections, as the Files page showed
 * them. Its notes go where a layout 2 project keeps them. The old record stays
 * beside the new one (`.legalwork/project.legacy.json`), so a migration can be
 * undone. Until the record is switched, which is one write, a second run
 * starts over; after it the project is layout 2 and is never touched again.
 */

/** The legacy record as it was, beside `project.json`. */
export const LEGACY_PROJECT_BACKUP = "project.legacy.json";

const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const isDirectory = (path: string) => stat(path).then((info) => info.isDirectory(), () => false);
const within = (root: string, path: string) => {
  const suffix = relative(root, path);
  return !suffix || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
};

/**
 * Whether the project stays legacy for now. Not projects (wikis, the
 * assistant, time keeping) never move. A project at the firm stays: its
 * layout there is set when it is made and never changes, and its colleagues'
 * copies and its notes sync as files there (step 3 of the plan). One whose
 * folder is out of reach waits for the next start. An existing project with
 * `AGENTS.md` in its folder keeps it as instructions, which a layout 2
 * project's folders never are.
 */
async function staysLegacy(config: ServerConfig, workspace: WorkspaceInfo, created: boolean): Promise<boolean> {
  if (config.readOnly || config.projectStorageMigrating) return true;
  if (workspace.preset === "wiki" || workspace.preset === "main-assistant" || isTimekeepingProject(workspace)) return true;
  // Not in its own home yet (project-storage.ts): the next start, once it is.
  if (config.projectsDirectory && !workspace.contentPath) return true;
  const details = await readProjectDetails(workspace.path).catch(() => null);
  if (!details || details.layout === 2 || details.syncProjectId) return true;
  const store = await projectSyncStore(config);
  if (store.linkByWorkspace(workspace.id) || store.pendingOffers().some((offer) => offer.workspaceId === workspace.id)) return true;
  const content = workspaceContentPath(workspace);
  if (!await isDirectory(content)) return true;
  return !created && Boolean(workspace.contentPath) && await stat(join(content, "AGENTS.md")).then(() => true, () => false);
}

/**
 * The project's folders as connections, as projectFolderStatuses showed a
 * legacy project's: its folder first. A folder on a network drive or in a
 * sync app goes with the project, as where it is (resolveFolderInput). A
 * colleague's folder reference this computer has as one of its own folders is
 * that folder. Null when they are more than a project may have.
 */
async function legacyConnections(workspace: WorkspaceInfo, details: ProjectDetails): Promise<ProjectFolder[] | null> {
  const content = workspaceContentPath(workspace);
  const own = [
    { id: randomUUID(), path: content, name: within(workspace.path, content) ? workspace.displayName?.trim() || workspace.name : basename(content) },
    ...(details.localFolders ?? []).map((folder) => ({ id: folder.id, path: folder.path, name: basename(folder.path) })),
  ];
  const places = await Promise.all(own.map((folder) => folderLocation(folder.path)));
  const removed = new Set(details.removedSharedFolders ?? []);
  const folders: ProjectFolder[] = [
    ...own.map((folder, index): ProjectFolder => ({ id: folder.id, kind: "local", name: (folder.name || folder.path).slice(0, 255), path: folder.path, shared: Boolean(sharedReference(places[index], false)) })),
    ...projectLinkedFolders(details).map((remote): ProjectFolder => ({ id: remote.id, kind: "cloud", name: remote.folder.name, remote, shared: true })),
    ...(details.sharedFolders ?? []).filter((reference) => !removed.has(reference.id) && !places.some((place) => sameSharedFolder(reference, place)))
      .map((reference): ProjectFolder => ({ id: reference.id, kind: "cloud", name: reference.name, remote: toRemoteFolder(reference), shared: true })),
  ];
  const unique = folders.filter((folder, index) => folders.findIndex((other) => other.id === folder.id) === index);
  return unique.length <= 30 ? unique : null;
}

/** The record as it is, beside it; one never written is the empty record it reads as. */
async function backUp(home: string): Promise<void> {
  const directory = join(home, ".legalwork");
  const record = await readFile(join(directory, "project.json")).catch((error: unknown) => {
    if (missing(error)) return Buffer.from(`${JSON.stringify({ version: 1, revision: 0, fields: [] }, null, 2)}\n`);
    throw error;
  });
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `${LEGACY_PROJECT_BACKUP}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, record, { flag: "wx" });
    await rename(temporary, join(directory, LEGACY_PROJECT_BACKUP));
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Where a note goes: its own name, else `<name> (2).md`…; none when the same note is there already. */
async function noteTarget(folder: string, name: string, content: Buffer): Promise<string | undefined> {
  const extension = extname(name), stem = name.slice(0, name.length - extension.length);
  for (let index = 1; ; index++) {
    const path = join(folder, index === 1 ? name : `${stem} (${index})${extension}`);
    const there = await readFile(path).catch((error: unknown) => {
      if (missing(error)) return null;
      throw error;
    });
    if (there === null) return path;
    if (there.equals(content)) return undefined;
  }
}

/**
 * A legacy project's notes are `Notes/*.md` in its folder; a layout 2
 * project's are in its own folder (`<home>/Notes`, project-contents.ts). From
 * the project's own folder they move. From a folder the user chose they are
 * copied: nothing leaves a folder the user, or a colleague on the same drive,
 * sees. A folder that is the project's own data folder too has them there.
 */
async function bringNotes(workspace: WorkspaceInfo): Promise<void> {
  const from = join(workspaceContentPath(workspace), "Notes"), to = join(workspace.path, "Notes");
  if (resolve(from) === resolve(to)) return;
  const move = within(workspace.path, from);
  for (const entry of await readdir(from, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile() || entry.name.startsWith(".") || !/\.md$/i.test(entry.name)) continue;
    const source = join(from, entry.name);
    const target = await noteTarget(to, entry.name, await readFile(source));
    if (target) {
      await mkdir(to, { recursive: true });
      if (move) await rename(source, target);
      else await cp(source, target, { preserveTimestamps: true, errorOnExist: true, force: false });
    } else if (move) await rm(source);
  }
  if (move) await rmdir(from).catch(() => undefined);
}

/**
 * Moves one legacy project to folder connections; the project as it is now,
 * or null when it stays legacy. `created`: a project just made from a folder,
 * whose `AGENTS.md` was never its instructions.
 */
export async function migrateLegacyProject(config: ServerConfig, workspace: WorkspaceInfo, options: { created?: boolean } = {}): Promise<WorkspaceInfo | null> {
  if (await staysLegacy(config, workspace, options.created === true)) return null;
  const folders = await legacyConnections(workspace, await readProjectDetails(workspace.path));
  if (!folders) return null;
  await backUp(workspace.path);
  await bringNotes(workspace);
  await convertProjectToConnections(workspace.path, folders);
  return connectionsChanged(config, workspace);
}

/**
 * A synced project the firm moved to layout 2 (step 3: data-service projects/layout-move.ts) whose
 * copy here is still legacy follows, once: its connections are the firm's (`firm`, its main folder
 * first: the project's folder in Legal storage, or its folder on a drive), then this computer's own
 * folders, its old folder first, each this computer's alone, so nothing here goes out of sight. Its
 * notes go where a layout 2 project keeps them; the old record stays beside the new one. Null when
 * its folder is out of reach (it follows at a later round).
 */
export async function followFirmLayoutMove(config: ServerConfig, workspace: WorkspaceInfo, projectId: string, firm: ProjectFolder[], ready: () => void): Promise<WorkspaceInfo | null> {
  if (await layoutTwo(workspace)) return workspace;
  const content = workspaceContentPath(workspace);
  if (!await isDirectory(workspace.path)) return null;
  const details = await readProjectDetails(workspace.path);
  const own = [
    { id: randomUUID(), path: content, name: within(workspace.path, content) ? workspace.displayName?.trim() || workspace.name : basename(content) },
    ...(details.localFolders ?? []).map((folder) => ({ id: folder.id, path: folder.path, name: basename(folder.path) })),
  ];
  const places = await Promise.all(own.map((folder) => folderLocation(folder.path)));
  // A folder of its own on a drive the firm lists already is that connection.
  const drives = firm.flatMap((folder) => folder.kind === "cloud" ? sharedFolderOf(folder.remote) ?? [] : []);
  const listed = (index: number) => drives.some((drive) => sameSharedFolder(drive, places[index]));
  // Its old folder out of reach (a drive not connected): it follows once it is there, nothing of it out of sight.
  const here = await isDirectory(content);
  if (!listed(0) && !here && !within(workspace.path, content)) return null;
  const local = own.flatMap((folder, index): ProjectFolder[] => listed(index) || index === 0 && !here || firm.some((other) => other.id === folder.id) ? []
    : [{ id: folder.id, kind: "local", name: (folder.name || folder.path).slice(0, 255), path: folder.path, shared: false }]);
  await ensureProjectId(workspace.path, projectId);
  await backUp(workspace.path);
  await bringNotes(workspace);
  // What sync agreed on is the layout 2 project's before its first pass of notes can read it.
  ready();
  await convertProjectToConnections(workspace.path, [...firm, ...local].slice(0, 30));
  return connectionsChanged(config, workspace);
}

/** Every legacy project on this computer that can move, one after the other; one that fails stays as it was until the next start. */
export async function migrateLegacyProjects(config: ServerConfig): Promise<number> {
  let migrated = 0;
  for (const { id } of [...config.workspaces]) {
    const workspace = config.workspaces.find((entry) => entry.id === id);
    if (!workspace) continue;
    try {
      if (await migrateLegacyProject(config, workspace)) migrated += 1;
    } catch (error) {
      console.warn(`[projects] Project ${id} could not move to folder connections yet; it stays as it was.`, error instanceof Error ? error.message : error);
    }
  }
  if (migrated) announceSyncChange(config, "projects");
  return migrated;
}
