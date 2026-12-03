import { mkdir, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FolderLink } from "@legalwork/types/file-storage";
import type { ProjectField, ProjectSyncSettings } from "@legalwork/types/workspace";
import { projectReferenceDirectory } from "../back-office/project-references.js";
import { ApiError } from "../errors.js";
import { folderLocation } from "../folder-location.js";
import { withProjectMatters } from "../project-schema.js";
import { workspaceContentPath } from "../project-storage.js";
import { DEFAULT_PROJECT_SCOPE, noteProjectRenamed, projectSyncRole, saveProjectSyncSettings } from "../project-sync.js";
import { renameRegisteredWorkspace } from "../routes/workspaces.js";
import { certainPlace } from "../shared-folders.js";
import type { ServerConfig, WorkspaceInfo } from "../types.js";
import { cleanFolderName, inProjectFolder, nearestFolderLink, projectsInFolder, type DriveHooks } from "./disk-drive.js";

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
  /** The new project's own folder in `parent`, and its fields with the folder's record. */
  prepare(parent: string, name: string, fields: ProjectField[]): Promise<{ folderPath: string; fields: ProjectField[] }>;
  /** Removes a prepared folder a project did not take, while it is still empty. */
  discard(folderPath: string): Promise<void>;
  /** A new project in a drive: shared as its place says. */
  share(workspace: WorkspaceInfo): Promise<void>;
  /** A folder just named for a record: the projects in it that this user may share are shared as the record is. */
  shareLinked(folder: string): Promise<number>;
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
    const found = await record(await nearestFolderLink(dirname(folder)));
    if (!found || found.directory.scope === "local" || (found.record.access === "members" && !found.record.members.length)) return null;
    return { access: found.record.access, memberIds: found.record.members, scope: DEFAULT_PROJECT_SCOPE };
  }

  return {
    async prepare(parent, name, fields) {
      if (!(await stat(parent).then((info) => info.isDirectory(), () => false))) throw new ApiError(404, "storage_not_found", "This folder is not available on this computer.");
      if (await inProjectFolder(config, parent)) throw new ApiError(409, "drive_folder_in_project", "A project can't be inside another project. Choose a folder outside it.");
      const base = cleanFolderName(name) || "Project";
      let folderPath = "";
      for (let index = 1; !folderPath; index++) {
        const candidate = join(parent, index === 1 ? base : `${base} (${index})`);
        folderPath = await mkdir(candidate).then(() => candidate, (error: NodeJS.ErrnoException) => {
          if (error.code === "EEXIST" && index < 100) return "";
          throw error;
        });
      }
      const found = await record(await nearestFolderLink(parent));
      if (!found) return { folderPath, fields };
      // The folder's client or matter, unless the project names its own.
      const { directoryId } = found.directory;
      const chosen = (objectId: string) => fields.some((field) => field.type === "backoffice" && field.objectId === objectId && field.value?.recordIds.length);
      let next = found.record.objectId === "matters" && !chosen("matters") ? withProjectMatters(fields, { directoryId, recordIds: [found.record.id] }) : fields;
      const clientIds = found.record.objectId === "clients" ? [found.record.id] : ids(found.record.values.clients);
      if (clientIds.length && !chosen("clients")) next = next.map((field) => field.type === "backoffice" && field.objectId === "clients"
        ? { ...field, value: { directoryId, recordIds: field.multiple ? clientIds : clientIds.slice(0, 1) } } : field);
      return { folderPath, fields: next };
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
        if (await projectSyncRole(config, workspace.id) === "member") continue;
        const settings = await placeSharing(workspaceContentPath(workspace));
        if (settings && await saveProjectSyncSettings(config, workspace, settings).then(() => true, (error: unknown) => { warn(error); return false; })) shared += 1;
      }
      return shared;
    },
    async renameProject(workspace, name) {
      await renameRegisteredWorkspace(config, workspace.id, name);
      await noteProjectRenamed(config, workspace.id, name);
      onWorkspacesChanged();
    },
  };
}
