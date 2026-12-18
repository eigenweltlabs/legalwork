/** @jsxImportSource react */
/**
 * Tasks — the firm's work list on this machine.
 *
 * An inbox, so it reads like one: the queue on the left, the open task on the
 * right, and the list stays put while a legal assistant works down it. Below
 * 880 px of pane width the two stack, list first, with a way back. Status,
 * including the trash, is one selector alongside the other filter chips.
 *
 * Tasks live in the LegalWork server's own store, so the pane works with no
 * Eigenwelt account: tasks are filed, edited, annotated and trashed here. A
 * connected firm additionally gets what arrived at its intake addresses, and
 * everything is synced with the firm's account in the background. The user is
 * not asked to care about that: a connection problem explains that local work
 * remains safe, and the refresh button quietly runs another round.
 *
 * Deliberately small otherwise: no sub-tasks, labels, cycles, saved views or
 * drag ordering; this is a queue to work through, not a project tracker.
 *
 * The shared surface also renders a project's filtered list, either on its
 * Tasks page or embedded in Home. Project links do not duplicate task data.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { projectViewTab } from "../session/panel/panel-tab-store";
import { useRequestOpenTask, useRequestPanelTab } from "../session/panel/panel-tab-destination";
import { ArtifactPanel } from "../session/artifacts/artifact-panel";
import {
  ArrowDownWideNarrow,
  ArrowUpRight,
  AtSign,
  ChevronDown,
  CloudOff,
  FolderOpen,
  ListFilter,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Tags,
  UserRound,
  type LucideIcon,
} from "lucide-react";

import { Dialog, DialogTitle } from "@/components/ui/dialog";
import { ItemDialogContent } from "@/react-app/design-system/item-detail";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem } from "@/components/ui/context-menu";
import { ListPagination } from "@/components/list-pagination";
import { SectionHeading, Surface } from "@/react-app/design-system/surface";
import { FilterSelect as SortFilterChip } from "@/components/filter-select";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/components/ui/sonner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type {
  LegalworkTask,
  LegalworkTaskAttachment,
  LegalworkServerClient,
} from "@/app/lib/legalwork-server";
import type { ModelRef } from "@/app/types";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { projectErrorMessage } from "../workspace/project-errors";
import type { RouteWorkspace } from "@/react-app/shell/route-workspaces";
import {
  StartWorkflowDialog,
  type StartTaskMode,
  type StartWorkflowSelection,
} from "./start-workflow-dialog";
import { importViewerFile } from "@/react-app/domains/session/panel/import-viewer-file";
import { storageFileDragToFile } from "@/app/lib/storage-file-drag";
import { NewTaskDialog } from "./new-task-dialog";
import { startTaskWorkflow } from "./start-workflow";
import { artifactDocumentKey, hasUnsavedSessionDocument } from "../session/artifacts/docx-document-state";
import { createTaskAttachmentState } from "./task-attachment-state";
import { TaskDetail } from "./task-detail";
import { getTaskDraft, retainTaskDraftScope, taskDraftScope } from "./task-draft-cache";
import { LinkProjectTaskDialog } from "./link-project-task-dialog";
import { TASK_STATUSES, taskMemberOptions, taskStatusLabel } from "./task-format";
import { OptionText } from "./task-glyphs";
import { TaskList, type TaskListGroup } from "./task-list";
import { useTaskRunStore, type TaskLocalRun } from "./task-run-store";
import {
  TASK_FILTER_ASSIGNEE_ME as ASSIGNEE_ME,
  useTaskFilterStore,
  type TaskSortKey as SortKey,
  type TaskStatusValue,
} from "./task-filter-store";
import {
  flattenTaskPages,
  useCreateTask,
  useDeleteTask,
  useDeleteTaskAttachment,
  useRestoreTask,
  useRunTaskSync,
  useTask,
  useTaskAccess,
  useTaskEndpoints,
  useTaskMembers,
  useTaskSyncStatus,
  useTaskTags,
  useTasks,
  useResolveTaskConflict,
  useUpdateTask,
  useUploadTaskAttachments,
  type TaskQuery,
} from "./tasks-queries";

const HOME_PAGE_SIZE = 6;
const HOME_TASK_STATUSES = ["open", "in_progress"] as const satisfies readonly TaskStatusValue[];

export type TasksPaneProps = {
  /** A bounded Home list that opens the full task viewer in a modal. */
  embedded?: boolean;
  onViewAll?: () => void;
  /** Restricts the shared list and new tasks to one project. */
  projectId?: string;
  /** Project views open the existing task viewer without leaving the project. */
  detailMode?: "inline" | "panel";
  /** The local LegalWork server, which holds the task store (and the firm connection). */
  client: LegalworkServerClient | null;
  /** Transport only: which server instance the call goes to. */
  workspaceId: string;
  /** Local server handle, used to reach the folder a run happens in. */
  baseUrl: string;
  token: string;
  /** Folders offered as a local run target. */
  workspaces: RouteWorkspace[];
  /** Model a seeded run uses, mirroring what a normal chat send would pick. */
  defaultModel: ModelRef | null;
  /** Reveal a local run's session in the chat view. */
  onOpenSession: (workspaceId: string, sessionId: string) => void;
  /**
   * A task to show, asked for from outside (a task notification, see
   * tasks-pane-request.ts); a null id shows the list. `at` makes a repeat
   * ask distinct.
   */
  onOpenInProject?: (projectId: string, task: LegalworkTask) => void;
  openTask?: { id: string | null; at: number } | null;
};

