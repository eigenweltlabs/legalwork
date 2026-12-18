import { projectFieldsSchema, type ProjectDetails, type ProjectField } from "@legalwork/types/workspace";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { announceAppDataChanged } from "../apps/app-bridge";

/** One detail's new value into project.json, again on the latest details when another window changed others meanwhile. */
export async function saveProjectField(client: LegalworkServerClient, workspaceId: string, original: ProjectDetails, id: string,
  value: ProjectField["value"], previousSelection?: string[]) {
  const originalField = original.fields.find(field => field.id === id);
  let current = original;
  for (let attempt = 0; ; attempt++) {
    const field = current.fields.find(item => item.id === id);
    if (!field || !originalField || JSON.stringify({ ...field, value: null }) !== JSON.stringify({ ...originalField, value: null }))
      throw new LegalworkServerError(409, "project_changed", "This field definition changed.");
    let next = value;
    if (field.type === "backoffice" && field.multiple && previousSelection && (value === null || typeof value === "object")) {
      const directoryId = value?.directoryId ?? (originalField.type === "backoffice" ? originalField.value?.directoryId : undefined);
      if (field.value && field.value.directoryId !== directoryId)
        throw new LegalworkServerError(409, "project_reference_directory_changed", "The linked directory changed.");
      const currentIds = field.value?.recordIds ?? [], desired = value?.recordIds ?? [];
      const ids = [...new Set([...desired.filter(id => !previousSelection.includes(id) || currentIds.includes(id)), ...currentIds.filter(id => !previousSelection.includes(id))])];
      next = ids.length && directoryId ? { directoryId, recordIds: ids } : null;
    } else if (JSON.stringify(field.value) !== JSON.stringify(originalField.value) && JSON.stringify(field.value) !== JSON.stringify(value)) {
      throw new LegalworkServerError(409, "project_changed", "This field was edited by someone else.");
    }
    if (JSON.stringify(next) === JSON.stringify(field.value)) return current;
    try {
      const saved = await client.updateProjectDetails(workspaceId, { revision: current.revision,
        fields: projectFieldsSchema.parse(current.fields.map(item => item.id === id ? { ...item, value: next } : item)) });
      // An app open in the project shows its fields.
      announceAppDataChanged("project");
      return saved;
    } catch (error) {
      if (!(error instanceof LegalworkServerError) || error.code !== "project_changed" || attempt >= 3) throw error;
      current = await client.getProjectDetails(workspaceId);
    }
  }
}
