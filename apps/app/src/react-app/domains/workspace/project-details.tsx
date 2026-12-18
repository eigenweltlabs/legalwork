import { projectFieldsSchema, type ProjectDetails, type ProjectField } from "@legalwork/types/workspace";
import { ProjectRemoteFolders } from "./project-remote-folders";
import { ProjectScheduledTasks } from "./project-scheduled-tasks";
import { ProjectPersonalisationSection } from "../settings/pages/project-personalisation-section";
import { useEffect, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, Ellipsis, Mic, Pencil, Pin, Settings2, Square, SquareArrowOutUpRight, SquareCheck, StickyNote, TableProperties, WandSparkles } from "lucide-react";
import { LegalworkServerError, type LegalworkServerClient, type LegalworkWorkspaceDirectoryEntry } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { ProjectProperties } from "./project-properties";
import { useProjectBackOffice } from "./project-record-field";
import { useProjectSyncStore } from "./project-sync-store";
import { useRecord } from "../back-office/record-pages";
import { ProjectMatterClients } from "./project-matter-clients";
import { DetailsPage, DetailsPages, DetailsRow, DetailsSection } from "./details-row";
import { ObjectIcon } from "../back-office/object-icon";
import { ProjectRecordValues } from "./project-record-values";
import { ProjectName } from "./project-name";
import { ProjectMetadata } from "./project-metadata";
import { ProjectNoteDialog, useProjectNotesFolder } from "./project-note-dialog";
import { ProjectTaskDialog } from "./project-task-dialog";
import { NextProjectDeadline } from "../calendar/upcoming-deadlines";
import { useRefreshProjectNotes } from "./project-notes-page";
import { useRequestPanelTab } from "../session/panel/panel-tab-destination";
import { backOfficeRecordTab } from "../session/panel/panel-tab-store";
import { ReviewNameDialog } from "../reviews/review-documents";
import { refreshReview, reviewTab } from "../reviews/review-list";
import { useRecorderStore } from "../recorder/recorder-store";
import { useProjectFavoritesStore } from "./project-favorites-store";
import { t } from "@/i18n";
import { projectErrorMessage } from "./project-errors";
import { ProjectPermissions, ProjectSyncNotice } from "./project-sync";
import { announceAppDataChanged } from "../apps/app-bridge";
import { PanelHeader } from "@/react-app/design-system/panel-chrome";
import { ClosePanelButton } from "./project-folders-panel";