export function TasksPane(props: TasksPaneProps) {
  const draftScope = taskDraftScope(props.client?.baseUrl ?? props.baseUrl, props.workspaceId, props.projectId, Boolean(props.embedded));
  useEffect(() => retainTaskDraftScope(draftScope), [draftScope]);
  const requestOpenTask = useRequestOpenTask();
  const requestPanelTab = useRequestPanelTab();
  const viewAll = props.detailMode === "panel" ? () => requestPanelTab(projectViewTab("tasks", t("projects.tasks"))) : props.onViewAll;
  const attachments = useMemo(() => createTaskAttachmentState(props.workspaceId, draftScope), [props.workspaceId, draftScope]);
  const attachment = useSyncExternalStore(attachments.subscribe, attachments.getSnapshot, attachments.getSnapshot);
  const attachmentRequest = useRef(0);
  const detailMode = props.embedded ? "modal" : props.detailMode;
  const detailRef = useRef<HTMLDivElement>(null);
  const context = { client: props.client, workspaceId: props.workspaceId };
  const access = useTaskAccess(context);

  const view = useTaskFilterStore((state) => state.view);
  const setView = useTaskFilterStore((state) => state.setView);
  const assignees = useTaskFilterStore((state) => state.assignees);
  const setAssignees = useTaskFilterStore((state) => state.setAssignees);
  const statuses = useTaskFilterStore((state) => state.statuses);
  const setStatuses = useTaskFilterStore((state) => state.setStatuses);
  const endpointIds = useTaskFilterStore((state) => state.endpointIds);
  const setEndpointIds = useTaskFilterStore((state) => state.setEndpointIds);
  const selectedTags = useTaskFilterStore((state) => state.tags);
  const setSelectedTags = useTaskFilterStore((state) => state.setTags);
  const sort = useTaskFilterStore((state) => state.sort);
  const setSort = useTaskFilterStore((state) => state.setSort);
  const clearFilters = useTaskFilterStore((state) => state.clear);
  const [selectedTaskId, selectTaskId] = useState<string | null>(null);
  const setSelectedTaskId = useCallback((id: string | null) => attachments.closeThen(() => {
    attachmentRequest.current++;
    selectTaskId(id);
  }), [attachments]);
  const attachmentTab = attachment?.taskId === selectedTaskId ? attachment.tab : null;
  const [startMode, setStartMode] = useState<StartTaskMode | null>(null);
  const [starting, setStarting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [linking, setLinking] = useState(false);
  const inTrash = !props.embedded && view === "trash";
  // A project's Tasks tab is this page with the project filter preselected; the
  // filter stays visible so the user sees the scope and can widen or switch it.
  const [projectFilter, setProjectFilter] = useState(props.projectId ?? "");
  useEffect(() => setProjectFilter(props.projectId ?? ""), [props.projectId]);
  const projectId = props.embedded ? props.projectId : projectFilter || undefined;
  const [page, setPage] = useState(0);

  const openTask = props.openTask;
  useEffect(() => {
    if (!openTask) return;
    setView("tasks");
    setSelectedTaskId(openTask.id);
  }, [openTask, setView, setSelectedTaskId]);

  const query = useMemo<TaskQuery>(() => {
    // Home always shows this project's open work, independently of the full
    // page's filters. Finished tasks stay on the Tasks page.
    if (props.embedded) return { projectId: props.projectId, statuses: [...HOME_TASK_STATUSES], sort: "updated", order: "desc" };
    const resolvedAssignees = [...new Set(assignees
      .map((assignee) => assignee === ASSIGNEE_ME ? access.accountUserId : assignee)
      .filter((assignee): assignee is string => Boolean(assignee)))];
    return {
      ...(projectId ? { projectId } : {}),
      ...(resolvedAssignees.length ? { assignees: resolvedAssignees } : {}),
      ...(statuses.length && !inTrash ? { statuses } : {}),
      ...(endpointIds.length ? { endpointIds } : {}),
      ...(selectedTags.length ? { tags: selectedTags } : {}),
      ...(inTrash ? { deleted: "only" as const } : {}),
      sort: inTrash ? "updated" : sort,
      // Created and updated read newest-first. Due dates read soonest-first,
      // and priority carries its own documented order in the store.
      ...((sort === "priority" || sort === "due") && !inTrash ? {} : { order: "desc" as const }),
    };
  }, [access.accountUserId, assignees, endpointIds, inTrash, selectedTags, sort, statuses, projectId, props.embedded]);

  const tasksQuery = useTasks(context, query);
  const membersQuery = useTaskMembers(context);
  const tagsQuery = useTaskTags(context);
  const endpointsQuery = useTaskEndpoints(context);
  const syncQuery = useTaskSyncStatus(context);
  const detailQuery = useTask(context, selectedTaskId);
  const runSync = useRunTaskSync(context);
  const createTask = useCreateTask(context);
  const updateTask = useUpdateTask(context);
  const resolveConflict = useResolveTaskConflict(context);
  const deleteTask = useDeleteTask(context);
  const restoreTask = useRestoreTask(context);
  const uploadAttachments = useUploadTaskAttachments(context);
  const deleteAttachment = useDeleteTaskAttachment(context);

  const tasks = flattenTaskPages(tasksQuery.data?.pages);
  const currentPage = Math.min(page, Math.max(0, Math.ceil(tasks.length / HOME_PAGE_SIZE) - 1));
  const visibleTasks = props.embedded ? tasks.slice(currentPage * HOME_PAGE_SIZE, (currentPage + 1) * HOME_PAGE_SIZE) : tasks;
  const changePage = async (next: number) => {
    if (tasksQuery.isFetchingNextPage) return;
    if ((next + 1) * HOME_PAGE_SIZE > tasks.length && tasksQuery.hasNextPage) {
      const result = await tasksQuery.fetchNextPage();
      if (result.isError) { toast.error(t("tasks.load_failed")); return; }
    }
    setPage(next);
  };
  const members = membersQuery.data ?? [];
  const tags = tagsQuery.data ?? [];
  const recordRun = useTaskRunStore((state) => state.recordRun);

  /** The server derives this list from every visible local task, independently
   * of the active facets, so choosing one address never hides the others. */
  const endpointOptions = useMemo(() => {
    const options = (endpointsQuery.data ?? []).map((endpoint) => ({ value: endpoint.id, label: endpoint.name }));
    for (const selected of endpointIds) {
      if (!options.some((option) => option.value === selected)) options.push({ value: selected, label: selected });
    }
    return options;
  }, [endpointIds, endpointsQuery.data]);
  const projectOptions = useMemo(() => {
    const options = [{ value: "all", label: t("tasks.project_all") }, ...props.workspaces
      .map((workspace) => ({ value: workspace.id, label: workspace.displayNameResolved || workspace.id }))];
    if (projectFilter && !options.some((option) => option.value === projectFilter)) options.push({ value: projectFilter, label: projectFilter });
    return options;
  }, [projectFilter, props.workspaces]);

  // "All" keeps the queue legible by sectioning it: what needs attention on
  // top, finished work at the bottom, in the chosen order within each.
  const groups = useMemo<TaskListGroup[] | null>(() => {
    if (props.embedded || statuses.length === 1 || inTrash) return null;
    return TASK_STATUSES.map((status) => ({
      status,
      tasks: tasks.filter((task) => task.status === status),
    })).filter((group) => group.tasks.length > 0);
  }, [inTrash, statuses.length, tasks, props.embedded]);

  // Open the detail from the row already in hand so the click is instant; the
  // fetch only adds the submission, the history and any field changed meanwhile.
  const selectedTask =
    detailQuery.data?.task ?? tasks.find((task) => task.id === selectedTaskId) ?? null;
  const selectedDraft = selectedTask && detailMode !== "panel" ? getTaskDraft(draftScope, props.workspaceId, selectedTask) : undefined;
  const filtered = !props.embedded && (assignees.length > 0 || endpointIds.length > 0 || selectedTags.length > 0 || statuses.length > 0 || inTrash);
  const syncing = runSync.isPending;
  const refreshing = syncing || (tasksQuery.isFetching && !tasksQuery.isFetchingNextPage);
  const busy = deleteTask.isPending || restoreTask.isPending || starting;
  // Sync trouble never blocks the local store. Keep service details out of the
  // interface and tell the user what matters: their tasks remain usable.
  const syncError = syncQuery.data?.connected ? syncQuery.data.error : null;
  const paused = syncQuery.data?.connected ? syncQuery.data.paused ?? null : null;
  // Signed out after being signed in: the firm's tasks are in its account,
  // not gone — the empty list says so rather than looking like a fresh start.
  const emptyHint =
    syncQuery.data && !syncQuery.data.connected && syncQuery.data.signedOut ? t("tasks.empty_signed_out_body") : null;

  const switchView = (next: "tasks" | "trash") => attachments.closeThen(() => {
    setView(next);
    setSelectedTaskId(null);
  });

  const refresh = () => {
    // A connected firm gets a real round trip; otherwise the store is re-read.
    if (syncQuery.data?.connected) {
      runSync.mutate(undefined, {
        onError: () => toast.info(t("tasks.sync_unavailable"), { description: t("tasks.sync_unavailable_detail") }),
      });
      return;
    }
    void tasksQuery.refetch();
    // The open task reads its own query first, so a list-only refresh would
    // leave it showing what it had.
    if (selectedTaskId) void detailQuery.refetch();
  };

  const create = (input: Parameters<typeof createTask.mutate>[0]) => {
    createTask.mutate({ ...input, ...(projectId ? { projectId } : {}) }, {
      onSuccess: task => {
        setCreating(false);
        if (detailMode === "panel") requestOpenTask(task.id, task.title, { preview: false });
        else setSelectedTaskId(task.id);
        if (props.embedded) setPage(0);
        if (inTrash) switchView("tasks");
      },
      onError: (error) => toast.error(t("tasks.create_failed"), { description: error instanceof Error ? error.message : undefined }),
    });
  };

  const remove = (task: LegalworkTask) => attachments.closeThen(() => {
    deleteTask.mutate(task.id, {
      onSuccess: () => {
        setSelectedTaskId(null);
        toast.success(t("tasks.deleted_toast"));
      },
      onError: (error) => toast.error(t("tasks.delete_failed"), { description: error instanceof Error ? error.message : undefined }),
    });
  });

  const restore = (task: LegalworkTask) => {
    restoreTask.mutate(task.id, {
      onSuccess: () => switchView("tasks"),
      onError: (error) => toast.error(t("tasks.restore_failed"), { description: error instanceof Error ? error.message : undefined }),
    });
  };

  const downloadAttachment = async (task: LegalworkTask, attachment: LegalworkTaskAttachment) => {
    if (!props.client) return;
    const file = await props.client.downloadTaskAttachment(props.workspaceId, task.id, attachment.id);
    const url = URL.createObjectURL(new Blob([file.data], { type: attachment.contentType }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = attachment.filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  /**
   * Show an attachment in the side panel. The viewers read workspace files, so
   * the bytes become a working copy under .legalwork/tmp/ in the folder the app
   * is on (the same copy a file dropped on the panel gets), then the page opens
   * it in the matching viewer.
   */
  const openAttachment = async (task: LegalworkTask, attachment: LegalworkTaskAttachment) => {
    if (!props.client || !props.workspaceId) throw new Error(t("side_panel.wait_for_workspace"));
    const request = ++attachmentRequest.current;
    const file = await props.client.downloadTaskAttachment(props.workspaceId, task.id, attachment.id);
    const copy = new File([file.data], attachment.filename, { type: attachment.contentType });
    const tab = await importViewerFile(props.client, props.workspaceId, copy);
    if (request !== attachmentRequest.current) return;
    if (detailMode === "panel") requestPanelTab(tab);
    else attachments.open({ taskId: task.id, tab });
  };

  const startRun = async (task: LegalworkTask, selection: StartWorkflowSelection) => {
    if (!props.client) return;
    setStarting(true);
    try {
      const result = await startTaskWorkflow({
        relay: { client: props.client, workspaceId: props.workspaceId },
        task,
        workspace: selection.workspace,
        baseUrl: props.baseUrl,
        token: props.token,
        workflowName: selection.workflowName,
        model: props.defaultModel,
      });
      const run: TaskLocalRun = {
        workspaceId: result.workspaceId,
        sessionId: result.sessionId,
        startedAt: Date.now(),
        workflowName: selection.workflowName,
        taskTitle: task.title,
      };
      recordRun(task.id, run);
      setStartMode(null);
      void tasksQuery.refetch();
      void detailQuery.refetch();
      props.onOpenSession(run.workspaceId, run.sessionId);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t(selection.workflowName ? "tasks.run_failed" : "tasks.session_failed"),
      );
    } finally {
      setStarting(false);
    }
  };

  const countLabel = tasksQuery.data && tasks.length
    ? tasksQuery.hasNextPage
      ? t("tasks.count_more", { count: tasks.length })
      : t("tasks.count", { count: tasks.length })
    : null;
  const requestRun = (task: LegalworkTask, mode: StartTaskMode) => attachments.closeThen(() => {
    setSelectedTaskId(task.id);
    const project = task.projectId ? props.workspaces.find((workspace) => workspace.id === task.projectId) : null;
    if (task.projectId && !project) {
      toast.error(t("tasks.linked_project_unavailable"));
      return;
    }
    if (project && mode === "session") { void startRun(task, { workspace: project, workflowName: null }); return; }
    setStartMode(mode);
  });
  const showingDetail = selectedTask !== null && detailMode !== "panel" && detailMode !== "modal";
  const selectTask = (id: string) => {
    setSelectedTaskId(id);
    if (detailMode === "panel") requestOpenTask(id, tasks.find((task) => task.id === id)?.title ?? t("tasks.title"));
  };

  const pageLayout = !props.embedded && !showingDetail;
  const selectedProjectId = selectedTask?.projectId;
  const onOpenInProject = props.onOpenInProject;
  const openSelectedTask = selectedTask && selectedProjectId && onOpenInProject ? () => {
    if (hasUnsavedSessionDocument(draftScope, `task:${selectedTask.id}`)) { toast.info(t("workspace.finish_task_edit")); return; }
    attachments.closeThen(() => onOpenInProject(selectedProjectId, selectedTask));
  } : undefined;
  const detail = selectedTask && detailMode !== "panel" ? (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      {openSelectedTask && (!props.projectId || attachmentTab) && <div className={cn("flex justify-end px-4 pt-2", detailMode === "modal" && "pe-12")}><Button variant="ghost" size="sm" onClick={openSelectedTask}>{t(props.projectId ? "workspace.open_task_tab" : "workspace.open_in_project")}</Button></div>}
      {attachmentTab && <div className="flex min-h-0 flex-1 flex-col"><Button variant="ghost" size="sm" className="self-start" onClick={() => attachments.closeThen()}>{t("workspace.back_to_task")}</Button><ArtifactPanel tab={attachmentTab} sessionId={draftScope} client={props.client} workspaceId={props.workspaceId} workspaceRoot={props.workspaces.find(workspace => workspace.id === props.workspaceId)?.path ?? ""} onClose={() => attachments.closeThen()} /></div>}
      <div className={attachmentTab ? "hidden" : "flex min-h-0 flex-1 flex-col"}><TaskDetail
        key={selectedTask.id}
        client={props.client}
        inDialog={detailMode === "modal"}
        inPanel={detailMode === "modal"}
        draft={selectedDraft}
        draftKey={artifactDocumentKey(props.workspaceId, draftScope, `task:${selectedTask.id}`)}
        saving={updateTask.isPending || resolveConflict.isPending}
        task={selectedTask}
        projects={props.workspaces.map((workspace) => ({ id: workspace.id, name: workspace.displayNameResolved }))}
        submission={detailQuery.data?.submission}
        notes={detailQuery.data?.notes ?? []}
        submissionPending={detailQuery.isLoading}
        members={members}
        tagSuggestions={tags}
        busy={busy}
        accountUserId={access.accountUserId}
        onBack={() => setSelectedTaskId(null)}
        onOpenTaskTab={props.projectId ? openSelectedTask : undefined}
        onPatch={async (patch) => {
          const result = await updateTask.mutateAsync({ taskId: selectedTask.id, patch });
          selectedDraft?.reconcile(result.task);
          return result;
        }}
        conflicts={detailQuery.data?.conflicts}
        onResolveConflict={(choice) => resolveConflict.mutateAsync({ taskId: selectedTask.id, choice })}
        onDelete={() => remove(selectedTask)}
        onRestore={() => restore(selectedTask)}
        onStartWorkflow={() => requestRun(selectedTask, "workflow")}
        onStartSession={() => requestRun(selectedTask, "session")}
        onOpenSession={(link) => props.onOpenSession(link.workspaceId, link.sessionId)}
        onDownloadAttachment={(attachment) => downloadAttachment(selectedTask, attachment)}
        onOpenAttachment={(attachment) => openAttachment(selectedTask, attachment)}
        onUploadAttachments={(files) => uploadAttachments.mutateAsync({ taskId: selectedTask.id, files })}
        onUploadStorageAttachment={async (storageFile) => {
          if (!props.client) throw new Error(t("tasks.upload_failed"));
          const file = await storageFileDragToFile(props.client, props.workspaceId, storageFile);
          return uploadAttachments.mutateAsync({ taskId: selectedTask.id, files: [file] });
        }}
        onRemoveAttachment={(attachment) => deleteAttachment.mutateAsync({ taskId: selectedTask.id, attachmentId: attachment.id })}
      /></div>
    </section>
  ) : null;

  return (
    // Center the list at a readable width until a task is opened. Then the pane splits
    // at 880 px of its own width (a container query, not the window: side
    // panels can take the rest) — list beside detail — and below that the
    // detail takes over. task-detail.tsx uses the same breakpoint to swap its
    // back arrow for a close cross.
    <div className={cn("@container/tasks flex min-h-0 min-w-0 h-full", !props.embedded && "flex-1")}>
      <ContextMenu disabled={!props.embedded}>
      <ContextMenuTrigger render={props.embedded ? <Surface role="region" /> : <section />}
        aria-label={t(inTrash ? "tasks.trash" : "tasks.title")}
        className={cn(
          "min-h-0 w-full flex-col",
          showingDetail
            ? "hidden @min-[880px]/tasks:flex @min-[880px]/tasks:w-[340px] @min-[880px]/tasks:shrink-0 @min-[880px]/tasks:border-e @min-[880px]/tasks:border-border @min-[1200px]/tasks:w-[380px]"
            : props.embedded ? "flex overflow-hidden rounded-xl border-border/60 shadow-none" : "lw-page-content flex pb-8",
        )}
      >
        {props.embedded ? (
          <SectionHeading className="items-center border-b border-border/50 px-4 py-3" title={t("projects.tasks")} action={<>
            {projectId ? <Button variant="ghost" size="icon-sm" aria-label={t("projects.link_task")} title={t("projects.link_task")} onClick={() => setLinking(true)}><Link2 className="size-4" /></Button> : null}
            <Button variant="ghost" size="icon-sm" aria-label={t("tasks.new_task")} title={t("tasks.new_task")} onClick={() => setCreating(true)}><Plus className="size-4" /></Button>
          </>} />
        ) : <header className={cn("flex shrink-0 flex-col", pageLayout ? "lw-page-top gap-5 border-b border-border/70 pb-4" : "gap-3 border-b border-border px-4 pb-3 pt-4")}>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className={cn("text-foreground", pageLayout ? "text-2xl font-semibold leading-tight tracking-[-0.035em]" : "text-[15px] font-medium leading-6 tracking-[-0.02em]")}>{t(inTrash ? "tasks.trash" : "tasks.title")}</h1>
            {countLabel ? <span className="text-xs tabular-nums text-muted-foreground">{countLabel}</span> : null}
            <div className="ms-auto flex items-center gap-0.5">
              {projectId ? <Button variant="ghost" size="icon-sm" aria-label={t("projects.link_task")} title={t("projects.link_task")} onClick={() => setLinking(true)}><Link2 /></Button> : null}
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant={pageLayout ? "default" : "ghost"}
                      size={pageLayout ? "default" : "icon-sm"}
                      aria-label={t("tasks.new_task")}
                      disabled={!props.client}
                      onClick={() => setCreating(true)}
                    />
                  }
                >
                  <Plus />
                  {pageLayout ? t("tasks.new_task") : null}
                </TooltipTrigger>
                <TooltipContent>{t("tasks.new_task")}</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("tasks.refresh")}
                      aria-busy={refreshing}
                      disabled={syncing}
                      onClick={refresh}
                    />
                  }
                >
                  {syncing ? <Loader2 className="animate-spin" /> : <RefreshCw className={cn(refreshing && "animate-spin")} />}
                </TooltipTrigger>
                <TooltipContent>{t("tasks.refresh")}</TooltipContent>
              </Tooltip>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <MultiFilterChip
              icon={ListFilter}
              label={t("tasks.column_status")}
              emptyLabel={t("tasks.status_all")}
              selected={statuses}
              onChange={(values) => attachments.closeThen(() => {
                setView("tasks");
                setStatuses(values.filter(isTaskStatusValue));
                setSelectedTaskId(null);
              })}
              options={[
                { value: "open", label: taskStatusLabel("open") },
                { value: "in_progress", label: taskStatusLabel("in_progress") },
                { value: "done", label: taskStatusLabel("done") },
              ]}
              special={{
                label: t("tasks.trash"),
                active: inTrash,
                onSelect: () => switchView("trash"),
              }}
            />
            {inTrash ? null : (
              <>
                {projectOptions.length > 1 ? (
                  <SortFilterChip
                    icon={FolderOpen}
                    label={t("tasks.column_project")}
                    value={projectFilter || "all"}
                    active={Boolean(projectFilter)}
                    onChange={(value) => attachments.closeThen(() => {
                      setProjectFilter(value === "all" ? "" : value);
                      setSelectedTaskId(null);
                    })}
                    options={projectOptions}
                  />
                ) : null}
                {members.length > 0 || access.accountUserId ? (
                  <MultiFilterChip
                    icon={UserRound}
                    label={t("tasks.column_assignee")}
                    emptyLabel={t("tasks.assignee_anyone")}
                    selected={assignees}
                    onChange={setAssignees}
                    options={[
                      ...(access.accountUserId ? [{ value: ASSIGNEE_ME, label: t("tasks.assignee_me") }] : []),
                      ...taskMemberOptions(members),
                    ]}
                  />
                ) : null}
                {endpointOptions.length > 0 || endpointIds.length > 0 ? (
                  <MultiFilterChip
                    icon={AtSign}
                    label={t("tasks.column_endpoint")}
                    emptyLabel={t("tasks.endpoint_any")}
                    selected={endpointIds}
                    onChange={setEndpointIds}
                    options={endpointOptions}
                  />
                ) : null}
                {tags.length > 0 || selectedTags.length > 0 ? (
                  <MultiFilterChip
                    icon={Tags}
                    label={t("tasks.tags")}
                    emptyLabel={t("tasks.tags_any")}
                    selected={selectedTags}
                    onChange={setSelectedTags}
                    options={tags.map((entry) => ({ value: entry, label: entry }))}
                  />
                ) : null}
                <SortFilterChip
                  icon={ArrowDownWideNarrow}
                  compact
                  label={t("tasks.sort_label")}
                  value={sort}
                  onChange={(value) => {
                    if (value === "created" || value === "updated" || value === "due" || value === "priority") setSort(value);
                  }}
                  options={[
                    { value: "created", label: t("tasks.sort_created") },
                    { value: "updated", label: t("tasks.sort_updated") },
                    { value: "due", label: t("tasks.sort_due") },
                    { value: "priority", label: t("tasks.sort_priority") },
                  ]}
                />
              </>
            )}
          </div>
          {syncError ? (
            <p role="status" className="flex items-start gap-2 rounded-lg bg-muted/50 px-2.5 py-2 text-xs text-muted-foreground">
              <CloudOff aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              {paused ? <span>{paused === "blocked" ? t("tasks.paused_blocked", { object: syncQuery.data?.blockedBy ?? "" }) : t(paused === "server_update" ? "tasks.paused_server_update" : "tasks.paused_unavailable")}</span>
                : <span><strong className="font-medium text-foreground">{t("tasks.sync_unavailable")}</strong> {t("tasks.sync_unavailable_detail")}</span>}
            </p>
          ) : null}
        </header>}

        <div className={cn(props.embedded ? "flex min-h-36 flex-1 flex-col" : "min-h-0 flex-1 overflow-y-auto")}>
          <TaskList
            tasks={visibleTasks}
            groups={groups}
            selectedTaskId={selectedTaskId}
            accountUserId={access.accountUserId}
            loading={tasksQuery.isLoading}
            error={
              tasksQuery.error && (!props.embedded || !tasksQuery.data)
                ? props.projectId ? projectErrorMessage(tasksQuery.error) : tasksQuery.error instanceof Error
                  ? tasksQuery.error.message
                  : t("tasks.load_failed")
                : null
            }
            filtered={filtered}
            trash={inTrash}
            emptyHint={emptyHint}
            hasNextPage={!props.embedded && Boolean(tasksQuery.hasNextPage)}
            fetchingNextPage={tasksQuery.isFetchingNextPage}
            onSelect={selectTask}
            onStartSession={(task) => requestRun(task, "session")}
            onStartWorkflow={(task) => requestRun(task, "workflow")}
            members={members}
            tagSuggestions={tags}
            onPatch={(task, patch) => {
              updateTask.mutate(
                { taskId: task.id, patch },
                { onError: (error) => toast.error(t("tasks.update_failed"), { description: error instanceof Error ? error.message : undefined }) },
              );
            }}
            onDelete={remove}
            onRestore={restore}
            busy={busy || updateTask.isPending}
            onLoadMore={() => void tasksQuery.fetchNextPage()}
            onRetry={() => void tasksQuery.refetch()}
            onClearFilters={clearFilters}
            onCreate={(pageLayout || props.embedded) && props.client ? () => setCreating(true) : undefined}
            compactEmpty={props.embedded}
          />
        </div>
        {props.embedded ? <footer className="mt-auto border-t border-border/50">
          <ListPagination label={t("tasks.pagination")} page={currentPage} pageSize={HOME_PAGE_SIZE} total={tasks.length} hasMore={tasksQuery.hasNextPage} busy={tasksQuery.isFetchingNextPage} onPageChange={(next) => void changePage(next)} />
          <Button variant="ghost" className="h-10 w-full justify-between rounded-none px-4 text-xs text-muted-foreground" onClick={viewAll}>{t("projects.view_all")}<ArrowUpRight className="size-3.5" /></Button>
        </footer> : null}
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem disabled={!props.client} onClick={() => setCreating(true)}><Plus />{t("tasks.new_task")}</ContextMenuItem>
        {projectId ? <ContextMenuItem disabled={!props.client} onClick={() => setLinking(true)}><Link2 />{t("projects.link_task")}</ContextMenuItem> : null}
        {viewAll ? <ContextMenuItem onClick={viewAll}><ArrowUpRight />{t("projects.view_all")}</ContextMenuItem> : null}
        <ContextMenuItem disabled={syncing || refreshing || !props.client} onClick={refresh}><RefreshCw />{t("tasks.refresh")}</ContextMenuItem>
      </ContextMenuContent>
      </ContextMenu>

      {detailMode === "modal" ? (
        <Dialog open={selectedTask !== null} onOpenChange={open => {
          if (!open) attachments.closeThen(() => setSelectedTaskId(null));
        }}>
          <ItemDialogContent ref={detailRef} initialFocus={detailRef} className="h-[min(760px,85dvh)] sm:max-w-3xl">
            <DialogTitle className="sr-only">{selectedTask?.title ?? t("tasks.title")}</DialogTitle>
            {detail}
          </ItemDialogContent>
        </Dialog>
      ) : detail}

      {selectedTask ? (
        <StartWorkflowDialog
          mode={startMode}
          taskTitle={selectedTask.title}
          onClose={() => setStartMode(null)}
          workspaces={props.workspaces}
          defaultWorkspaceId={selectedTask.projectId ?? props.workspaceId}
          linkedProjectId={selectedTask.projectId ?? undefined}
          baseUrl={props.baseUrl}
          token={props.token}
          busy={starting}
          onStart={(selection) => void startRun(selectedTask, selection)}
        />
      ) : null}

      {linking && projectId && props.client ? <LinkProjectTaskDialog client={props.client} workspaceId={props.workspaceId} projectId={projectId} onClose={() => setLinking(false)} /> : null}
      {creating ? (
        <NewTaskDialog
          client={props.client}
          open
          busy={createTask.isPending}
          connected={Boolean(syncQuery.data?.connected ?? access.connected)}
          members={members}
          tagSuggestions={tags}
          onClose={() => setCreating(false)}
          onCreate={create}
        />
      ) : null}
    </div>
  );
}

