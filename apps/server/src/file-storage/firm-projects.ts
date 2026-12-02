import { validateProjectReferences } from "../back-office/project-references.js";
import { withProjectMatters } from "../project-schema.js";
import { parseProjectFields } from "../project-store.js";
import { DEFAULT_PROJECT_SCOPE, noteProjectRenamed, saveProjectSyncSettings } from "../project-sync.js";
import { projectFieldsFromTemplate } from "../project-templates.js";
import { createLocalProjectFolder, registerLocalProject, renameRegisteredWorkspace } from "../routes/workspaces.js";
import type { ServerConfig } from "../types.js";
import type { FirmStorageHooks } from "./firm-storage.js";

/** Projects firm storage makes and renames: as the Projects page would, with the firm's default template. */
export function firmStorageProjects(config: ServerConfig, onWorkspacesChanged: () => void): FirmStorageHooks {
  return {
    async createProject({ name, matter, clients, share }) {
      const created = await createLocalProjectFolder(config, name);
      let fields = await projectFieldsFromTemplate(config, {});
      if (matter) fields = withProjectMatters(fields, matter);
      // The template's client field names the matter's client.
      if (clients) fields = fields.map((field) => field.type === "backoffice" && field.objectId === "clients"
        ? { ...field, value: { ...clients, recordIds: field.multiple ? clients.recordIds : clients.recordIds.slice(0, 1) } } : field);
      const projectFields = parseProjectFields(fields);
      await validateProjectReferences(config, [], projectFields);
      const { workspace } = await registerLocalProject(config, { folderPath: created.folderPath, id: created.id, name, preset: "starter", projectFields, position: "last" });
      onWorkspacesChanged();
      // A firm matter's project is the firm's: shared as the matter is, so colleagues work in the same folder.
      if (share) await saveProjectSyncSettings(config, workspace, { access: share.access, memberIds: share.memberIds, scope: DEFAULT_PROJECT_SCOPE })
        .catch((error: unknown) => console.warn("[firm-storage] The matter's project could not be shared with the firm yet.", error instanceof Error ? error.message : error));
      return workspace;
    },
    async renameProject(workspace, name) {
      await renameRegisteredWorkspace(config, workspace.id, name);
      await noteProjectRenamed(config, workspace.id, name);
      onWorkspacesChanged();
    },
  };
}
