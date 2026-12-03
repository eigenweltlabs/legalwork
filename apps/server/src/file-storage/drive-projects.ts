import { mkdir, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FolderLink } from "@legalwork/types/file-storage";
import type { ProjectField, ProjectSyncSettings } from "@legalwork/types/workspace";
import { projectReferenceDirectory, validateProjectReferences } from "../back-office/project-references.js";
import { ApiError } from "../errors.js";
import { folderLocation } from "../folder-location.js";
import { withProjectMatters } from "../project-schema.js";
import { workspaceContentPath } from "../project-storage.js";
import { parseProjectFields, readProjectDetails, updateProjectDetails } from "../project-store.js";
import { DEFAULT_PROJECT_SCOPE, noteProjectDetailsSaved, noteProjectRenamed, projectSyncRole, saveProjectSyncSettings } from "../project-sync.js";
import { renameRegisteredWorkspace } from "../routes/workspaces.js";
import { certainPlace } from "../shared-folders.js";
import type { ServerConfig, WorkspaceInfo } from "../types.js";
import { cleanFolderName, folderRecords, inProjectFolder, isDriveRoot, isLimitedFolder, nearestFolderLink, projectsInFolder, type DriveHooks } from "./disk-drive.js";

/**
 * Projects in folders on drives. A new project is a new folder in the folder
 * chosen, with the client or matter that folder (or one above it) names.
 * Who gets it: in a folder on a network drive or in a firm-wide cloud area (a
 * SharePoint library, a Google shared drive), whoever can open the folder. It
 * is shared with the whole firm, and a colleague's LegalWork takes it only
 * once their computer opens the folder (project-sync.ts). Elsewhere, in a
 * folder named for a firm client or matter, the Back Office decides: the
 * project is shared as that record is.
 */
export type DriveProjects = DriveHooks & {
  /** The new project's own folder in `parent`, named as the project, and its fields with the folder's record. */
  prepare(parent: string, name: string, fields: ProjectField[]): Promise<{ folderPath: string; fields: ProjectField[] }>;
  /** A folder on a drive that becomes a project itself, and the project's fields with the folder's record. */
  prepareExisting(folder: string, fields: ProjectField[]): Promise<{ folderPath: string; fields: ProjectField[] }>;
  /** Removes a prepared folder a project did not take, while it is still empty. */
  discard(folderPath: string): Promise<void>;
  /** A new project in a drive: shared as its place says. */
  share(workspace: WorkspaceInfo): Promise<void>;
  /** A folder just named for a record: the projects in it that this user may share are shared as the record is. */
  shareLinked(folder: string): Promise<number>;
  /** A project's own folder named for a record (or no longer, `previous`): the project's client or matter in its details follows. */
  linkProject(workspace: WorkspaceInfo, link: FolderLink | null, previous: FolderLink | null): Promise<void>;
};

const ids = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : typeof value === "string" && value ? [value] : [];
const warn = (error: unknown) => console.warn("[drive] The project could not be shared with the firm yet.", error instanceof Error ? error.message : error);

