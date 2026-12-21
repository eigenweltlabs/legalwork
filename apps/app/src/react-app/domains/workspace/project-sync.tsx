import { useState, type ReactElement, type ReactNode, type SVGProps } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Building2,
  CalendarDays,
  ChevronDown,
  Cloud,
  CloudAlert,
  CloudOff,
  Folder,
  FolderClosed,
  Lock,
  LogOut,
  Mic,
  RefreshCw,
  Server,
  SlidersHorizontal,
  SquareCheck,
  StickyNote,
  TableProperties,
  UserPlus,
  UserRound,
  Users,
} from "lucide-react";
import type {
  ProjectFolderAccessGap,
  ProjectFolderStatus,
  ProjectSyncOverview,
  ProjectSyncRole,
  ProjectSyncScope,
  ProjectSyncSettings,
  ProjectSyncSkipped,
  ProjectSyncState,
  ProjectSyncStatus,
  UnconnectedProjectFolder,
} from "@legalwork/types/workspace";
import type { StorageRoot } from "@legalwork/types/file-storage";
import { LegalworkServerError, type LegalworkServerClient, type LegalworkTaskMember, type LegalworkWorkspaceDirectoryEntry } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger, useDialogPage } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { projectFileDisplayName } from "./project-note-title";
import { useProjectNotesFolder } from "./project-note-dialog";
import { WorkspaceIcon } from "@/react-app/design-system/workspace-icon";
import { useSyncEventsLive } from "@/react-app/kernel/sync-events";
import { currentLocale, t } from "@/i18n";
import { formatTaskDateTime } from "../tasks/task-format";
import { useTaskMembers } from "../tasks/tasks-queries";
import { PROJECT_SYNC_POLL_MS, useProjectSyncStore } from "./project-sync-store";
import { useOrgPolicy, useOrgPolicyStore } from "../connections/org-policy";
import { FolderLocationIcon, useAnnounceConnectedFolders, useConnectSharedFolder } from "./connect-folder-menu";
import { FolderShareDialog } from "../files/folder-share-dialog";
import { connectionsKey, CopyToLegalStorageDialog, folderPlace, FolderStateChip, HeldDeletions, InfoNote, syncError, UncheckedAccessNote, useProjectFolderConnections, withoutConnections } from "./project-folder-connections";
import { portableFolderConnection } from "@legalwork/types/workspace";
import { EmptyFolderConnections, type FolderDraft } from "./empty-folder-connections";
import { FolderKindIcon, LEGAL_STORAGE, folderDrive, folderProvider, onlyHere, useLegalStorage } from "./project-folder-picker";
import type { BackOfficeAccessEntry, BackOfficeAccessRole, BackOfficeSharing } from "@legalwork/types/back-office";
import { followLabel, plainEntry, removesViewer, roleLabel, sameSharing, saveRecordSharing, SharingPeople, sharingNames, useRecordSharing } from "../back-office/record-sharing";
import { useProjectBackOffice } from "./project-record-field";
import { DetailsRow, PageSection, useDetailsPage } from "./details-row";

/**
 * Sharing a project with the firm (Eigenwelt Sync), as the member sees it:
 * a Share action on the project, the people and content it is shared with,
 * and whatever sync could not settle alone. Like the tasks' sync mark, the
 * syncing itself stays out of sight until it needs someone. The server does
 * the syncing (project-sync.ts); this passes the member's choices on.
 */

const STATE_LABELS: Record<ProjectSyncState, () => string> = {
  local: () => t("project_sync.state_local"),
  pending: () => t("project_sync.state_pending"),
  synced: () => t("project_sync.state_synced"),
  offline: () => t("project_sync.state_offline"),
  error: () => t("project_sync.state_error"),
  unavailable: () => t("project_sync.state_unavailable"),
  paused: () => t("project_sync.state_paused"),
  revoked: () => t("project_sync.state_revoked"),
  offered: () => t("project_sync.state_offered"),
};

/** States someone has to look at; "syncing" and "synced" are not among them. */
function needsAttention(state: ProjectSyncState): boolean {
  return state !== "local" && state !== "pending" && state !== "synced";
}

function AttentionIcon(props: { state: ProjectSyncState; className?: string }) {
  return props.state === "offline"
    ? <CloudOff className={cn("size-4", props.className)} />
    : <AlertTriangle className={cn("size-4 text-warning", props.className)} />;
}

/**
 * A project's folder in the sidebar and Projects page. A shared folder has a person
 * on its front, as shared folders do in Drive and Finder, and a dot on its
 * corner when it needs someone (grey while offline).
 */
/** Open folder whose front flap reaches the bottom corner, like the closed glyph's frame. */
function ProjectFolderOpenGlyph({ strokeWidth = 2, ...props }: SVGProps<SVGSVGElement> & { strokeWidth?: number }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M4 20a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
      <path d="M4 20 7.1 11.3A2 2 0 0 1 9 10h11a2 2 0 0 1 1.9 2.6l-1.9 5.9A2 2 0 0 1 18.1 20Z" />
    </svg>
  );
}

export function ProjectFolderIcon(props: { workspaceId: string; open: boolean; plain?: boolean }) {
  const state = useProjectSyncStore((store) => store.states[props.workspaceId]);
  const shared = useProjectSyncStore((store) => store.shared[props.workspaceId] === true);
  const attention = state !== undefined && needsAttention(state);
  const label = attention ? STATE_LABELS[state]() : shared ? t("project_sync.shared") : undefined;
  const PlainIcon = props.open ? ProjectFolderOpenGlyph : FolderClosed;
  return (
    <span className="relative flex shrink-0" title={label}>
      {props.plain
        ? <PlainIcon data-workspace-icon={props.workspaceId} className="size-[15px] text-[color:var(--lw-text-primary)]" strokeWidth={1.35} aria-hidden="true" />
        : <WorkspaceIcon workspaceId={props.workspaceId} sizeClass="size-5" open={props.open} shared={shared} />}
      {attention ? (
        <span className={cn("absolute -right-0.5 top-0 size-2 rounded-full", state === "offline" ? "bg-muted-foreground" : "bg-warning")} />
      ) : null}
      {label ? <span className="sr-only">{label}</span> : null}
    </span>
  );
}

const SCOPE_ROWS: { key: keyof ProjectSyncScope; icon: ReactNode; label: () => string }[] = [
  { key: "documents", icon: <Folder />, label: () => t("project_sync.scope_documents") },
  { key: "reviews", icon: <TableProperties />, label: () => t("project_sync.scope_reviews") },
  { key: "notes", icon: <StickyNote />, label: () => t("project_sync.scope_notes") },
  { key: "calendar", icon: <CalendarDays />, label: () => t("calendar.sharing") },
  { key: "tasks", icon: <SquareCheck />, label: () => t("project_sync.scope_tasks") },
  { key: "recordings", icon: <Mic />, label: () => t("project_sync.scope_recordings") },
  { key: "metadata", icon: <SlidersHorizontal />, label: () => t("project_sync.scope_metadata") },
];

