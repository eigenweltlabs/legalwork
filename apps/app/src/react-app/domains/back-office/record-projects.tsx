import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react";
import { z } from "@legalwork/types/back-office";
import type { BackOfficeRecord } from "@legalwork/types/back-office";
import { Button } from "twenty-ui/primitives/input";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { workspaceProjectRoute } from "../../shell/workspace-routes";
import { useBackOfficeNavigate } from "./back-office-navigation";
import type { BackOfficeState } from "./api";
import { ObjectIcon } from "./object-icon";

const linkedProjects = z.object({ projects: z.array(z.object({ id: z.string(), name: z.string(), workspaceId: z.string().nullable() })) });

/**
 * A matter's or client's projects, each opening its project when it is on this
 * computer, else its record. On a project's own record: the way to the project.
 */
export function RecordProjects({ client, state, record }: { client: LegalworkServerClient; state: BackOfficeState; record: BackOfficeRecord }) {
  const navigate = useBackOfficeNavigate();
  const query = useQuery({
    queryKey: ["native-directory", client.baseUrl, state.directoryId, state.permissions.userId, state.permissions.replicaId, "projects", record.id],
    meta: { liveBackOffice: true },
    queryFn: async () => linkedProjects.parse(await client.backOffice("/linked-projects/" + record.id)).projects,
    refetchInterval: 30000,
  });
  const projects = query.data ?? [];
  if (record.objectId === "projects") {
    const workspaceId = projects[0]?.workspaceId;
    if (!query.isSuccess) return null;
    return <div className="bo-native-links">
      {workspaceId
        ? <Button size="sm" variant="ghost" startIcon={<ArrowUpRight size={14} />} onClick={() => navigate(workspaceProjectRoute(workspaceId))}>{t("projects.open_project")}</Button>
        : <span className="bo-muted">{t("back_office.record_projects.not_here")}</span>}
    </div>;
  }
  return <div className="bo-native-links">
    <div className="bo-schema-heading"><strong>{t("back_office.projects.plural")}</strong></div>
    {query.isError && <Button size="sm" variant="ghost" onClick={() => void query.refetch()}>{t("back_office.history.retry")}</Button>}
    {query.isSuccess && !projects.length && <span className="bo-muted">{t("back_office.record_projects.none")}</span>}
    {projects.map(project => <div className="bo-native-link" key={project.id}>
      <Button size="sm" variant="ghost" startIcon={<ObjectIcon id="projects" size={14} />}
        onClick={() => navigate(project.workspaceId ? workspaceProjectRoute(project.workspaceId) : "/back-office/projects?record=" + encodeURIComponent(project.id))}>
        {project.name}
      </Button>
      {!project.workspaceId && <span className="bo-muted">{t("back_office.record_projects.elsewhere")}</span>}
    </div>)}
  </div>;
}