export function driveProjects(config: ServerConfig, onWorkspacesChanged: () => void): DriveProjects {
  const record = async (link: FolderLink | null) => {
    if (!link) return null;
    const directory = await projectReferenceDirectory(config).catch(() => null);
    const found = directory?.directoryId === link.directoryId
      ? directory.records.find((item) => item.id === link.recordId && item.objectId === link.objectId && !item.archivedAt) : undefined;
    return directory && found ? { directory, record: found } : null;
  };

  /** Who gets a project in this folder, or null when it stays on this computer. */
  async function placeSharing(folder: string): Promise<ProjectSyncSettings | null> {
    const location = await folderLocation(folder).catch(() => null);
    // On a drive colleagues have: whoever can open the folder. Its files stay on the drive.
    if (location && location.kind !== "local")
      return certainPlace(location) ? { access: "org", memberIds: [], scope: { ...DEFAULT_PROJECT_SCOPE, documents: false, notes: false, recordings: false } } : null;
    const found = await record(await nearestFolderLink(folder));
    if (!found || found.directory.scope === "local" || (found.record.access === "members" && !found.record.members.length)) return null;
    return { access: found.record.access, memberIds: found.record.members, scope: DEFAULT_PROJECT_SCOPE };
  }

  /**
   * The project's fields with the nearest matter and the nearest client its
   * folder and the folders above it name (a matter's own clients where no
   * client folder is above), unless the project names its own.
   */
  async function withFolderRecord(folder: string, fields: ProjectField[]): Promise<ProjectField[]> {
    const links = await folderRecords(folder);
    const matter = await record(links.matter ?? null), client = await record(links.client ?? null);
    const directoryId = (matter ?? client)?.directory.directoryId;
    if (!directoryId) return fields;
    const chosen = (objectId: string) => fields.some((field) => field.type === "backoffice" && field.objectId === objectId && field.value?.recordIds.length);
    let next = matter && !chosen("matters") ? withProjectMatters(fields, { directoryId, recordIds: [matter.record.id] }) : fields;
    const clientIds = client ? [client.record.id] : matter ? ids(matter.record.values.clients) : [];
    if (clientIds.length && !chosen("clients")) next = next.map((field) => field.type === "backoffice" && field.objectId === "clients"
      ? { ...field, value: { directoryId, recordIds: field.multiple ? clientIds : clientIds.slice(0, 1) } } : field);
    return next;
  }

  /** A project's details take the matter and client of the folders above it, where it names none. */
  async function fillFromFolders(workspace: WorkspaceInfo): Promise<void> {
    const before = await readProjectDetails(workspace.path);
    const after = parseProjectFields(await withFolderRecord(workspaceContentPath(workspace), before.fields));
    if (JSON.stringify(after) === JSON.stringify(before.fields)) return;
    const updated = await updateProjectDetails(workspace.path, { revision: before.revision, fields: after }, (current, next) => validateProjectReferences(config, current, next));
    await noteProjectDetailsSaved(config, workspace.id, before.fields, updated.fields);
  }

  const available = async (folder: string) => {
    if (!(await stat(folder).then((info) => info.isDirectory(), () => false))) throw new ApiError(404, "storage_not_found", "This folder is not available on this computer.");
    if (await inProjectFolder(config, folder)) throw new ApiError(409, "drive_folder_in_project", "This folder is a project, or inside one. A project can't be inside another project.");
  };
  /** A folder of Legal storage whose name only is this user's takes no project. */
  const notLimited = async (folder: string) => {
    if (await isLimitedFolder(folder)) throw new ApiError(403, "drive_folder_limited", "You only see this folder's name: it leads to what is shared with you. Choose one of those folders, or a folder of your own.");
  };

  return {
    async prepare(parent, name, fields) {
      await available(parent);
      await notLimited(parent);
      const folderPath = join(parent, cleanFolderName(name) || "Project");
      // The folder is named as the project: an existing one is used as it is, not made again.
      await mkdir(folderPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") throw new ApiError(409, "drive_folder_exists", "A folder with this name is already here. Use that folder as the project, or choose another name.");
        throw error;
      });
      return { folderPath, fields: await withFolderRecord(folderPath, fields) };
    },
    async prepareExisting(folder, fields) {
      await available(folder);
      if (await isDriveRoot(config, folder)) throw new ApiError(400, "drive_folder_is_drive", "Choose a folder inside the drive, or make a new one.");
      if ((await projectsInFolder(config, folder)).length) throw new ApiError(409, "drive_folder_has_project", "This folder holds a project. A project can't be inside another project.");
      await notLimited(folder);
      await notLimited(dirname(folder));
      return { folderPath: folder, fields: await withFolderRecord(folder, fields) };
    },
    async discard(folderPath) {
      await rmdir(folderPath).catch(() => undefined);
    },
    async share(workspace) {
      const settings = await placeSharing(workspaceContentPath(workspace));
      if (settings) await saveProjectSyncSettings(config, workspace, settings).catch(warn);
    },
    async shareLinked(folder) {
      let shared = 0;
      for (const workspace of await projectsInFolder(config, folder)) {
        // Projects inside get the folder's record where they name none; a project's own folder took it already.
        await fillFromFolders(workspace).catch((error: unknown) => console.warn("[drive] The project's client or matter could not be filled in from its folder.", error instanceof Error ? error.message : error));
        if (await projectSyncRole(config, workspace.id) === "member") continue;
        const settings = await placeSharing(workspaceContentPath(workspace));
        if (settings && await saveProjectSyncSettings(config, workspace, settings).then(() => true, (error: unknown) => { warn(error); return false; })) shared += 1;
      }
      return shared;
    },
    async linkProject(workspace, link, previous) {
      const before = await readProjectDetails(workspace.path);
      // The record the folder named before leaves the project's details.
      let fields = previous ? before.fields.map((field) => {
        if (field.type !== "backoffice" || field.objectId !== previous.objectId || field.value?.directoryId !== previous.directoryId) return field;
        const recordIds = field.value.recordIds.filter((id) => id !== previous.recordId);
        return { ...field, value: recordIds.length ? { ...field.value, recordIds } : null };
      }) : before.fields;
      if (link) {
        const found = await record(link);
        if (!found) throw new ApiError(404, "project_reference_unavailable", "This client or matter is not available in the Back Office.");
        const { directoryId } = found.directory;
        // The record comes first; a field that takes several keeps the others.
        const kept = (objectId: string) => fields.flatMap((field) => field.type === "backoffice" && field.objectId === objectId && field.multiple && field.value?.directoryId === directoryId
          ? field.value.recordIds.filter((id) => id !== found.record.id) : []);
        if (found.record.objectId === "matters") fields = withProjectMatters(fields, { directoryId, recordIds: [found.record.id, ...kept("matters")] });
        // A client named, or a matter's clients where the project names none.
        const clientIds = found.record.objectId === "clients" ? [found.record.id, ...kept("clients")] : ids(found.record.values.clients);
        const named = fields.some((field) => field.type === "backoffice" && field.objectId === "clients" && field.value?.recordIds.length);
        if (clientIds.length && (found.record.objectId === "clients" || !named)) fields = fields.map((field) => field.type === "backoffice" && field.objectId === "clients"
          ? { ...field, value: { directoryId, recordIds: field.multiple ? clientIds : clientIds.slice(0, 1) } } : field);
      }
      const after = parseProjectFields(fields);
      if (JSON.stringify(after) === JSON.stringify(before.fields)) return;
      const updated = await updateProjectDetails(workspace.path, { revision: before.revision, fields: after }, (current, next) => validateProjectReferences(config, current, next));
      await noteProjectDetailsSaved(config, workspace.id, before.fields, updated.fields);
    },
    async renameProject(workspace, name) {
      await renameRegisteredWorkspace(config, workspace.id, name);
      await noteProjectRenamed(config, workspace.id, name);
      onWorkspacesChanged();
    },
  };
}
