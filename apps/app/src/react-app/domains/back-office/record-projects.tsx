import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react";
import { z } from "@legalwork/types/back-office";
import type { BackOfficeRecord } from "@legalwork/types/back-office";
import { Button } from "twenty-ui/primitives/input";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { toast } from "@/components/ui/sonner";
import { currentLocale, t } from "@/i18n";
import { workspaceCalendarRoute, workspaceProjectRoute, workspaceTasksRoute } from "../../shell/workspace-routes";
import { useProjectSyncStore } from "../workspace/project-sync-store";
import { useBackOfficeNavigate } from "./back-office-navigation";
import type { BackOfficeDirectory } from "./api";
import { LinkedProperty } from "./linked-property";
import { ObjectIcon } from "./object-icon";

const linkedProjects = z.object({
  projects: z.array(z.object({ id: z.string(), name: z.string(), workspaceId: z.string().nullable(), canOpen: z.boolean().default(false) })),
  // A matter's: the open tasks and coming deadlines of its projects on this computer.
  work: z.array(z.object({ kind: z.enum(["task", "deadline"]), id: z.string(), title: z.string(), date: z.string().nullable(), workspaceId: z.string(), project: z.string() })).default([]),
});

function useLinkedProjects(client: LegalworkServerClient, state: BackOfficeDirectory, record: BackOfficeRecord, localCopy?: boolean) {
  return useQuery({
    queryKey: ["native-directory", client.baseUrl, state.directoryId, state.permissions.userId, state.permissions.replicaId, "projects", record.id, Boolean(localCopy)],
    meta: { liveBackOffice: true },
    queryFn: async () => linkedProjects.parse(await client.backOffice("/linked-projects/" + record.id + (localCopy ? "?localCopy=1" : ""))),
    refetchInterval: 30000,
  });
}

/** Open project: a project not on this computer (a matter's automatic project, one shared with me) set up here, then shown. */
function OpenProject({ client, projectId }: { client: LegalworkServerClient; projectId: string }) {
  const navigate = useBackOfficeNavigate(), cache = useQueryClient();
  const [busy, setBusy] = useState(false);
  const open = async () => {
    setBusy(true);
    try {
      const list = await client.openRecordProject({ projectId, templateLanguage: currentLocale() });
      useProjectSyncStore.getState().refresh();
      await cache.invalidateQueries({ queryKey: ["native-directory", client.baseUrl] });
      if (list.activeId) navigate(workspaceProjectRoute(list.activeId));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("back_office.create.failed"));
    } finally {
      setBusy(false);
    }
  };
  return <Button size="sm" variant="ghost" disabled={busy} startIcon={<ArrowUpRight size={14} />} onClick={() => void open()}>{t("projects.open_project")}</Button>;
}

/**
 * A matter's or client's projects, each opening its project when it is on this
 * computer, else its record (with Open project for who may edit it). On a
 * project's own record: the way to the project.
 */
export function RecordProjects({ client, state, record, localCopy }: { client: LegalworkServerClient; state: BackOfficeDirectory; record: BackOfficeRecord; localCopy?: boolean }) {
  const navigate = useBackOfficeNavigate();
  const query = useLinkedProjects(client, state, record, localCopy);
  const projects = query.data?.projects ?? [];
  if (record.objectId === "projects") {
    const [project] = projects;
    if (!query.isSuccess) return null;
    return <div className="bo-native-links">
      {project?.workspaceId
        ? <Button size="sm" variant="ghost" startIcon={<ArrowUpRight size={14} />} onClick={() => navigate(workspaceProjectRoute(project.workspaceId ?? ""))}>{t("projects.open_project")}</Button>
        : project?.canOpen ? <OpenProject client={client} projectId={project.id} />
        : <span className="bo-muted">{t("back_office.record_projects.not_here")}</span>}
    </div>;
  }
  return <LinkedProperty label={t("back_office.projects.plural")} icon={<ObjectIcon id="projects" size={13} />}>
    <div className="bo-linked-values">
      {query.isError && <Button size="sm" variant="ghost" onClick={() => void query.refetch()}>{t("back_office.history.retry")}</Button>}
      {query.isSuccess && !projects.length && <span className="bo-muted">{t("back_office.record_projects.none")}</span>}
      {projects.map(project => <div className="bo-linked-value" key={project.id}>
        <button type="button" className="bo-linked-chip" title={project.name}
          onClick={() => navigate(project.workspaceId ? workspaceProjectRoute(project.workspaceId) : "/back-office/projects?record=" + encodeURIComponent(project.id))}>
          <ObjectIcon id="projects" size={13} /><span>{project.name}</span>
        </button>
        {!project.workspaceId && <span className="bo-muted">{t("back_office.record_projects.elsewhere")}</span>}
        {!project.workspaceId && project.canOpen && <OpenProject client={client} projectId={project.id} />}
      </div>)}
    </div>
  </LinkedProperty>;
}

/**
 * Under a matter's "Tasks and deadlines": the open tasks and coming deadlines
 * of its projects on this computer, each naming its project and opening it
 * there; the projects not on this computer in one line. Only what is here.
 */
export function MatterProjectWork({ client, state, record, localCopy }: { client: LegalworkServerClient; state: BackOfficeDirectory; record: BackOfficeRecord; localCopy?: boolean }) {
  const navigate = useBackOfficeNavigate();
  const query = useLinkedProjects(client, state, record, localCopy);
  if (!query.isSuccess) return null;
  const { work, projects } = query.data;
  const away = projects.filter(project => !project.workspaceId).map(project => project.name);
  if (!work.length && !away.length) return null;
  return <div className="bo-related-work" aria-label={t("back_office.record_projects.work")}>
    {work.map(row => <div className="bo-linked-value" key={row.kind + row.id}>
      <button type="button" className="bo-linked-chip" title={row.title} onClick={() => navigate(row.kind === "task" ? workspaceTasksRoute(row.workspaceId) : workspaceCalendarRoute(row.workspaceId))}>
        <ObjectIcon id={row.kind === "task" ? "tasks" : "calendarEntries"} size={13} /><span>{row.title}</span>
      </button>
      <span className="bo-muted">{[row.project, row.date].filter(Boolean).join(" · ")}</span>
    </div>)}
    {away.length ? <p className="bo-muted">{t("back_office.record_projects.work_elsewhere", { names: away.join(", ") })}</p> : null}
  </div>;
}
