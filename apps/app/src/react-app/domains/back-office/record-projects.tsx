import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react";
import { backOfficeRelationIds, builtInBackOfficeObject, z, type BackOfficeRecord, type BackOfficeValue } from "@legalwork/types/back-office";
import { Button } from "twenty-ui/primitives/input";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { toast } from "@/components/ui/sonner";
import { currentLocale, t } from "@/i18n";
import { workspaceProjectRoute } from "../../shell/workspace-routes";
import { useProjectSyncStore } from "../workspace/project-sync-store";
import { useBackOfficeNavigate } from "./back-office-navigation";
import type { BackOfficeDirectory } from "./api";
import { linkRecord, queryRecords } from "./record-pages";
import { ReverseRelation } from "./reverse-relation";

const linkedProjects = z.object({
  localProjects: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
  projects: z.array(z.object({ id: z.string(), name: z.string(), workspaceId: z.string().nullable(), canOpen: z.boolean().default(false) })),
});

function useLinkedProjects(client: LegalworkServerClient, state: BackOfficeDirectory, record: BackOfficeRecord, localCopy?: boolean) {
  return useQuery({
    queryKey: ["native-directory", client.baseUrl, state.directoryId, state.permissions.userId, state.permissions.replicaId, "projects", record.id, Boolean(localCopy)],
    meta: { liveBackOffice: true },
    queryFn: async () => linkedProjects.parse(await client.backOffice("/linked-projects/" + record.id + (localCopy ? "?localCopy=1" : ""))),
    refetchInterval: 30000,
  });
}

/** The project on this computer that a project's record is (its workspace), or null. */
export function useProjectWorkspace(client: LegalworkServerClient, recordId: string | null) {
  return useQuery({
    queryKey: ["back-office-project-workspace", client.baseUrl, recordId],
    enabled: recordId !== null,
    queryFn: async () => linkedProjects.parse(await client.backOffice("/linked-projects/" + recordId)).projects[0]?.workspaceId ?? null,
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

/** A project's own panel opens it. On a matter or client edit the project's corresponding relation. */
export function RecordProjects({ client, state, record, localCopy, saveProject, confirmMatter }: {
  client: LegalworkServerClient;
  state: BackOfficeDirectory;
  record: BackOfficeRecord;
  localCopy?: boolean;
  confirmMatter?: () => Promise<boolean>;
  saveProject?: (project: BackOfficeRecord, values: Record<string, BackOfficeValue>) => Promise<void>;
}) {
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
  const source = builtInBackOfficeObject(state.model, "projects");
  const field = source?.fields.find(f => f.type === "relation" && f.multiple && f.id === record.objectId && f.target === record.objectId);
  if (!source || !field) return null;
  if (query.isError) return <Button size="sm" variant="ghost" onClick={() => void query.refetch()}>{t("back_office.history.retry")}</Button>;
  const localProjects = query.data?.localProjects?.map(project => linkRecord({ objectId: "projects", id: project.id, title: project.name }));
  const change = async (id: string, add: boolean) => {
    if (localCopy) {
      const write = async (confirmedFollow: boolean) => z.object({ confirmFollow: z.boolean() }).parse(
        await client.backOffice("/linked-projects/" + record.id, { method: "POST", team: true, body: {
          directoryId: state.directoryId, expectedUserId: state.permissions.userId, expectedPrincipalKey: state.permissions.principalKey,
          projectId: id, localProject: localProjects?.some(project => project.id === id) ?? false, add, confirmedFollow,
        } }),
      );
      if ((await write(false)).confirmFollow && await confirmMatter?.()) await write(true);
      return;
    }
    // Read the current project, including its other matters/clients and sharing, before applying this one change.
    const { records } = await queryRecords({ client, directory: state }, { objectId: source.id, ids: [id], limit: 1 });
    const project = records.find(row => row.id === id);
    if (!project || !saveProject) throw new Error(t("back_office.update_failed"));
    const ids = backOfficeRelationIds(project.values[field.id]);
    if (ids.includes(record.id) === add) return;
    await saveProject(project, { [field.id]: add ? [...ids, record.id] : ids.filter(value => value !== record.id) });
  };
  return <ReverseRelation record={record} source={source} links={projects.map(p => ({ id: p.id, title: p.name }))}
    onOpen={project => {
      const workspace = projects.find(p => p.id === project.id)?.workspaceId;
      navigate(workspace ? workspaceProjectRoute(workspace) : "/back-office/projects?record=" + encodeURIComponent(project.id));
    }}
    localProjectChoices={localCopy ? localProjects : undefined}
    onChange={query.isSuccess && state.permissions.edit && (localCopy ? localProjects : saveProject) ? change : undefined}
    refresh={() => query.refetch()} />;
}