async function saveProjectField(client: LegalworkServerClient, workspaceId: string, original: ProjectDetails, id: string,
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

/**
 * The project's details in the right-hand sidebar: its name, sharing,
 * matters and clients, next deadline and personalization. What the project
 * opens is under + in its tab strip.
 */
export function ProjectDetails(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  projectId: string;
  isRemoteWorkspace: boolean;
  active: boolean;
  onStartRecording: () => void;
  name: string;
  onOpenFile: (entry: LegalworkWorkspaceDirectoryEntry) => void;
  onRename?: (name: string) => Promise<boolean>;
  /** The window header's bar above the sidebar, where its title and buttons go as the Folders sidebar's do. */
  headerTarget?: HTMLElement | null;
  onClose?: () => void;
}) {
  const { client, workspaceId } = props;
  const navigate = useNavigate();
  const requestTab = useRequestPanelTab({ kind: "workspace", workspaceId: props.projectId });
  const [section, setSection] = useState<"edit" | "scheduled" | null>(null);
  const recordingActive = useRecorderStore((state) => Boolean(state.recording && state.recording.id !== state.dictationRecordingId));
  const recordingStarting = useRecorderStore((state) => state.starting || Boolean(state.importing) || Boolean(state.recording && state.recording.id === state.dictationRecordingId));
  const recordingFinalizing = useRecorderStore((state) => state.finalizing);
  const recordLabel = t(recordingFinalizing ? "recorder.finishing" : recordingActive ? "recorder.stop_recording" : "recorder.record");
  const isFavorite = useProjectFavoritesStore((state) => state.favoriteIds.includes(workspaceId));
  const toggleFavorite = useProjectFavoritesStore((state) => state.toggleFavorite);
  const favoriteLabel = t(isFavorite ? "sidebar.unpin_project" : "sidebar.pin_project");
  const queryClient = useQueryClient();
  const [noteOpen, setNoteOpen] = useState(false);
  const [creatingReview, setCreatingReview] = useState(false);
  const [taskOpen, setTaskOpen] = useState(false);
  const [editMetadata, setEditMetadata] = useState<ProjectDetails | null>(null);
  // What the details open is a page of the sidebar with a back button, not a dialog over the app.
  const [page, setPage] = useState<ReactNode>(null);
  const back = () => {
    setPage(null); setSection(null); setEditMetadata(null); setCreatingReview(false); setNoteOpen(false); setTaskOpen(false);
  };
  useEffect(back, [workspaceId, client.baseUrl]);
  const details = useQuery({
    queryKey: ["project", workspaceId],
    queryFn: () => client.getProjectDetails(workspaceId),
  });
  const notesFolder = useProjectNotesFolder(client, workspaceId);
  const refreshNotes = useRefreshProjectNotes(workspaceId);
  /** The project's own record in Back Office, once it is there: a colleague's copy waits for the one its owner's computer makes. */
  const backOffice = useProjectBackOffice(client);
  const recordPage = useRecord(backOffice.source, details.data?.projectId ?? null, "projects");
  const projectRecordId = recordPage.data?.records.some(record => record.id === details.data?.projectId && record.objectId === "projects") ? details.data?.projectId : undefined;
  const syncRole = useProjectSyncStore(state => state.roles[workspaceId]);
  const waitsForOwner = Boolean(details.data?.projectId && !projectRecordId && recordPage.isSuccess && syncRole === "member");
  const empty = (text: string, icon?: ReactNode) => <DetailsRow muted icon={icon} label={text} />;
  const paged = page !== null || section !== null || editMetadata !== null || creatingReview || (noteOpen && Boolean(notesFolder)) || taskOpen;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-sm" data-testid="project-details" aria-label={t("projects.details.title")}>
      <PanelHeader wrapActions headerTarget={props.headerTarget} title={props.name}>
        <Tooltip>
          <TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label={favoriteLabel} aria-pressed={isFavorite} onClick={() => toggleFavorite(workspaceId)}>
            <Pin className={cn("rotate-[32deg]", isFavorite && "fill-current text-foreground")} />
          </Button>} />
          <TooltipContent>{favoriteLabel}</TooltipContent>
        </Tooltip>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={t("projects.project_options")}><Ellipsis /></Button>} />
          <DropdownMenuContent align="end">
            {/* The project is edited as its record in Back Office, in a tab of its own. */}
            <DropdownMenuItem onClick={() => projectRecordId ? requestTab(backOfficeRecordTab("projects", projectRecordId, props.name)) : setSection("edit")}><Pencil />{t("projects.edit_project")}</DropdownMenuItem>
            <DropdownMenuItem disabled={!details.data} onClick={() => setEditMetadata(details.data ?? null)}><Settings2 />{t("projects.customize_connections")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => setSection("scheduled")}><CalendarClock />{t("projects.scheduled_tasks")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => navigate(`/settings/billing?project=${encodeURIComponent(workspaceId)}`)}><Settings2 />{t("back_office.billing.settings")}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => setCreatingReview(true)}><TableProperties />{t("projects.new_tabular_review")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => setNoteOpen(true)}><StickyNote />{t("projects.add_note")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => setTaskOpen(true)}><SquareCheck />{t("tasks.new_task")}</DropdownMenuItem>
            <DropdownMenuItem disabled={recordingStarting || recordingFinalizing} onClick={props.onStartRecording}>
              {recordingActive ? <Square className="text-red-9" fill="currentColor" /> : <Mic />}{recordLabel}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <ClosePanelButton onClose={props.onClose} />
      </PanelHeader>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <DetailsPages value={setPage}>
      {paged ? <DetailsPage onBack={back}>{page ?? <>
      <Dialog open={section !== null} onOpenChange={open => { if (!open) setSection(null); }}>
        <DialogContent className="@container/project-page max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogTitle>{t(section === "scheduled" ? "projects.scheduled_tasks" : "projects.edit_project")}</DialogTitle>
          {section === "edit" && <>
            {waitsForOwner && <Notice>{t("projects.record_waits_for_owner")}</Notice>}
            <ProjectName name={props.name} onRename={props.onRename} />
            <ProjectRemoteFolders client={client} workspaceId={workspaceId} />
            <div>
              {details.isPending ? <Notice>{t("projects.loading")}</Notice> : details.error ? <Notice error>{t("projects.failed")}</Notice> : details.data?.fields.length ? (
                <ProjectProperties key={workspaceId} client={client} projectId={details.data.projectId} projectName={props.name} className="grid gap-x-10 space-y-0 @min-[640px]/project-page:grid-cols-2" fields={details.data.fields} onSave={async (id, value, previousSelection) => {
                  if (!details.data) return;
                  try {
                    const data = await saveProjectField(client, workspaceId, details.data, id, value, previousSelection);
                    queryClient.setQueryData(["project", workspaceId], data);
                  } catch (error) {
                    await details.refetch();
                    throw error;
                  }
                }} />
              ) : null}
              {details.data && <ProjectRecordValues client={client} projectId={details.data.projectId} fields={details.data.fields} className="grid gap-x-10 space-y-0 @min-[640px]/project-page:grid-cols-2" />}
              {details.data && <ProjectMatterClients client={client} fields={details.data.fields} projectId={details.data.projectId} />}
            </div>
          </>}
          {section === "scheduled" && <ProjectScheduledTasks client={client} workspaceId={workspaceId} active={props.active} />}
        </DialogContent>
      </Dialog>
      {creatingReview && <ReviewNameDialog client={client} workspaceId={workspaceId} onClose={() => setCreatingReview(false)} onSaved={review => {
        void refreshReview(queryClient, workspaceId, review);
        requestTab(reviewTab(review.id, review.name));
      }} />}
      {noteOpen && notesFolder ? <ProjectNoteDialog client={client} workspaceId={workspaceId} folder={notesFolder} onClose={() => setNoteOpen(false)} onSaved={refreshNotes} /> : null}
      {taskOpen ? <ProjectTaskDialog client={client} workspaceId={workspaceId} onClose={() => setTaskOpen(false)} /> : null}
      <Dialog open={editMetadata !== null} onOpenChange={open => { if (!open) setEditMetadata(null); }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader><DialogTitle>{t("projects.customize_connections")}</DialogTitle><DialogDescription>{t("projects.customize_connections_hint")}</DialogDescription></DialogHeader>
          {editMetadata ? <ProjectMetadata client={client} details={editMetadata} onCancel={() => setEditMetadata(null)} onReload={async () => {
            const data = await client.getProjectDetails(workspaceId);
            queryClient.setQueryData(["project", workspaceId], data);
            setEditMetadata(data);
            return data;
          }} onSave={async (fields) => {
            const data = await client.updateProjectDetails(workspaceId, { revision: editMetadata.revision, fields });
            queryClient.setQueryData(["project", workspaceId], data);
            announceAppDataChanged("project");
            setEditMetadata(null);
          }} /> : null}
        </DialogContent>
      </Dialog>
      </>}</DetailsPage> : <>
      {/* Notices about the project, when there are any, above its sections. */}
      <div className="peer flex flex-col gap-2.5 px-5 pt-3 pb-3 empty:hidden">
        {!props.isRemoteWorkspace && <ProjectSyncNotice client={client} workspaceId={workspaceId} onOpenFile={props.onOpenFile} />}
        {details.error && <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
          {projectErrorMessage(details.error)}
          <Button variant="outline" size="sm" disabled={details.isFetching} onClick={() => void details.refetch()}>{t("workspace_files.try_again")}</Button>
        </div>}
      </div>

      <DetailsSection className="peer-empty:border-t-0" title={t("sidebar.backOffice")} action={projectRecordId && <Tooltip>
        <TooltipTrigger render={<Button variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label={t("projects.details.open_back_office")}
          onClick={() => requestTab(backOfficeRecordTab("projects", projectRecordId, props.name))}><SquareArrowOutUpRight /></Button>} />
        <TooltipContent>{t("projects.details.open_back_office")}</TooltipContent>
      </Tooltip>}>
        {details.data ? <ProjectMatterClients linksOnly client={client} fields={details.data.fields} projectId={details.data.projectId}
          empty={empty(t("projects.details.no_records"), <ObjectIcon id="matters" />)}
          onOpenRecord={(objectId, id, name) => requestTab(backOfficeRecordTab(objectId, id, name))} /> : empty(t("projects.loading"))}
      </DetailsSection>
      {!props.isRemoteWorkspace && <DetailsSection title={t("projects.details.permissions")}>
        <ProjectPermissions client={client} workspaceId={workspaceId} projectName={props.name} />
      </DetailsSection>}
      <DetailsSection title={t("projects.next_deadline")}>
        <NextProjectDeadline client={client} workspaceId={workspaceId} projectId={props.projectId} projectName={props.name}
          empty={empty(t("projects.details.no_deadline"), <CalendarClock />)} />
      </DetailsSection>
      <DetailsSection title={t("personalisation.project_prompt_menu")}>
        <DetailsRow icon={<WandSparkles />} label={t("projects.details.personalise")} onClick={() => setPage(<Dialog open>
          <DialogContent>
            <DialogHeader><DialogTitle>{t("personalisation.project_prompt_menu")}</DialogTitle><DialogDescription>{props.name}</DialogDescription></DialogHeader>
            <ProjectPersonalisationSection client={client} workspaceId={workspaceId} projectName={props.name} active />
          </DialogContent>
        </Dialog>)} />
      </DetailsSection>
      </>}
      </DetailsPages>
      </div>
    </div>
  );
}

function Notice(props: { children: ReactNode; error?: boolean }) {
  return <p role={props.error ? "alert" : undefined} className={cn("py-4 text-sm leading-5", props.error ? "text-destructive" : "text-muted-foreground")}>{props.children}</p>;
}