const SKIPPED_LABELS: Record<ProjectSyncSkipped["reason"], (path: string, newPath: string) => string> = {
  too_large: (path) => t("project_sync.skipped_too_large", { path }),
  name_clash: (path) => t("project_sync.skipped_name_clash", { path }),
  failed: (path) => t("project_sync.skipped_failed", { path }),
  item_too_large: (path) => t("project_sync.skipped_item_too_large", { path }),
  not_shared: (path) => t("project_sync.skipped_not_shared", { path }),
  name_taken: (path) => t("project_sync.skipped_name_taken", { path }),
  erased_renamed: (path, newPath) => t("project_sync.skipped_erased_renamed", { path, newPath }),
  erase_waiting: (path) => t("project_sync.skipped_erase_waiting", { path }),
  rename_waiting: (path) => t("project_sync.skipped_rename_waiting", { path }),
};

function memberName(member: LegalworkTaskMember): string {
  return member.name?.trim() || member.email?.trim() || member.userId;
}

/** Re-read on the server's sync events (session-route); polled only without them. */
function useProjectSyncStatus(client: LegalworkServerClient, workspaceId: string) {
  const live = useSyncEventsLive((state) => state.live);
  return useQuery({
    queryKey: ["project-sync", workspaceId],
    queryFn: () => client.projectSyncStatus(workspaceId),
    refetchInterval: live ? false : PROJECT_SYNC_POLL_MS,
  });
}

function errorText(error: unknown): string {
  if (error instanceof LegalworkServerError) {
    if (error.code === "project_sync_not_connected") return t("project_sync.sign_in");
    if (error.code === "project_sync_not_owner") return t("project_sync.owner_only_short");
    if (error.code === "project_sync_offer_pending") return t("project_sync.offer_pending");
    if (error.code === "project_sync_cloud_folder") return t("project_sync.cloud_folder_files_disabled");
    if (error.code === "project_sync_network_folder") return t("project_sync.network_folder_files_disabled");
    return error.message;
  }
  return t("project_sync.failed");
}

/** Rows of people the details show before "{count} more". */
const PERMISSION_ROWS = 5;

/**
 * Who has a project, in its details: its owner, the firm or each colleague
 * with their role, as the share dialog lists them, and the button to change it.
 */