type FilterOption = { value: string; label: string; primary?: string; detail?: string };

function MultiFilterChip(props: {
  icon: LucideIcon;
  label: string;
  emptyLabel: string;
  selected: string[];
  options: FilterOption[];
  onChange: (values: string[]) => void;
  special?: { label: string; active: boolean; onSelect: () => void };
}) {
  const Icon = props.icon;
  const active = props.selected.length > 0 || Boolean(props.special?.active);
  const selectedLabel = props.special?.active
    ? props.special.label
    : props.selected.length === 0
      ? props.emptyLabel
      : props.selected.length === 1
        ? props.options.find((option) => option.value === props.selected[0])?.label ?? props.selected[0]
        : t("tasks.selected_count", { count: props.selected.length });
  const toggle = (value: string) => {
    props.onChange(
      props.selected.includes(value)
        ? props.selected.filter((entry) => entry !== value)
        : [...props.selected, value],
    );
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            aria-label={props.label}
            title={selectedLabel}
            className={cn(
              "h-7 min-w-0 max-w-full gap-1.5 rounded-lg border border-transparent bg-transparent px-2 text-xs text-foreground hover:bg-muted/60",
              active && "border-primary/30 bg-primary/10 text-primary hover:bg-primary/15",
            )}
          >
            <Icon aria-hidden className={cn("size-3.5 text-muted-foreground", active && "text-primary")} />
            <span className="min-w-0 truncate">{selectedLabel}</span>
            <ChevronDown aria-hidden className="size-3 text-muted-foreground" />
          </Button>
        }
      />
      <DropdownMenuContent align="start" className="w-auto min-w-(--anchor-width) max-w-80">
        <DropdownMenuCheckboxItem
          checked={!props.special?.active && props.selected.length === 0}
          onCheckedChange={() => props.onChange([])}
          onSelect={(event) => event.preventDefault()}
        >
          {props.emptyLabel}
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        {props.options.map((option) => (
          <DropdownMenuCheckboxItem
            key={option.value}
            checked={!props.special?.active && props.selected.includes(option.value)}
            onCheckedChange={() => toggle(option.value)}
            onSelect={(event) => event.preventDefault()}
          >
            <OptionText primary={option.primary ?? option.label} detail={option.detail} />
          </DropdownMenuCheckboxItem>
        ))}
        {props.special ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem checked={props.special.active} onCheckedChange={props.special.onSelect}>
              {props.special.label}
            </DropdownMenuCheckboxItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function isTaskStatusValue(value: string): value is TaskStatusValue {
  return value === "open" || value === "in_progress" || value === "done";
}
