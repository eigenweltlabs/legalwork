import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { BackOfficeField } from "@legalwork/types/back-office";
import { projectOwnFields } from "@legalwork/types/workspace";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { ProjectProperties } from "./project-properties";
import { saveProjectField } from "./project-field-save";

/**
 * On the project's record (Edit project): the details only the project keeps in project.json, edited
 * here as before. Fields added in Customize fields, and earlier details that did not move to Back Office.
 */
export function ProjectOwnFields({ client, workspaceId, projectName, typeFields }: {
  client: LegalworkServerClient; workspaceId: string; projectName: string; typeFields: readonly BackOfficeField[];
}) {
  const cache = useQueryClient();
  const details = useQuery({ queryKey: ["project", workspaceId], queryFn: () => client.getProjectDetails(workspaceId) });
  const data = details.data;
  const fields = data ? projectOwnFields(data.fields, typeFields) : [];
  if (!data || !fields.length) return null;
  return <div className="bo-native-links" data-testid="project-own-fields">
    <p className="bo-muted">{t("projects.own_fields")}</p>
    <ProjectProperties client={client} projectId={data.projectId} projectName={projectName} fields={fields} onSave={async (id, value, previousSelection) => {
      try {
        cache.setQueryData(["project", workspaceId], await saveProjectField(client, workspaceId, data, id, value, previousSelection));
      } catch (error) {
        await details.refetch();
        throw error;
      }
    }} />
  </div>;
}