export function ProjectPermissions(props: { client: LegalworkServerClient; workspaceId: string; projectName: string }) {
  const [open, setOpen] = useState(false);
  const openPage = useDetailsPage();
  const data = useProjectSyncStatus(props.client, props.workspaceId).data;
  const shared = data?.mode === "synced";
  const members = useTaskMembers({ client: shared ? props.client : null, workspaceId: props.workspaceId });
  // At the firm with its record: who has it is the record's sharing, as in the dialog.
  const details = useQuery({ queryKey: ["project", props.workspaceId], queryFn: () => props.client.getProjectDetails(props.workspaceId), enabled: shared });
  const record = useRecordSharing(props.client, shared ? details.data?.projectId ?? null : null, 0).data;
  const model = useProjectBackOffice(record?.follows ? props.client : null).data?.model;
  const sharing: BackOfficeSharing | null = record ? { entries: record.entries.map(plainEntry), follows: record.follows } : data ? settingsSharing(data.settings) : null;
  const ownerId = record?.owner.id ?? data?.ownerUserId ?? null;
  const viewerId = data?.viewerUserId ?? null;
  const names = sharingNames(record);
  const nameOf = (id: string | null) => {
    const member = members.data?.find((entry) => entry.userId === id);
    const name = member ? memberName(member) : (id && names.get(id)) || t("project_sync.owner_unknown");
    return id !== null && id === viewerId ? t("project_sync.you", { name }) : name;
  };
  const others = sharing?.entries.filter((entry) => entry.kind !== "user" || entry.id !== ownerId) ?? [];
  const alone = !others.length && !sharing?.follows;
  const rows = others.slice(0, PERMISSION_ROWS);
  const row = (key: string, icon: ReactNode, name: string, detail?: string) => (
    <li key={key}><DetailsRow icon={icon} label={name} title={name} detail={detail} /></li>
  );
  return (
    <div className="flex flex-col gap-0.5">
      {sharing ? (
        <ul className="flex flex-col gap-0.5">
          {alone && (!ownerId || ownerId === viewerId)
            ? row("owner", <Lock />, t("sharing.hint_only_you"), t("project_sync.owner"))
            : row("owner", <UserRound />, nameOf(ownerId), t("project_sync.owner"))}
          {rows.map((entry) => entry.kind === "firm"
            ? row("firm", <Building2 />, t("project_sync.access_org"), roleLabel(entry.role))
            : entry.kind === "group"
              ? row(entry.id, <Users />, t("sharing.group"), roleLabel(entry.role))
              : row(entry.id, <UserRound />, nameOf(entry.id), roleLabel(entry.role)))}
          {others.length > rows.length ? <li><DetailsRow muted label={t("projects.details.more_people", { count: others.length - rows.length })} /></li> : null}
          {record?.follows && record.follow
            ? row("follows", <Users />, t("sharing.follow", { relation: followLabel(model, "projects", record.follow) }))
            : null}
        </ul>
      ) : null}
      <DetailsRow icon={<UserPlus />} label={t("projects.details.change_permissions")} onClick={() => openPage
        ? openPage(<ProjectShareDialog client={props.client} workspaceId={props.workspaceId} projectName={props.projectName} onClose={() => openPage(null)} />)
        : setOpen(true)} />
      {open ? <ProjectShareDialog client={props.client} workspaceId={props.workspaceId} projectName={props.projectName} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

/** The share dialog asked for outside a project's Home, such as from the sidebar's menu. */
export function ProjectShareHost(props: { client: LegalworkServerClient }) {
  const sharing = useProjectSyncStore((store) => store.sharing);
  const share = useProjectSyncStore((store) => store.share);
  if (!sharing) return null;
  return <ProjectShareDialog key={sharing.workspaceId} client={props.client} workspaceId={sharing.workspaceId} projectName={sharing.name} onClose={() => share(null)} />;
}

/**
 * A project shared with this member whose folder their own project here
 * already is (the same folder on a shared drive, say): never taken over
 * unasked. They use it as their copy, or keep the two apart.
 */
function OfferDecision(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  offer: NonNullable<ProjectSyncStatus["offer"]>;
  onDecided?: () => void;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const members = useTaskMembers({ client: props.client, workspaceId: props.workspaceId });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const owner = members.data?.find((member) => member.userId === props.offer.ownerUserId);
  const decide = async (action: "use_folder" | "keep_apart") => {
    setBusy(true);
    setError(null);
    try {
      queryClient.setQueryData(["project-sync", props.workspaceId], await props.client.resolveProjectSync(props.workspaceId, { action }));
      useProjectSyncStore.getState().refresh();
      props.onDecided?.();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <NoticeRow
      className={props.className}
      icon={<Users />}
      tone="warning"
      title={STATE_LABELS.offered()}
      actions={<>
        <Button size="sm" variant="outline" className="text-xs" disabled={busy} onClick={() => void decide("use_folder")}>{t("project_sync.use_folder")}</Button>
        <Button size="sm" variant="ghost" className="text-xs" disabled={busy} onClick={() => void decide("keep_apart")}>{t("project_sync.keep_apart")}</Button>
      </>}
    >
      <p>
        {t("project_sync.offer", {
          owner: owner ? memberName(owner) : t("project_sync.owner_unknown"),
          name: props.offer.name,
        })}
      </p>
      {error ? <p role="alert" className="text-destructive">{error}</p> : null}
    </NoticeRow>
  );
}

function SyncIssues({ label, children }: { label: string; children: ReactNode }) {
  return <Dialog>
    <DialogTrigger render={<Button variant="outline" size="sm" className="min-w-0 shrink gap-2 rounded-full border-amber-6 bg-amber-2 px-3 text-xs font-medium text-amber-11 hover:bg-amber-3" />}>
      <CloudAlert /><span className="truncate">{label}</span>
    </DialogTrigger>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader><DialogTitle>{label}</DialogTitle></DialogHeader>
      {children}
    </DialogContent>
  </Dialog>;
}

/**
 * What only the member can decide, above the project: whether their own
 * folder is their copy of a project shared with them, keep or remove a
 * project whose access ended, send or undo deletions sync held back, look at
 * copies kept from a conflict, and what could not reach the firm.
 */
export function ProjectSyncNotice(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  /** Open a version to compare before choosing which stays. */
  onOpenFile?: (entry: LegalworkWorkspaceDirectoryEntry) => void;
}) {
  const queryClient = useQueryClient();
  const status = useProjectSyncStatus(props.client, props.workspaceId);
  // Network folders colleagues share, not connected on this computer yet.
  const folders = useQuery({
    queryKey: ["project-folders", props.client.baseUrl, props.workspaceId],
    queryFn: () => props.client.projectFolders(props.workspaceId),
    enabled: status.data?.mode === "synced",
    retry: false,
  });
  useAnnounceConnectedFolders(props.workspaceId, folders.data?.folders);
  // A project with folder connections names a note's conflict by the note's file name; its notes are in their own folder.
  const notesFolder = useProjectNotesFolder(props.client, props.workspaceId);
  const notePath = (path: string) => notesFolder && notesFolder !== "Notes" && !/[\\/]/.test(path) ? `${notesFolder}/${path}` : path;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const data = status.data;
  if (status.isError && !data) return <SyncIssues label={t("project_sync.attention")}>
    <p role="alert" className="text-sm text-destructive">{errorText(status.error)}</p>
    <Button size="sm" variant="outline" disabled={status.isFetching} onClick={() => void status.refetch()}><RefreshCw />{t("project_sync.retry")}</Button>
  </SyncIssues>;
  if (data?.offer) {
    return (
      <SyncIssues label={STATE_LABELS.offered()}>
        <OfferDecision client={props.client} workspaceId={props.workspaceId} offer={data.offer} className={NOTICE_ROW} />
      </SyncIssues>
    );
  }
  if (!data || data.mode === "local") return null;

  // A project kept or removed changes the project list: the poller's next look
  // sees the new revision and reloads it.
  const act = async (run: () => Promise<ProjectSyncStatus | ProjectSyncOverview>) => {
    setBusy(true);
    setError(null);
    try {
      await run();
      await queryClient.invalidateQueries({ queryKey: ["project-sync", props.workspaceId] });
      useProjectSyncStore.getState().refresh();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  const resolve = (input: Parameters<LegalworkServerClient["resolveProjectSync"]>[1]) =>
    act(async () => {
      const next = await props.client.resolveProjectSync(props.workspaceId, input);
      // A version put back or dropped here: what shows the project's files reloads.
      if (input.action === "keep_mine" || input.action === "use_theirs") {
        void queryClient.invalidateQueries({ predicate: (query) => query.queryKey.includes(props.workspaceId) });
      }
      return next;
    });
  const open = (path: string) => props.onOpenFile?.({ name: path.split("/").at(-1) ?? path, path, kind: "file" });
  const choice = (label: string, onClick: () => void, primary = false) => (
    <Button size="sm" variant={primary ? "outline" : "ghost"} className="text-xs" disabled={busy} onClick={onClick}>{label}</Button>
  );

  // One taken off this computer waits for Connect in Files, without asking here.
  const notices: ReactElement[] = (folders.data?.unconnected ?? []).filter((folder) => !folder.removed).map((folder) => (
    <SharedFolderNotice key={`shared-${folder.id}`} client={props.client} workspaceId={props.workspaceId} folder={folder} ownerUserId={data.ownerUserId} viewerUserId={data.viewerUserId} className={NOTICE_ROW} />
  ));
  if (data.state === "revoked") {
    notices.push(
      <NoticeRow key="revoked" className={NOTICE_ROW} icon={<AlertTriangle />} tone="warning" title={STATE_LABELS.revoked()} actions={<>
        {choice(t("project_sync.keep_local"), () => void resolve({ action: "keep_local" }), true)}
        {choice(t("project_sync.remove_copy"), () => void resolve({ action: "remove", force: true }))}
      </>}>
        {t("project_sync.revoked", { count: data.pendingChanges })}
      </NoticeRow>,
    );
  }
  // Signed in, and the notes and Tabular Reviews stay here: the firm's server can't take them yet.
  if (data.notesPaused) {
    notices.push(
      <NoticeRow key="notes-paused" className={NOTICE_ROW} icon={<CloudOff />} tone="quiet" title={t("project_sync.notes_paused_title")}>
        {data.notesPaused === "blocked" ? t("project_sync.notes_paused_blocked", { object: data.notesBlockedBy ?? "" }) : t("project_sync.notes_paused_server_update")}
      </NoticeRow>,
    );
  }
  if (data.pausedDeletions > 0) {
    notices.push(
      <NoticeRow key="paused" className={NOTICE_ROW} icon={<AlertTriangle />} tone="warning" title={STATE_LABELS.paused()} actions={<>
        {choice(t("project_sync.restore_files"), () => void resolve({ action: "restore_files" }), true)}
        {choice(t("project_sync.delete_files"), () => void resolve({ action: "delete_files" }))}
      </>}>
        {t("project_sync.paused", { count: data.pausedDeletions })}
      </NoticeRow>,
    );
  }
  // Both changed a file and it could not be merged: which version stays, as the editor asks.
  for (const conflict of data.conflicts) {
    const copyPath = conflict.copyPath;
    notices.push(
      <NoticeRow
        key={`conflict-${copyPath}`}
        className={NOTICE_ROW}
        icon={<AlertTriangle />}
        tone="warning"
        title={projectFileDisplayName(notePath(conflict.path), conflict.path.split("/").at(-1) ?? conflict.path)}
        actions={<>
          {choice(t("project_sync.keep_both"), () => void resolve({ action: "dismiss_conflict", copyPath }), true)}
          {choice(t("project_sync.use_theirs"), () => void resolve({ action: "use_theirs", copyPath }))}
          {choice(t("project_sync.keep_mine"), () => void resolve({ action: "keep_mine", copyPath }))}
        </>}
      >
        <p>{t("project_sync.conflict")}</p>
        {props.onOpenFile ? (
          <p className="flex flex-wrap gap-x-3">
            <DialogClose className="underline underline-offset-2 hover:text-foreground" onClick={() => open(notePath(conflict.path))}>{t("project_sync.open_theirs")}</DialogClose>
            <DialogClose className="underline underline-offset-2 hover:text-foreground" onClick={() => open(notePath(copyPath))}>{t("project_sync.open_mine")}</DialogClose>
          </p>
        ) : null}
      </NoticeRow>,
    );
  }
  if (data.state === "error" || data.state === "offline") {
    notices.push(
      <NoticeRow
        key="error"
        className={NOTICE_ROW}
        icon={data.state === "error" ? <AlertTriangle /> : <CloudOff />}
        tone={data.state === "error" ? "danger" : "quiet"}
        title={STATE_LABELS[data.state]()}
        actions={<Button size="sm" variant="ghost" className="text-xs" disabled={busy} onClick={() => void act(() => props.client.runProjectSync())}><RefreshCw className="size-3.5" />{t("project_sync.retry")}</Button>}
      >
        {data.state === "offline" ? t("project_sync.offline") : t("project_sync.error", { message: data.error ?? "" })}
      </NoticeRow>,
    );
  }
  if (!notices.length && !needsAttention(data.state)) return null;
  const label = needsAttention(data.state) ? STATE_LABELS[data.state]()
    : data.conflicts.length ? t(data.conflicts.length === 1 ? "project_sync.one_conflict" : "project_sync.conflict_count", { count: data.conflicts.length })
    : t("project_sync.attention");
  return (
    <SyncIssues label={label}>
      <div className={NOTICES} aria-live="polite">
        {notices}
        {!notices.length && <div className={NOTICE_ROW}><Button size="sm" variant="outline" disabled={busy} onClick={() => void act(() => props.client.runProjectSync())}><RefreshCw />{t("project_sync.retry")}</Button></div>}
        {error ? <p role="alert" className={cn(NOTICE_ROW, "text-xs text-destructive")}>{error}</p> : null}
      </div>
    </SyncIssues>
  );
}

/**
 * A folder the project shares (on a network drive or in a cloud service) that
 * this computer has not connected: until it is, the agent here does not see
 * the files colleagues work on. The shared project folder becomes this
 * project's folder.
 */
function SharedFolderNotice(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  folder: UnconnectedProjectFolder;
  ownerUserId: string | null;
  viewerUserId: string | null;
  className?: string;
}) {
  const members = useTaskMembers({ client: props.client, workspaceId: props.workspaceId });
  const shared = useConnectSharedFolder(props.client, props.workspaceId);
  const owner = members.data?.find((member) => member.userId === props.ownerUserId);
  const who = props.ownerUserId !== null && props.ownerUserId === props.viewerUserId
    ? t("folders.owner_other_computer") : owner ? memberName(owner) : t("folders.owner_team");
  const busy = shared.busy === props.folder.id;
  const { folder } = props;
  return (
    <NoticeRow
      className={props.className}
      icon={<FolderLocationIcon kind={folder.kind} brand={{ service: folder.service }} className="size-4" />}
      tone="warning"
      title={folder.main ? t("folders.shared_main_title") : t("folders.shared_title", { name: folder.name })}
      actions={<>
        {folder.found ? <Button size="sm" variant="outline" className="text-xs" disabled={busy} onClick={() => void shared.connect(folder, false)}>{t(folder.main ? "folders.use_folder" : "folders.connect_found")}</Button> : null}
        {shared.canChoose ? <Button size="sm" variant={folder.found ? "ghost" : "outline"} className="text-xs" disabled={busy} onClick={() => void shared.connect(folder, true)}>{t("folders.choose_folder")}</Button> : null}
      </>}
    >
      <p>{folder.found
        ? t(folder.main ? "folders.shared_main_found_notice" : "folders.shared_found", { name: folder.name, found: folder.found, owner: who })
        : t("folders.shared_missing", { address: folder.address, owner: who })}</p>
    </NoticeRow>
  );
}

/** The notices are rows of the project's header card, as its details are. */
const NOTICES = "divide-y divide-border/60 border-t border-border/60 bg-background/60";
const NOTICE_ROW = "px-5 py-3 @min-[720px]/project-page:px-6";

const NOTICE_TONES = {
  warning: "bg-amber-3/40 text-amber-11",
  danger: "bg-red-3/40 text-red-11",
  quiet: "bg-muted/60 text-muted-foreground",
};

/** Something about the project's sync to look at: a tile, what it is, and what can be done about it. */
function NoticeRow(props: {
  icon: ReactNode;
  tone: keyof typeof NOTICE_TONES;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-center gap-3", props.className)}>
      <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-lg [&_svg]:size-4", NOTICE_TONES[props.tone])}>{props.icon}</span>
      <div className="min-w-36 flex-1">
        <p className="text-sm font-medium">{props.title}</p>
        {props.children ? <div className="mt-0.5 space-y-1 text-xs leading-5 text-muted-foreground">{props.children}</div> : null}
      </div>
      {props.actions ? <div className="flex flex-wrap items-center gap-1">{props.actions}</div> : null}
    </div>
  );
}

function SectionTitle(props: { children: ReactNode }) {
  return <h3 className="mb-2 text-sm font-medium">{props.children}</h3>;
}

const PROJECT_ROLE: Record<BackOfficeAccessRole, ProjectSyncRole> = { view: "viewer", edit: "editor", manage: "manager" };
const ENTRY_ROLE: Record<ProjectSyncRole, BackOfficeAccessRole> = { viewer: "view", editor: "edit", manager: "manage" };

/** Who has a project as its settings say, as a record's sharing. */
function settingsSharing(settings: ProjectSyncSettings): BackOfficeSharing {
  const firm: BackOfficeAccessEntry[] = settings.access === "org" ? [{ kind: "firm", role: ENTRY_ROLE[settings.orgRole ?? "editor"] }] : [];
  return { entries: [...firm, ...settings.memberIds.map((id): BackOfficeAccessEntry => ({ kind: "user", id, role: ENTRY_ROLE[settings.roles?.[id] ?? "editor"] }))], follows: false };
}

/** The settings with who has the project as `sharing` says (groups and following are a record's only). */
function withSharing(settings: ProjectSyncSettings, sharing: BackOfficeSharing): ProjectSyncSettings {
  const firm = sharing.entries.find((entry) => entry.kind === "firm");
  const people = sharing.entries.flatMap((entry) => (entry.kind === "user" ? [entry] : []));
  return { ...settings, access: firm ? "org" : "members", memberIds: people.map((entry) => entry.id), ...(firm ? { orgRole: PROJECT_ROLE[firm.role] } : {}),
    roles: Object.fromEntries(people.map((entry) => [entry.id, PROJECT_ROLE[entry.role]])) };
}

/**
 * Who has the project and what they get, the way document sharing works
 * elsewhere: add people at the top, each with a role on their row, as on every
 * Back Office record. A project at the firm with its record shares through the
 * record (the firm keeps both as one), so following its matters is here too.
 * Sharing ends when no one else is left; a colleague leaves instead.
 */
function ProjectShareDialog(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  projectName: string;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const status = useProjectSyncStatus(props.client, props.workspaceId);
  const members = useTaskMembers({ client: props.client, workspaceId: props.workspaceId });
  const [draft, setDraft] = useState<ProjectSyncSettings | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A project with folder connections shares its folders each with its own switch, instead of a folder of documents.
  const connections = useProjectFolderConnections(props.client, props.workspaceId);
  const folders = connections.data?.layout === 2 ? connections.data.folders : null;
  const legalStorage = useLegalStorage(props.client, props.workspaceId);
  const [newFolder, setNewFolder] = useState<FolderDraft>();
  const [folderDraft, setFolderDraft] = useState<Record<string, boolean>>({});
  const changedFolders = (folders ?? []).filter((folder) => folderDraft[folder.id] !== undefined && folderDraft[folder.id] !== folder.shared);

  const data = status.data;
  const shared = data?.mode === "synced";
  const isOwner = !shared || data.role === "owner";
  // At the firm with its record: who has it is the record's sharing.
  const details = useQuery({ queryKey: ["project", props.workspaceId], queryFn: () => props.client.getProjectDetails(props.workspaceId), enabled: shared });
  const recordSharing = useRecordSharing(props.client, shared ? details.data?.projectId ?? null : null, 0);
  const record = recordSharing.data;
  const model = useProjectBackOffice(record ? props.client : null).data?.model;
  const [people, setPeople] = useState<BackOfficeSharing | null>(null);
  const [confirming, setConfirming] = useState(false);
  const fileBlock = data?.fileSharingDisabledReason;
  const documentsDisabled = fileBlock !== undefined;
  // What is shared is its record's where the firm has one (it keeps the project's the same).
  const savedSettings = data && record?.scope ? { ...data.settings, scope: record.scope } : data?.settings ?? null;
  const settings = draft ?? savedSettings;
  const base: BackOfficeSharing | null = record ? { entries: record.entries.map(plainEntry), follows: record.follows } : data ? settingsSharing(data.settings) : null;
  const sharingNow = people ?? base;
  const peopleChanged = people !== null && base !== null && !sameSharing(people, base);
  const scopeChanged = draft !== null && JSON.stringify(draft.scope) !== JSON.stringify(savedSettings?.scope);
  const folderChanges = changedFolders.length > 0 || Boolean(newFolder);
  const dirty = peopleChanged || scopeChanged || folderChanges;
  const everyone = members.data ?? [];
  const ownerId = record?.owner.id ?? data?.ownerUserId ?? null;
  const canShare = record ? record.canShare : isOwner;
  const alone = Boolean(sharingNow && !sharingNow.follows && !sharingNow.entries.some((entry) => entry.kind === "firm" || (entry.kind === "user" && entry.id !== ownerId)));
  const saveFoldersOnly = !shared && alone && folderChanges && !peopleChanged && !scopeChanged;
  // The firm's policy may allow no sharing, or keep no projects at all (sync off, or no subscription).
  const projectSync = useOrgPolicyStore((state) => state.view?.recordSync?.projects ?? "on");
  const sharingOff = useOrgPolicy("sharing.projects")?.value.allow === false || projectSync !== "on";
  const firmName = useOrgPolicyStore((state) => state.view?.orgName) || t("org_policy.your_firm");
  const ownerName = everyone.find((member) => member.userId === ownerId)?.name || record?.owner.name || t("project_sync.owner_unknown");
  const followed = new Map(record?.followed.map((entry) => [entry.id, entry.name]) ?? []);

  const update = (next: Partial<ProjectSyncSettings>) => {
    if (settings) setDraft({ ...settings, ...next });
  };

  // Who gets the project as chosen now; the firm tells who of them can't open its shared Legal storage folders, before Save.
  const peopleIds = !sharingNow ? [] : sharingNow.entries.some((entry) => entry.kind === "firm") ? everyone.map((member) => member.userId)
    : [ownerId, ...sharingNow.entries.flatMap((entry) => (entry.kind === "user" ? [entry.id] : []))].filter((id): id is string => Boolean(id));
  const sharedNow = (folder: ProjectFolderStatus) => folderDraft[folder.id] ?? folder.shared;
  const access = useQuery({
    queryKey: ["project-folder-access", props.workspaceId, peopleIds.join(",")],
    queryFn: () => props.client.projectFolderAccess(props.workspaceId, peopleIds),
    enabled: Boolean(data?.connected && peopleIds.length && folders?.some((folder) => folder.kind === "legal-storage" && folder.shared)),
    placeholderData: keepPreviousData,
    retry: false,
  });
  const gaps = (access.data?.gaps ?? []).filter((gap) => gap.userIds.length > 0 && folders?.some((folder) => folder.id === gap.folderConnectionId && sharedNow(folder)));

  /** `stay`: something still needs the owner here (who can't open a shared folder), so the dialog stays with it. */
  const run = async (action: () => Promise<ProjectSyncStatus>, stay = () => false) => {
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      queryClient.setQueryData(["project-sync", props.workspaceId], next);
      useProjectSyncStore.getState().refresh();
      if (stay()) { setDraft(null); setPeople(null); setFolderDraft({}); }
      else props.onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  // With no one else left, the owner's save ends the sharing: the project stays here.
  // Who has it and what is shared go through its record where the firm has one (the firm changes the project with it), else with the project's settings.
  const save = (scoped: ProjectSyncSettings) => {
    if (!data || !sharingNow || !base) return;
    if (!confirming && peopleChanged && removesViewer(base, sharingNow, ownerId, data.viewerUserId)) { setConfirming(true); return; }
    const stop = shared && isOwner && alone && peopleChanged;
    // Files in a cloud folder or on a network drive stay there: no documents, notes or recordings go.
    const scope = documentsDisabled ? { ...scoped.scope, documents: false, notes: false, recordings: false } : scoped.scope;
    const next = withSharing({ ...scoped, scope }, sharingNow);
    let left = false;
    const updateFolders = ({ folders }: { folders: ProjectFolderStatus[] }) => {
      queryClient.setQueryData(connectionsKey(props.client, props.workspaceId), { layout: 2, folders });
      void queryClient.invalidateQueries({ queryKey: ["back-office", props.client.baseUrl, "folder-fields"] });
      void queryClient.invalidateQueries({ queryKey: ["storage-children"] });
    };
    const changeFolder = async (folder: ProjectFolderStatus) =>
      updateFolders(await props.client.shareProjectFolderConnection(props.workspaceId, folder.id, !folder.shared));
    return run(async () => {
      // Withdraw links before adding people. For an existing audience, wait for removals before publishing links.
      const publishLater = shared && peopleChanged;
      for (const folder of changedFolders) {
        if (folder.shared || !publishLater) await changeFolder(folder);
      }
      if (record && (peopleChanged || scopeChanged) && !stop) {
        await saveRecordSharing(props.client, record, { ...sharingNow, ...(scopeChanged ? { scope: { ...scope, calendar: scope.calendar !== false } } : {}) });
        void queryClient.invalidateQueries({ queryKey: ["back-office-sharing", props.client.baseUrl, record.recordId] });
      }
      const saved = saveFoldersOnly ? data : stop ? await props.client.stopProjectSync(props.workspaceId)
        : !shared || (!record && (scopeChanged || peopleChanged)) ? await props.client.saveProjectSync(props.workspaceId, next)
        : data;
      if (publishLater) {
        for (const folder of changedFolders) if (!folder.shared) await changeFolder(folder);
      }
      if (newFolder) {
        const { folder, shared } = newFolder;
        updateFolders(await props.client.addProjectFolderConnection(props.workspaceId, shared ? folder.input : { ...folder.input, private: true }));
        setNewFolder(undefined);
      }
      // Saved: who still can't open a shared folder keeps the dialog open, with Share folder… beside them.
      if (folders && !stop && peopleIds.length) {
        const check = await props.client.projectFolderAccess(props.workspaceId, peopleIds).catch(() => null);
        if (check) queryClient.setQueryData(["project-folder-access", props.workspaceId, peopleIds.join(",")], check);
        left = Boolean(check?.gaps.some((gap) => gap.userIds.length > 0));
      }
      return saved;
    }, () => left).finally(() => setConfirming(false));
  };

  const lastSync = formatTaskDateTime(data?.lastSyncAt);
  const drives = legalStorage.loading ? undefined : legalStorage.drives;
  // As a page of the project details sidebar it is drawn like the sidebar: its sections and rows.
  const compact = useDialogPage();
  const note = compact ? "rounded-lg bg-muted px-3 py-2.5 text-[13px]" : "rounded-xl bg-muted px-4 py-3 text-sm";

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && props.onClose()}>
      <DialogContent className="max-h-[90vh] gap-6 overflow-y-auto rounded-3xl p-7 sm:max-w-lg sm:p-8 [&>*]:min-w-0" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle className="text-2xl font-semibold tracking-tight">
            {t(leaving ? "project_sync.leave_title" : "project_sync.share_title", { name: props.projectName })}
          </DialogTitle>
          <DialogDescription>
            {t(leaving ? (data?.ownFolder ? "project_sync.leave_confirm_own" : "project_sync.leave_confirm") : "project_sync.share_description")}
          </DialogDescription>
        </DialogHeader>

        {!data || !settings ? (
          <p className="text-sm text-muted-foreground">{status.error ? t("project_sync.failed") : t("projects.loading")}</p>
        ) : data.offer ? (
          <OfferDecision client={props.client} workspaceId={props.workspaceId} offer={data.offer} onDecided={props.onClose} className="rounded-xl border border-border/60 p-3" />
        ) : leaving ? (
          <>
            {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
            <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
              <Button variant="ghost" disabled={busy} onClick={() => setLeaving(false)}>{t("common.cancel")}</Button>
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() => void run(() => props.client.resolveProjectSync(props.workspaceId, { action: "remove", force: true }))}
              >
                {t("project_sync.leave")}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            {!data.connected ? <p className={note}>{t("project_sync.sign_in")}</p> : null}
            {canShare && sharingOff ? <p className={note}>
              {projectSync === "off" ? t("project_sync.sync_off") : projectSync === "unsubscribed" ? t("project_sync.needs_subscription") : t("org_policy.sharing_off", { org: firmName })}
            </p> : null}
            {shared && !canShare ? <p className={note}>{t("sharing.read_only", { owner: ownerName })}</p> : null}

            {sharingNow ? <SharingPeople members={everyone} ownerId={ownerId} viewerId={data.viewerUserId} sharing={sharingNow} names={sharingNames(record)}
              onChange={canShare ? (next) => { setPeople(next); setConfirming(false); } : undefined} disabled={!data.connected || sharingOff || busy}
              follow={record?.follow ? { label: followLabel(model, "projects", record.follow), followers: record.followers, recordName: (id) => followed.get(id) || t("sharing.restricted") } : null} /> : null}

            {!folders && !connections.isLoading && connections.error && !withoutConnections(connections.error) ? (
              <section>
                <SectionTitle>{t("project_folders.connections_title")}</SectionTitle>
                <p role="alert" className="flex flex-wrap items-center gap-x-2 text-sm text-destructive">
                  {errorText(connections.error)}
                  <Button variant="link" className="h-auto p-0" onClick={() => void connections.refetch()}>{t("project_sync.retry")}</Button>
                </p>
              </section>
            ) : null}
            {folders || !(connections.isLoading || (connections.error && !withoutConnections(connections.error))) ? <ScopeSection title={t("project_sync.scope_title")}>
              {documentsDisabled ? (
                <p className={cn(note, "mb-3 flex items-start gap-2 text-muted-foreground")}>
                  {fileBlock === "network_folder" ? <Server className="mt-0.5 size-4 shrink-0" aria-hidden /> : <Cloud className="mt-0.5 size-4 shrink-0" aria-hidden />}
                  {t(fileBlock === "network_folder" ? "project_sync.network_folder_files_disabled" : "project_sync.cloud_folder_files_disabled")}
                </p>
              ) : null}
              <div className={compact ? "flex flex-col" : "rounded-xl border border-border"}>
                {/* Each folder connection with its switch, always in view: one not shared yet is not hidden in a summary. */}
                {folders && <>
                  <FolderConnectionRows client={props.client} workspaceId={props.workspaceId} folders={folders} drives={drives} draft={folderDraft} isOwner={isOwner}
                    disabled={busy || !data.connected || sharingOff} onChange={(id, on) => setFolderDraft((current) => ({ ...current, [id]: on }))} />
                  {(!folders.length || newFolder) && <EmptyFolderConnections client={props.client} workspaceId={props.workspaceId}
                    draft={newFolder} onChange={setNewFolder} disabled={busy || !data.connected || sharingOff} canShare={isOwner} readOnly={!isOwner} />}
                </>}
                <ProjectContentSwitches scope={settings.scope} folders={Boolean(folders)} documentsDisabled={documentsDisabled}
                  canChange={canShare} disabled={!data.connected} onChange={(scope) => update({ scope })} />
              </div>
            </ScopeSection> : null}

            {folders ? <FolderSharingNotices client={props.client} workspaceId={props.workspaceId} folders={folders} drives={drives} canCopy={isOwner && legalStorage.available}
              disabled={busy || !data.connected} members={everyone} gaps={gaps} /> : null}

            {confirming ? <p role="alert" className={note}>{t("sharing.leave_confirm")}</p> : null}
            {shared && isOwner && alone && peopleChanged ? (
              <p className={cn(note, "leading-relaxed")}>{t("project_sync.unshare_notice")}</p>
            ) : shared && (lastSync || data.pendingChanges > 0 || data.skipped.length > 0) ? (
              <section className="space-y-1 text-xs text-muted-foreground">
                {lastSync ? <p>{t("project_sync.last_sync", { time: lastSync })}</p> : null}
                {data.pendingChanges > 0 ? <p>{t("project_sync.pending", { count: data.pendingChanges })}</p> : null}
                {data.skipped.map((skip) => (
                  <p key={`${skip.path}-${skip.reason}`}>{SKIPPED_LABELS[skip.reason](skip.path, skip.newPath ?? "")}</p>
                ))}
              </section>
            ) : null}

            {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}

            <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0 sm:justify-between">
              {shared && !isOwner ? (
                <Button variant="ghost" className="text-muted-foreground" disabled={busy} onClick={() => setLeaving(true)}>
                  <LogOut />
                  {t("project_sync.leave")}
                </Button>
              ) : (
                <span />
              )}
              <div className="flex gap-3">
                {!shared || dirty ? <Button variant="ghost" disabled={busy} onClick={props.onClose}>{t("common.cancel")}</Button> : null}
                {!shared || dirty ? (
                  <Button disabled={busy || !data.connected || (!shared && alone && !saveFoldersOnly)} onClick={() => void save(settings)}>
                    {t(confirming ? "sharing.leave_save" : shared || saveFoldersOnly ? "common.save" : "project_sync.share")}
                  </Button>
                ) : (
                  <Button onClick={props.onClose}>{t("project_sync.done")}</Button>
                )}
              </div>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * What is shared besides folders, in a project's Share dialog and on its Back Office record: one line,
 * opened to a switch for each kind; whoever may not change it reads Included or Not included. A project
 * with folder connections (`folders`) has them in place of a folder of documents, under "Content".
 */
export function ProjectContentSwitches(props: {
  scope: ProjectSyncScope;
  folders: boolean;
  documentsDisabled?: boolean;
  canChange: boolean;
  disabled: boolean;
  onChange: (scope: ProjectSyncScope) => void;
}) {
  const { scope, folders } = props;
  const compact = useDialogPage();
  // Files on a network drive or in a cloud folder stay there for everyone, notes and recordings too.
  const blocked = (key: keyof ProjectSyncScope) => Boolean(props.documentsDisabled) && (key === "documents" || key === "notes" || key === "recordings");
  // A project with folder connections shares them, each with its own switch, instead of documents.
  const scopeRows = folders ? SCOPE_ROWS.filter((row) => row.key !== "documents") : SCOPE_ROWS;
  // Without a folder of documents, reviews go alone; a project with folder connections names its calendar plainly.
  const scopeLabel = (row: typeof SCOPE_ROWS[number]) => row.key === "reviews" && (props.documentsDisabled || folders)
    ? t("project_sync.scope_reviews_without_documents") : row.key === "calendar" && folders ? t("calendar.title") : row.label();
  // One short line for the content, or "all project content" when all of it goes. Folder connections show apart, each with its switch.
  const contentOn = scopeRows.filter((row) => scope[row.key] && !blocked(row.key));
  const listed = new Intl.ListFormat(currentLocale(), { type: "conjunction" }).format(
    folders && contentOn.length === scopeRows.length ? [t("project_sync.scope_all_content")] : contentOn.map(scopeLabel));
  const scopeSummary = listed ? listed.charAt(0).toLocaleUpperCase(currentLocale()) + listed.slice(1) : t("project_sync.scope_none");
  return <>
    {folders && <GroupLabel className={compact ? undefined : "border-t border-border"}>{t("project_sync.scope_content")}</GroupLabel>}
    <Collapsible>
      <CollapsibleTrigger className={cn("group flex w-full items-center text-start outline-none focus-visible:ring-2 focus-visible:ring-ring",
        compact ? "h-8 gap-2.5 rounded-md px-2 text-[13px] hover:bg-muted"
          : cn("min-h-12 gap-3 px-4 py-2.5 text-sm hover:bg-muted/50", folders ? "rounded-b-xl data-[panel-open]:rounded-b-none" : "rounded-xl"))}>
        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={scopeSummary}>{scopeSummary}</span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[panel-open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className={compact ? undefined : "border-t border-border"}>
        <ul className={compact ? "flex flex-col gap-0.5" : "divide-y divide-border"}>
          {scopeRows.map((row) => (
            <li key={row.key}>
              <label className={compact ? "flex min-h-8 items-center gap-2.5 px-2 py-1 text-[13px]" : "flex min-h-12 items-center gap-3 px-4 py-2 text-sm"}>
                <RowIcon>{row.icon}</RowIcon>
                <span className="min-w-0 flex-1">{scopeLabel(row)}</span>
                {props.canChange ? (
                  <Switch
                    checked={blocked(row.key) ? false : scope[row.key] !== false}
                    disabled={props.disabled || blocked(row.key)}
                    onCheckedChange={(checked) => props.onChange({ ...scope, [row.key]: checked })}
                  />
                ) : (
                  <span className="text-xs text-muted-foreground">
                    {t(scope[row.key] ? "project_sync.included" : "project_sync.not_included")}
                  </span>
                )}
              </label>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  </>;
}

/** A group's name in the What is shared list. */
function GroupLabel(props: { className?: string; children: ReactNode }) {
  const compact = useDialogPage();
  return <p className={cn("flex items-center gap-1.5 pb-1 text-xs font-medium text-muted-foreground", compact ? "px-2 pt-2" : "px-4 pt-3", props.className)}>{props.children}</p>;
}

/** What is shared: a section of its own, or in a details page one drawn like the sidebar's. */
function ScopeSection(props: { title: string; children: ReactNode }) {
  if (useDialogPage()) return <PageSection title={props.title}>{props.children}</PageSection>;
  return <section><SectionTitle>{props.title}</SectionTitle>{props.children}</section>;
}

/** A row's mark in the What is shared list, all the same size: a folder's logo, or an item's icon. */
function RowIcon(props: { children: ReactNode }) {
  const compact = useDialogPage();
  return <span className={cn("flex shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-4", compact ? "size-4" : "size-6")}>{props.children}</span>;
}

/**
 * A project's folder connections, first in "What is shared", each with its
 * switch: colleagues get the connection, never a copy or access. One in a
 * sync app's folder or on a network drive goes as where it is, and they open
 * it there. Who may open one outside LegalStorage LegalWork can't see: an ⓘ
 * says to make sure they can.
 */
function FolderConnectionRows(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  folders: ProjectFolderStatus[];
  drives: StorageRoot[] | undefined;
  draft: Record<string, boolean>;
  isOwner: boolean;
  disabled: boolean;
  onChange: (id: string, shared: boolean) => void;
}) {
  const compact = useDialogPage();
  return (
    <>
      <GroupLabel>{t("project_folders.connections_title")}<InfoNote label={t("project_folders.connections_about")}>{t("project_folders.share_hint")}</InfoNote></GroupLabel>
      <ul className={compact ? "flex flex-col gap-0.5" : "divide-y divide-border"}>
        {props.folders.map((folder) => {
          const on = props.draft[folder.id] ?? folder.shared;
          const drive = folderDrive(props.drives ?? [], folder);
          const device = onlyHere(props.drives, folder);
          const personal = !folder.shared && folder.kind === "cloud" && (!folder.remote || !portableFolderConnection(folder.remote.connectionId));
          return (
            <li key={folder.id} className={compact ? "flex min-h-8 items-center gap-2.5 px-2 py-1 text-[13px]" : "flex min-h-12 items-center gap-3 px-4 py-2 text-sm"}>
              <RowIcon><FolderKindIcon kind={folder.kind} drive={drive} provider={folderProvider(folder)} className="size-5" /></RowIcon>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-1.5"><span className="truncate">{folder.name}</span><FolderStateChip folder={folder} />
                  {on && folder.kind !== "legal-storage" ? <UncheckedAccessNote /> : null}</span>
                <span className="truncate text-xs text-muted-foreground">{syncError(folder) ?? folderPlace(folder, drive)}</span>
                <HeldDeletions client={props.client} workspaceId={props.workspaceId} folder={folder} className="mt-1" />
              </span>
              {device || personal
                ? <span className="shrink-0 text-xs text-muted-foreground">{t(device ? "filing.device_only" : "filing.personal_only")}</span>
                : props.isOwner
                ? <Switch checked={on} disabled={props.disabled} aria-label={t("project_folders.include_named", { name: folder.name })} onCheckedChange={(checked) => props.onChange(folder.id, checked)} />
                : <span className="shrink-0 text-xs text-muted-foreground">{t(on ? "project_folders.included" : "project_folders.not_included")}</span>}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/**
 * What the Share dialog always shows about a project's folders: each folder
 * only on this computer, which no one else gets, with Copy into LegalStorage;
 * and who of the people chosen can't open an included LegalStorage folder,
 * with the folder's own Share… to change that.
 */
function FolderSharingNotices(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  folders: ProjectFolderStatus[];
  drives: StorageRoot[] | undefined;
  canCopy: boolean;
  disabled: boolean;
  members: LegalworkTaskMember[];
  gaps: ProjectFolderAccessGap[];
}) {
  const queryClient = useQueryClient();
  const [copying, setCopying] = useState<ProjectFolderStatus | null>(null);
  const [sharing, setSharing] = useState<ProjectFolderAccessGap | null>(null);
  const names = (ids: string[]) => new Intl.ListFormat(currentLocale(), { type: "conjunction" }).format(ids.map((id) => {
    const member = props.members.find((entry) => entry.userId === id);
    return member ? memberName(member) : t("project_sync.owner_unknown");
  }));
  const local = props.folders.filter((folder) => onlyHere(props.drives, folder));
  const sharingFolder = sharing ? props.folders.find((folder) => folder.id === sharing.folderConnectionId) : undefined;
  const compact = useDialogPage();
  const note = compact ? "flex flex-wrap items-center gap-2.5 rounded-lg bg-muted px-3 py-2.5 text-[13px]" : "flex flex-wrap items-center gap-3 rounded-xl bg-muted px-4 py-3 text-sm";
  if (!local.length && !props.gaps.length) return null;
  return (
    <section className="space-y-3">
      {local.map((folder) => (
        <div key={folder.id} role="status" className={note}>
          <RowIcon><FolderKindIcon kind={folder.kind} className="size-5" /></RowIcon>
          <p className="min-w-40 flex-1">{t("project_folders.only_here_notice", { name: folder.name })}</p>
          {folder.state === "copying" ? <FolderStateChip folder={folder} />
            : props.canCopy ? <Button size="sm" variant="outline" className="text-xs" disabled={props.disabled} onClick={() => setCopying(folder)}>{t("project_folders.copy_action")}</Button> : null}
        </div>
      ))}
      {props.gaps.map((gap) => (
        <div key={gap.folderConnectionId} role="status" className={note}>
          <RowIcon><AlertTriangle aria-hidden className="text-warning" /></RowIcon>
          <p className="min-w-40 flex-1">{t("project_folders.access_gap", { count: gap.userIds.length, names: names(gap.userIds), name: gap.name })}</p>
          {props.folders.some((folder) => folder.id === gap.folderConnectionId && folder.storagePath !== undefined)
            ? <Button size="sm" variant="outline" className="text-xs" onClick={() => setSharing(gap)}>{t("project_folders.share_folder")}</Button> : null}
        </div>
      ))}
      {copying ? <CopyToLegalStorageDialog client={props.client} workspaceId={props.workspaceId} folder={copying} onClose={() => setCopying(null)} /> : null}
      {sharing ? (
        <FolderShareDialog client={props.client} workspaceId={props.workspaceId} storageId={LEGAL_STORAGE} path={sharingFolder?.storagePath ?? ""} name={sharing.name}
          onClose={() => { setSharing(null); void queryClient.invalidateQueries({ queryKey: ["project-folder-access", props.workspaceId] }); }} />
      ) : null}
    </section>
  );
}
