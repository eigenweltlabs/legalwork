import { Fragment, useState, type ComponentProps, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, ChevronRight, CloudUpload, FolderOpen, FolderPlus, FolderSearch, Loader2, PanelRightClose, Plug, RotateCw, Star, Unlink } from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { StorageEntry, StorageRoot } from "@legalwork/types/file-storage";
import type { ProjectFolderStatus, UnconnectedProjectFolder } from "@legalwork/types/workspace";
import type { LegalworkServerClient, LegalworkWorkspaceDirectoryEntry } from "@/app/lib/legalwork-server";
import { openDesktopPath } from "@/app/lib/desktop";
import { pickConnectionFolder } from "@/react-app/domains/files/pick-connection-folder";
import { linkedFolderDisplayPath } from "@/app/lib/storage-display-path";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { isWindowsPlatform } from "@/app/utils";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/sonner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn, formatFileSize } from "@/lib/utils";
import { FileBrowserRow } from "@/react-app/design-system/file-browser-row";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { NetworkDriveIcon } from "@/react-app/design-system/network-drive-icon";
import { PanelEmptyState, PanelHeader } from "@/react-app/design-system/panel-chrome";
import { ConfirmModal } from "@/react-app/design-system/modals/confirm-modal";
import { t } from "@/i18n";
import { ArtifactIcon } from "../session/artifacts/artifact-icon";
import { classifyOpenTarget } from "../session/artifacts/open-target";
import { FileEntryActions } from "../session/panel/file-entry-actions";
import { FolderBackButton, useWorkspaceDirectory, visibleWorkspaceEntry, WorkspaceFilesPanel } from "../session/panel/workspace-files-panel";
import { ConnectFolderMenu, folderLocationLabel, folderLogo, useAnnounceConnectedFolders, useConnectSharedFolder, type FolderBrand } from "./connect-folder-menu";
import { projectErrorMessage } from "./project-errors";
import { RemoteFolderPicker, useRemoteFolderSources } from "./remote-folder-picker";
import { connectionsKey, connectService, CopyToLegalStorageDialog, folderPlace, FolderStateChip, HeldDeletions, MissingDriveFolder, syncError, UncheckedAccessNote, useChangeProjectFolders, useProjectFolderConnections, withoutConnections } from "./project-folder-connections";
import { FolderKindIcon, LEGAL_STORAGE, folderDrive, folderProvider, isDriveFolder, onlyHere, useFolderPicker } from "./project-folder-picker";

type Opened = "list" | { kind: "main" } | { kind: "local"; id: string } | { kind: "remote"; id: string };
/** Where the panel sits: the chat's side panel puts its header in the side panel's top bar and can close it. `actions` show in every header, such as Add folder. */
type Chrome = { headerTarget?: HTMLElement | null; onClose?: () => void; actions?: ReactNode };

type PanelProps = {
  /** Project Home has a short list with the same folder navigation as Files. */
  previewLimit?: number;
  local: ComponentProps<typeof WorkspaceFilesPanel>;
  onOpenStorageFile: (root: StorageRoot, file: StorageEntry) => void;
};

/**
 * The project's folders. A project is a record with folder connections; one
 * made before them (or on an older server) keeps the folders panel it had.
 */
export function ProjectFoldersPanel(props: PanelProps) {
  const { client, workspaceId } = props.local;
  const connections = useProjectFolderConnections(client, workspaceId, props.local.active);
  if (client && workspaceId && connections.data?.layout === 2) return <FolderConnectionsPanel previewLimit={props.previewLimit} local={props.local} client={client} workspaceId={workspaceId} folders={connections.data.folders} onOpenStorageFile={props.onOpenStorageFile} />;
  if (connections.data || withoutConnections(connections.error) || !client || !workspaceId) return <LegacyFoldersPanel {...props} />;
  return <div className="flex h-full min-h-0 flex-col bg-background/90">
    {!props.previewLimit && <PanelHeader wrapActions headerTarget={props.local.headerTarget} title={t("project_folders.title")}><ClosePanelButton onClose={props.local.onClose} /></PanelHeader>}
    {connections.error ? <PanelEmptyState icon={<AlertCircle />} title={t("workspace_files.open_failed_title")} description={projectErrorMessage(connections.error)}>
      <Button variant="outline" size="sm" onClick={() => void connections.refetch()}>{t("workspace_files.try_again")}</Button>
    </PanelEmptyState> : <div className="p-2"><ListSkeleton /></div>}
  </div>;
}

function canOpenFolder(folder: ProjectFolderStatus, index: number) {
  return index === 0 || Boolean(folder.localPath || (folder.remote && !isDriveFolder(folder)));
}

/**
 * The folders a project works with, main first: in Legal storage, in a
 * connected cloud storage or on this computer. Each opens in place where
 * this computer has it; its menu opens it in Finder or Explorer, makes it the
 * main folder, copies a folder only on this computer into Legal storage, or
 * removes it from the project.
 */
function FolderConnectionsPanel({ local, client, workspaceId, folders, onOpenStorageFile, previewLimit }: PanelProps & { client: LegalworkServerClient; workspaceId: string; folders: ProjectFolderStatus[] }) {
  const queries = useQueryClient();
  const navigate = useNavigate();
  const { change, busy } = useChangeProjectFolders(client, workspaceId);
  const [opened, setOpened] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ProjectFolderStatus | null>(null);
  const [copying, setCopying] = useState<ProjectFolderStatus | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // An added folder shows in the list, even when it was added from inside another folder.
  const picker = useFolderPicker({ client, workspaceId, enabled: !previewLimit, onPick: (folder) => void change(() => client.addProjectFolderConnection(workspaceId, folder.input), t("project_folders.added")).then((added) => { if (added) setOpened(""); }) });
  // Until this computer's drives are known, no folder is called only on this computer, nor placed on one.
  const drives = picker.places.loading ? undefined : picker.places.drives;
  const addFolder = previewLimit ? null : local.headerTarget
    ? <Tooltip>
      <TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label={t("project_folders.add")} aria-busy={busy} disabled={busy || !picker.available} onClick={() => void picker.choose()} />}>{busy ? <Loader2 className="animate-spin" /> : <FolderPlus />}</TooltipTrigger>
      <TooltipContent>{t("project_folders.add")}</TooltipContent>
    </Tooltip>
    : <Button variant="ghost" size="sm" className="h-7 gap-1.5 px-2 text-xs" aria-busy={busy} disabled={busy || !picker.available} onClick={() => void picker.choose()}>{busy ? <Loader2 className="size-3.5 animate-spin" /> : <FolderPlus className="size-3.5" />}{t("project_folders.add")}</Button>;
  const chrome: Chrome = { headerTarget: local.headerTarget, onClose: local.onClose, actions: addFolder };
  const main = folders.at(0);
  // The folders first, whatever their number: a folder opens when chosen, and stays open while the panel is.
  const view = opened;
  const back = { label: t("project_folders.title"), onSelect: () => setOpened("") };
  // The main folder is the project's own folder: new files go there.
  if (main && view === main.id) return <>{picker.dialog}<WorkspaceFilesPanel {...local} parentCrumb={back} headerActions={addFolder} /></>;
  const shown = folders.find((folder) => folder.id === view);
  if (shown?.localPath) return <>{picker.dialog}<LocalFolderView client={client} workspaceId={workspaceId} root={shown.localPath} name={shown.name} back={back} chrome={chrome} onOpenFile={local.onOpenFile} /></>;
  // A cloud folder without a copy here is browsed online, only that folder; a colleague's on a drive only where this computer has it.
  if (shown?.remote && !isDriveFolder(shown)) return <>{picker.dialog}<RemoteFolderView client={client} workspaceId={workspaceId} back={back} chrome={chrome} onOpenFile={onOpenStorageFile} base={shown.remote.folder.path}
    root={{ id: shown.remote.connectionId, name: shown.name, kind: "linked", writable: false, provider: folderProvider(shown) }} /></>;
  if (previewLimit) return <HomeFolderList local={local} limit={previewLimit} folders={folders.slice(0, previewLimit).map((folder, index) => ({
    id: folder.id, name: folder.name, detail: syncError(folder) ?? folderPlace(folder),
    icon: <FolderKindIcon kind={folder.kind} provider={folderProvider(folder)} className="size-5" />,
    onOpen: canOpenFolder(folder, index) ? () => setOpened(folder.id) : undefined,
  }))} />;
  const refresh = async () => {
    setRefreshing(true);
    await client.syncProjectFolderConnections(workspaceId).catch(() => undefined);
    await queries.invalidateQueries({ queryKey: connectionsKey(client, workspaceId) });
    setRefreshing(false);
  };
  const actions = (folder: ProjectFolderStatus, index: number, connect = connectService(workspaceId, folder)): ComponentProps<typeof FileEntryActions>["actions"] => [
    ...(connect ? [{ label: connect.label, icon: <Plug />, onClick: () => navigate(connect.route) }] : []),
    // Legal storage's copy here is the app's own: the folder opens where people know it, on the Files page.
    ...(folder.kind === "legal-storage" && folder.storagePath !== undefined ? [{ label: t("project_folders.open_in_files"), icon: <FolderSearch />,
      onClick: () => navigate(`/files?${new URLSearchParams({ root: LEGAL_STORAGE, path: folder.storagePath ?? "" })}`) }] : []),
    ...(folder.kind !== "legal-storage" && folder.localPath && isDesktopRuntime() ? [{ label: t(isWindowsPlatform() ? "project_folders.open_explorer" : "project_folders.open_finder"), icon: <FolderOpen />,
      onClick: () => void openDesktopPath(folder.localPath ?? "").catch((error: unknown) => toast.error(projectErrorMessage(error))) }] : []),
    ...(index > 0 ? [{ label: t("project_folders.make_main"), icon: <Star />, disabled: busy,
      onClick: () => void change(() => client.makeMainProjectFolderConnection(workspaceId, folder.id), t("project_folders.made_main", { name: folder.name })) }] : []),
    ...(onlyHere(drives, folder) && picker.places.legalStorage ? [{ label: t("project_folders.copy_action"), icon: <CloudUpload />, disabled: folder.state === "copying", onClick: () => setCopying(folder) }] : []),
    ...(folders.length > 1 ? [{ label: t("folders.remove"), icon: <Unlink />, destructive: true, disabled: busy, onClick: () => setRemoving(folder) }] : []),
  ];

  return <div className="flex h-full min-h-0 flex-col bg-background/90">
    {picker.dialog}
    <PanelHeader wrapActions headerTarget={chrome.headerTarget} title={t("project_folders.title")}>
      {addFolder}
      <Button variant="ghost" size="icon-sm" aria-label={t("workspace_files.refresh_folder")} disabled={refreshing} onClick={() => void refresh()}><RotateCw className={cn(refreshing && "animate-spin")} /></Button>
      <ClosePanelButton onClose={chrome.onClose} />
    </PanelHeader>
    <div className="min-h-0 flex-1 overflow-y-auto p-2">
      {!folders.length ? <PanelEmptyState icon={<FolderIcon open />} title={t("project_folders.empty_title")} description={t("project_folders.empty_description")}>
        <Button variant="outline" size="sm" disabled={!picker.available} onClick={() => void picker.choose()}><FolderPlus />{t("project_folders.add")}</Button>
      </PanelEmptyState> : folders.map((folder, index) => {
        // The main folder always opens, as the project's own folder; the others where this computer has them or online.
        const openable = canOpenFolder(folder, index);
        const drive = folderDrive(picker.places.drives, folder);
        const here = onlyHere(drives, folder);
        const placed = drives !== undefined || (folder.kind !== "local" && !isDriveFolder(folder));
        // Only here: where on this computer, said once ("Only on this computer › Documents › …").
        const detail = here ? [t("project_folders.only_here"), ...folder.location.slice(0, -1)].join(" › ") : placed ? folderPlace(folder, drive) : "";
        const error = syncError(folder);
        return <Fragment key={folder.id}><FileEntryActions name={folder.name} actions={actions(folder, index)}>
          <FileBrowserRow title={`${folder.name}\n${detail}`} disabled={!openable} onClick={() => setOpened(folder.id)} className="min-h-12 disabled:cursor-default"
            icon={<FolderKindIcon kind={folder.kind} drive={drive} provider={folderProvider(folder)} className="size-6" />}
            trailing={openable && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/50" />}>
            <span className="flex min-w-0 items-center gap-2"><span className="truncate">{folder.name}</span>
              {index === 0 && folders.length > 1 && <Badge variant="secondary" className="h-5 shrink-0 rounded-md px-1.5 text-[11px] font-normal text-muted-foreground">{t("project_folders.main")}</Badge>}
              <FolderStateChip folder={folder} />{folder.shared && !here && folder.kind !== "legal-storage" ? <UncheckedAccessNote inRow /> : null}</span>
            <span className={cn("block truncate text-[11px]", error ? "text-destructive" : "text-muted-foreground")}>{error ?? detail}</span>
          </FileBrowserRow>
        </FileEntryActions>
        <HeldDeletions client={client} workspaceId={workspaceId} folder={folder} className="pb-1.5 pl-[42px] pr-2" />
        <MissingDriveFolder client={client} workspaceId={workspaceId} folder={folder} className="pb-1.5 pl-[42px] pr-2" /></Fragment>;
      })}
    </div>
    <ConfirmModal open={removing !== null} variant="danger" title={t("project_folders.remove_title", { name: removing?.name ?? "" })} message={t("project_folders.remove_body")}
      confirmLabel={t("folders.remove")} cancelLabel={t("common.cancel")} pending={busy}
      onCancel={() => setRemoving(null)}
      onConfirm={() => { const folder = removing; if (folder) void change(() => client.removeProjectFolderConnection(workspaceId, folder.id), t("folders.removed")).then(() => setRemoving(null)); }} />
    {copying && <CopyToLegalStorageDialog client={client} workspaceId={workspaceId} folder={copying} onClose={() => setCopying(null)} />}
  </div>;
}

/**
 * Every folder connected to the project, in one list: the project folder,
 * further folders on this computer and folders in connected storage. Each
 * opens in place. Whole storage connections are not part of a project.
 */
function LegacyFoldersPanel({ local, onOpenStorageFile, previewLimit }: PanelProps) {
  const { client, workspaceId } = local;
  const queries = useQueryClient();
  const sources = useRemoteFolderSources(client, !previewLimit);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const shared = useConnectSharedFolder(client, workspaceId);
  const folders = useQuery({ queryKey: ["project-folders", client?.baseUrl, workspaceId], queryFn: () => client!.projectFolders(workspaceId!), enabled: Boolean(client && workspaceId && local.active), retry: false });
  useAnnounceConnectedFolders(workspaceId, folders.data?.folders);
  // Same query as the project's sync notices: who removes a folder decides whether it leaves the project for everyone.
  const sync = useQuery({ queryKey: ["project-sync", workspaceId], queryFn: () => client!.projectSyncStatus(workspaceId!), enabled: Boolean(client && workspaceId && local.active && !previewLimit), retry: false });
  const role = sync.data?.mode === "synced" ? sync.data.role : undefined;
  const [confirming, setConfirming] = useState<{ name: string; run: () => Promise<unknown> } | null>(null);
  const remote = useQuery({ queryKey: ["project-remote-folders", workspaceId], queryFn: () => client!.projectRemoteFolders(workspaceId!), enabled: Boolean(client && workspaceId && local.active), retry: false });
  const refresh = () => Promise.all([
    queries.invalidateQueries({ queryKey: ["project-folders", client?.baseUrl, workspaceId] }),
    queries.invalidateQueries({ queryKey: ["project-remote-folders", workspaceId] }),
    queries.invalidateQueries({ queryKey: ["project", workspaceId] }),
    queries.invalidateQueries({ queryKey: ["storage-roots", workspaceId] }),
  ]);
  const change = async (operation: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try { await operation(); await refresh(); if (done) toast.success(done); return true; }
    catch (error) { toast.error(projectErrorMessage(error)); return false; }
    finally { setBusy(false); }
  };
  /** A folder the shared project carries leaves it for everyone when its owner removes it (after asking), only here when a colleague does. */
  const remove = (name: string, shared: boolean, run: () => Promise<unknown>) => {
    if (shared && role === "owner") setConfirming({ name, run });
    else void change(run, t(shared && role === "member" ? "folders.removed_here" : "folders.removed"));
  };
  const connectComputerFolder = async () => {
    const picked = await pickConnectionFolder(t("folders.connect"));
    if (typeof picked === "string" && client && workspaceId && await change(() => client.connectProjectFolders(workspaceId, [picked]), t("folders.connected"))) setOpened("list");
  };
  const others = (folders.data?.folders.length ?? 0) + (folders.data?.unconnected?.length ?? 0) + (remote.data?.folders.length ?? 0);
  // A project with only its own folder opens straight into it, as before.
  const view = opened ?? (!previewLimit && folders.data && remote.data && !others ? { kind: "main" } : "list");
  const back = { label: t("folders.title"), onSelect: () => setOpened("list") };
  const connect = client && workspaceId ? <ConnectFolderMenu align="end" disabled={busy}
    trigger={local.headerTarget
      ? <Button variant="ghost" size="icon-sm" aria-label={t("folders.connect")} title={t("folders.connect")}><FolderPlus /></Button>
      : <Button variant="ghost" size="sm" className="h-7 gap-1.5 px-2 text-xs"><FolderPlus className="size-3.5" />{t("folders.connect")}</Button>}
    onComputer={isDesktopRuntime() ? () => void connectComputerFolder() : undefined}
    onStorage={sources.data?.sources.length ? () => setPicking(true) : undefined} /> : null;
  const chrome: Chrome = { headerTarget: local.headerTarget, onClose: local.onClose, actions: previewLimit ? null : connect };
  const picker = picking && client && workspaceId ? <RemoteFolderPicker client={client} sources={sources.data?.sources ?? []} onClose={() => setPicking(false)} onSelect={(folder) => {
    setPicking(false);
    void change(async () => client.linkProjectFolders(workspaceId, (await client.getProjectDetails(workspaceId)).revision, [{ sourceWorkspaceId: folder.sourceWorkspaceId, connectionId: folder.connectionId, path: folder.path }]), t("folders.connected")).then((added) => { if (added) setOpened("list"); });
  }} /> : null;

  if (view !== "list" && view.kind === "main") return <>{picker}<WorkspaceFilesPanel {...local} parentCrumb={back} headerActions={chrome.actions} /></>;
  if (view !== "list" && view.kind === "local") {
    const folder = folders.data?.folders.find((item) => item.id === view.id);
    if (folder && client && workspaceId) return <>{picker}<LocalFolderView client={client} workspaceId={workspaceId} root={folder.path} name={folder.name} back={back} chrome={chrome} onOpenFile={local.onOpenFile} /></>;
  }
  if (view !== "list" && view.kind === "remote") {
    const folder = remote.data?.folders.find((item) => item.location.id === view.id);
    if (folder && client && workspaceId) return <>{picker}<RemoteFolderView client={client} workspaceId={workspaceId} back={back} chrome={chrome} onOpenFile={onOpenStorageFile}
      root={{ id: folder.connectionId, name: folder.location.folder.name, kind: "linked", writable: false, provider: folder.location.folder.namespace?.split(":")[0] }} /></>;
  }

  const main = folders.data?.main;
  if (previewLimit) {
    if (folders.isPending || remote.isPending) return <ListSkeleton />;
    if (folders.error) return <p role="alert" className="p-4 text-xs text-destructive">{projectErrorMessage(folders.error)}</p>;
    const items: HomeFolder[] = [];
    if (main) items.push({ id: "main", name: main.name, detail: folderLocationLabel(main.location),
      icon: <FolderIcon className="size-5" />, onOpen: () => setOpened({ kind: "main" }) });
    for (const folder of folders.data.folders) {
      if (items.length >= previewLimit) break;
      items.push({ id: `local:${folder.id}`, name: folder.name, detail: folder.available ? folderLocationLabel(folder.location) : t("folders.unavailable"),
        icon: <FolderIcon className="size-5" />, onOpen: folder.available ? () => setOpened({ kind: "local", id: folder.id }) : undefined });
    }
    for (const { location, status } of remote.data?.folders ?? []) {
      if (items.length >= previewLimit) break;
      items.push({ id: `remote:${location.id}`, name: location.folder.name, detail: location.connectionName, icon: <FolderIcon className="size-5" cloud />,
        onOpen: status === "available" ? () => setOpened({ kind: "remote", id: location.id }) : undefined });
    }
    return <HomeFolderList local={local} limit={previewLimit} folders={items} />;
  }
  return <div className="flex h-full min-h-0 flex-col bg-background/90">
    {picker}
    <PanelHeader wrapActions headerTarget={chrome.headerTarget} title={t("folders.title")}>
      {connect}
      <Button variant="ghost" size="icon-sm" aria-label={t("workspace_files.refresh_folder")} disabled={folders.isFetching || remote.isFetching} onClick={() => void refresh()}><RotateCw className={cn((folders.isFetching || remote.isFetching) && "animate-spin")} /></Button>
      <ClosePanelButton onClose={chrome.onClose} />
    </PanelHeader>
    <div className="min-h-0 flex-1 overflow-y-auto p-2">
      {folders.isPending ? <ListSkeleton /> : folders.error ? <PanelEmptyState icon={<AlertCircle />} title={t("workspace_files.open_failed_title")} description={projectErrorMessage(folders.error)}>
        <Button variant="outline" size="sm" onClick={() => void folders.refetch()}>{t("workspace_files.try_again")}</Button>
      </PanelEmptyState> : <>
        {/* The project folder cannot be removed; its spacer keeps the chevrons aligned with the other rows' menus. */}
        {main && <div className="flex min-w-0 items-center"><div className="min-w-0 flex-1"><FolderRow name={main.name} title={main.path} network={main.location.kind === "network"} cloud={main.location.kind === "cloud"} brand={main.location.kind === "cloud" ? { service: main.location.service } : undefined} badge={t("folders.project_folder")} detail={folderLocationLabel(main.location)} onOpen={() => setOpened({ kind: "main" })} /></div><span aria-hidden className="size-8 shrink-0" /></div>}
        {folders.data.folders.map((folder) => <FileEntryActions key={folder.id} name={folder.name} actions={[{ label: t("folders.remove"), icon: <Unlink />, destructive: true, disabled: busy,
          onClick: () => remove(folder.name, Boolean(folder.shared), () => client!.disconnectProjectFolder(workspaceId!, folder.id)) }]}>
          <FolderRow name={folder.name} title={folder.path} network={folder.location.kind === "network"} cloud={folder.location.kind === "cloud"} brand={folder.location.kind === "cloud" ? { service: folder.location.service } : undefined} unavailable={!folder.available}
            detail={!folder.available ? t("folders.unavailable") : folder.shared?.main ? `${folderLocationLabel(folder.location)} · ${t("folders.shared_project_folder")}` : folder.auto ? `${folderLocationLabel(folder.location)} · ${t("folders.connected_automatically")}` : folderLocationLabel(folder.location)}
            onOpen={() => setOpened({ kind: "local", id: folder.id })} />
        </FileEntryActions>)}
        {folders.data.unconnected?.map((folder) => <UnconnectedFolderRow key={folder.id} folder={folder} busy={shared.busy === folder.id} canChoose={shared.canChoose} onConnect={() => void shared.connect(folder)} />)}
        {remote.data?.folders.map((folder) => <FileEntryActions key={folder.location.id} name={folder.location.folder.name} actions={[{ label: t("folders.remove"), icon: <Unlink />, destructive: true, disabled: busy,
          onClick: () => remove(folder.location.folder.name, true, async () => client!.unlinkProjectFolder(workspaceId!, (await client!.getProjectDetails(workspaceId!)).revision, folder.location.id)) }]}>
          <FolderRow name={folder.location.folder.name} title={`${folder.location.connectionName} / ${linkedFolderDisplayPath(folder.location.folder) || "/"}`} brand={{ provider: folder.location.folder.namespace?.split(":")[0] }} cloud unavailable={folder.status !== "available"}
            detail={folder.status === "available" ? `${folder.location.connectionName}${folder.location.folder.path ? ` / ${linkedFolderDisplayPath(folder.location.folder)}` : ""}` : folder.error ?? t("folders.unavailable")}
            onOpen={() => setOpened({ kind: "remote", id: folder.location.id })} />
        </FileEntryActions>)}
        {/* A link taken off this computer stays in the project for everyone else and waits for Connect here. */}
        {remote.data?.removed?.map((location) => {
          const address = `${location.connectionName}${location.folder.path ? ` / ${linkedFolderDisplayPath(location.folder)}` : ""}`;
          return <FileBrowserRow key={location.id} title={address} muted disabled={busy} onClick={() => void change(() => client!.reconnectProjectFolder(workspaceId!, location.id), t("folders.connected"))} className="min-h-12 disabled:cursor-default"
            icon={<FolderMark brand={{ provider: location.folder.namespace?.split(":")[0] }} cloud empty />}
            trailing={<Badge variant="outline" className="h-6 rounded-md">{t("folders.connect_found")}</Badge>}>
            <span className="block truncate">{location.folder.name}</span>
            <span className="block truncate text-[11px] text-muted-foreground">{t("folders.removed_here_row", { address })}</span>
          </FileBrowserRow>;
        })}
        {remote.error && <p role="status" className="px-2.5 py-2 text-xs text-muted-foreground">{projectErrorMessage(remote.error)}</p>}
      </>}
    </div>
    <AlertDialog open={confirming !== null} onOpenChange={(open) => { if (!open) setConfirming(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("folders.remove_everyone_title", { name: confirming?.name ?? "" })}</AlertDialogTitle>
          <AlertDialogDescription>{t("folders.remove_everyone_body")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => { const run = confirming?.run; setConfirming(null); if (run) void change(run, t("folders.removed_everyone")); }}>{t("folders.remove_everyone")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}

type HomeFolder = { id: string; name: string; detail: string; icon: ReactNode; onOpen?: () => void };

/** Connections come first. Fill any space left with recently modified files in the main folder. */
function HomeFolderList({ local, folders, limit }: { local: PanelProps["local"]; folders: HomeFolder[]; limit: number }) {
  const remaining = limit - folders.length;
  const { listing } = useWorkspaceDirectory({ ...local, active: local.active && remaining > 0 && folders.length > 0 }, "");
  if (!folders.length) return <p className="m-auto p-4 text-center text-xs text-muted-foreground">{t("project_folders.empty_title")}</p>;
  const files = remaining ? listing.data?.entries.filter(entry => entry.kind === "file" && visibleWorkspaceEntry(entry))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, remaining) : [];
  return <div className="min-w-0 overflow-auto p-2">
    {folders.map((folder, index) => <FileBrowserRow key={folder.id} icon={folder.icon} className="h-11" title={folder.detail}
      disabled={!folder.onOpen} muted={!folder.onOpen} onClick={folder.onOpen}
      trailing={folder.onOpen && <ChevronRight className="size-3.5 text-muted-foreground" />}>
      <span className="flex items-center gap-2"><span className="truncate">{folder.name}</span>
        {index === 0 && folders.length > 1 && <Badge variant="secondary" className="shrink-0 text-[11px] font-normal">{t("project_folders.main")}</Badge>}
      </span>
      <span className="block truncate text-xs text-muted-foreground">{folder.detail}</span>
    </FileBrowserRow>)}
    {files?.map(file => <FileBrowserRow key={file.path} className="h-11" title={file.name}
      icon={<ArtifactIcon type={classifyOpenTarget(file.name, "file")} className="size-5" />} onClick={() => local.onOpenFile(file, true)}>
      {file.name}
    </FileBrowserRow>)}
    {remaining > 0 && listing.isError && <p role="alert" className="px-2 py-1 text-xs text-destructive">{projectErrorMessage(listing.error)}</p>}
  </div>;
}

/** The folder's name beside its provider's logo (or a folder), and its role (`badge`); where it is shows on hover. A problem shows below the name. */
function FolderRow(props: { name: string; detail: string; title: string; badge?: string; brand?: FolderBrand; network?: boolean; cloud?: boolean; unavailable?: boolean; onOpen: () => void }) {
  return <FileBrowserRow title={`${props.badge ? `${props.detail} · ${props.badge}` : props.detail}\n${props.title}`} muted={props.unavailable} disabled={props.unavailable} onClick={props.onOpen} className="disabled:cursor-default"
    icon={<FolderMark brand={props.brand} network={props.network} cloud={props.cloud} empty={props.unavailable} />}
    trailing={!props.unavailable && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/50" />}>
    <span className="flex min-w-0 items-center gap-2"><span className="truncate">{props.name}</span>
      {props.badge && <Badge variant="secondary" className="h-5 shrink-0 rounded-md px-1.5 text-[11px] font-normal text-muted-foreground">{props.badge}</Badge>}</span>
    {props.unavailable && <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-destructive">
      <AlertCircle className="size-3 shrink-0" /><span className="truncate">{props.detail}</span>
    </span>}
  </FileBrowserRow>;
}

/** A folder's mark: its provider's logo, a network drive, a cloud folder, or a folder. */
function FolderMark({ brand, network, cloud, empty }: { brand?: FolderBrand; network?: boolean; cloud?: boolean; empty?: boolean }) {
  const logo = folderLogo(brand);
  if (logo) return <span className="flex size-6 shrink-0 items-center justify-center"><img src={logo} alt="" aria-hidden className={cn("size-5 object-contain", empty && "opacity-50")} /></span>;
  return network ? <NetworkDriveIcon className="size-6" empty={empty} /> : <FolderIcon className="size-6 shrink-0" cloud={cloud} empty={empty} />;
}

/**
 * A folder colleagues share that this computer has not connected: one click
 * uses it where it was found, or asks for it. The shared project folder
 * becomes this project's folder.
 */
function UnconnectedFolderRow(props: { folder: UnconnectedProjectFolder; busy: boolean; canChoose: boolean; onConnect: () => void }) {
  const { folder } = props;
  const action = !folder.found ? "folders.choose_folder" : folder.main ? "folders.use_folder" : "folders.connect_found";
  const detail = folder.removed ? t("folders.removed_here_row", { address: folder.address })
    : folder.main ? folder.found ? t("folders.shared_main_found", { found: folder.found }) : t("folders.shared_main_not_connected", { address: folder.address })
    : t("folders.not_connected", { address: folder.address });
  return <FileBrowserRow title={folder.found ?? folder.address} muted disabled={props.busy || (!folder.found && !props.canChoose)} onClick={props.onConnect} className="min-h-12 disabled:cursor-default"
    icon={<FolderMark brand={{ service: folder.service }} network={folder.kind === "network"} cloud={folder.kind === "cloud"} empty />}
    trailing={<Badge variant="outline" className="h-6 rounded-md">{props.busy ? <Loader2 className="animate-spin" /> : t(action)}</Badge>}>
    <span className="block truncate">{folder.name}</span>
    <span className="block truncate text-[11px] text-muted-foreground">{detail}</span>
  </FileBrowserRow>;
}

export function ClosePanelButton({ onClose }: { onClose?: () => void }) {
  return onClose ? <Tooltip>
    <TooltipTrigger render={<Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={t("workspace_files.close_panel")}><PanelRightClose /></Button>} />
    <TooltipContent>{t("workspace_files.close_panel")}</TooltipContent>
  </Tooltip> : null;
}

type Listed = { kind: "file" | "folder"; name: string; path: string; size?: number | null };

/** The same header, breadcrumbs and rows as the project folder's own list. */
function FolderListing(props: { crumbs: { label: string; onSelect: () => void }[]; entries?: Listed[]; loading: boolean; error: unknown; fetching: boolean; onRefresh: () => void; onOpen: (entry: Listed) => void; footer?: ReactNode; chrome: Chrome }) {
  return <div className="flex h-full min-h-0 flex-col bg-background/90">
    <PanelHeader wrapActions headerTarget={props.chrome.headerTarget} title={t("workspace_files.files")}
      icon={<FolderBackButton onBack={props.crumbs.at(-2)?.onSelect} />}>
      {props.chrome.actions}
      <Button variant="ghost" size="icon-sm" aria-label={t("workspace_files.refresh_folder")} disabled={props.fetching} onClick={props.onRefresh}><RotateCw className={cn(props.fetching && "animate-spin")} /></Button>
      <ClosePanelButton onClose={props.chrome.onClose} />
    </PanelHeader>
    <nav aria-label={t("workspace_files.current_folder")} className="no-scrollbar flex h-(--lw-panel-toolbar-height) shrink-0 items-center gap-0.5 overflow-x-auto whitespace-nowrap border-b border-border/70 bg-background/80 px-2.5 backdrop-blur-xl">
      {props.crumbs.map((crumb, index) => {
        const current = index === props.crumbs.length - 1;
        return <span key={index} className="flex shrink-0 items-center gap-0.5">
          {index > 0 && <ChevronRight className="size-3 shrink-0 text-muted-foreground/50" />}
          <button type="button" disabled={current} aria-current={current ? "location" : undefined} onClick={crumb.onSelect}
            className={cn("shrink-0 rounded-md px-1.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40", current ? "font-medium text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>{crumb.label}</button>
        </span>;
      })}
    </nav>
    <div className="min-h-0 flex-1 overflow-y-auto p-2">
      {props.loading ? <ListSkeleton /> : props.error ? <PanelEmptyState icon={<AlertCircle />} title={t("workspace_files.open_failed_title")} description={projectErrorMessage(props.error)}>
        <Button variant="outline" size="sm" onClick={props.onRefresh}>{t("workspace_files.try_again")}</Button>
      </PanelEmptyState> : !props.entries?.length ? <PanelEmptyState icon={<FolderIcon open />} title={t("workspace_files.empty_title")} description={t("folders.empty_folder")} /> : <>
        {props.entries.map((entry) => <FileBrowserRow key={entry.path} title={entry.name} onClick={() => props.onOpen(entry)}
          icon={entry.kind === "folder" ? <FolderIcon /> : <ArtifactIcon type={classifyOpenTarget(entry.name, "file")} className="size-5" />}
          trailing={entry.kind === "folder" ? <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/50 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" /> : typeof entry.size === "number" ? <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{formatFileSize(entry.size)}</span> : null}>
          {entry.name}
        </FileBrowserRow>)}
        {props.footer}
      </>}
    </div>
  </div>;
}

function crumbsFor(back: { label: string; onSelect: () => void }, name: string, segments: string[], go: (depth: number) => void) {
  return [back, { label: name, onSelect: () => go(0) }, ...segments.map((label, index) => ({ label, onSelect: () => go(index + 1) }))];
}

/** A further folder on this computer, read through the project's file access by absolute path. */
function LocalFolderView(props: { client: LegalworkServerClient; workspaceId: string; root: string; name: string; back: { label: string; onSelect: () => void }; chrome: Chrome; onOpenFile: (entry: LegalworkWorkspaceDirectoryEntry, permanent?: boolean) => void }) {
  const [segments, setSegments] = useState<string[]>([]);
  const separator = props.root.includes("\\") && !props.root.includes("/") ? "\\" : "/";
  const path = [props.root.replace(/[\\/]+$/, ""), ...segments].join(separator);
  const list = useQuery({ queryKey: ["workspace-files", props.workspaceId, path, props.client.baseUrl], queryFn: () => props.client.listWorkspaceDirectory(props.workspaceId, path), staleTime: 15_000, refetchOnWindowFocus: "always" });
  const entries = list.data?.entries.filter((entry) => !entry.name.startsWith(".")).map((entry): Listed & { source: LegalworkWorkspaceDirectoryEntry } => ({ kind: entry.kind === "dir" ? "folder" : "file", name: entry.name, path: entry.path, size: entry.size, source: entry }));
  return <FolderListing chrome={props.chrome} crumbs={crumbsFor(props.back, props.name, segments, (depth) => setSegments((items) => items.slice(0, depth)))}
    entries={entries} loading={list.isPending} error={list.error} fetching={list.isFetching} onRefresh={() => void list.refetch()}
    onOpen={(entry) => { if (entry.kind === "folder") setSegments((items) => [...items, entry.name]); else props.onOpenFile({ kind: "file", name: entry.name, path: entry.path, size: entry.size ?? undefined }); }} />;
}

/** A folder linked from connected storage: only that folder, never the rest of its drive. */
function RemoteFolderView(props: { client: LegalworkServerClient; workspaceId: string; root: StorageRoot; base?: string; back: { label: string; onSelect: () => void }; chrome: Chrome; onOpenFile: (root: StorageRoot, file: StorageEntry) => void }) {
  // The folders opened below the linked folder (`base` in its connection, or the top of a linked root).
  const [trail, setTrail] = useState<{ path: string; name: string }[]>([]);
  const path = trail.at(-1)?.path ?? props.base ?? "";
  const [pages, setPages] = useState<(string | undefined)[]>([undefined]);
  const list = useQuery({
    queryKey: ["project-folder-children", props.workspaceId, props.root.id, path, pages],
    queryFn: async () => {
      const results = await Promise.all(pages.map((cursor) => props.client.storageChildren(props.workspaceId, props.root.id, path, cursor)));
      return { entries: results.flatMap((page) => page.entries), nextCursor: results.at(-1)?.nextCursor };
    },
    staleTime: 15_000, retry: false,
  });
  const go = (next: typeof trail) => { setTrail(next); setPages([undefined]); };
  return <FolderListing chrome={props.chrome} crumbs={crumbsFor(props.back, props.root.name, trail.map((crumb) => crumb.name), (depth) => go(trail.slice(0, depth)))}
    entries={list.data?.entries} loading={list.isPending} error={list.error} fetching={list.isFetching} onRefresh={() => void list.refetch()}
    onOpen={(entry) => { const file = list.data?.entries.find((item) => item.path === entry.path); if (!file) return; if (file.kind === "folder") go([...trail, { path: file.path, name: file.name }]); else props.onOpenFile(props.root, file); }}
    footer={list.data?.nextCursor ? <Button variant="ghost" size="sm" className="mt-1 w-full text-xs text-muted-foreground" onClick={() => setPages((items) => [...items, list.data?.nextCursor])}>{t("projects.remote.next_page")}</Button> : null} />;
}

function ListSkeleton() {
  return <div className="space-y-0.5">{["56%", "72%", "44%", "64%"].map((width) => <div key={width} className="flex items-center gap-2.5 px-2.5 py-2"><Skeleton className="size-5 shrink-0 rounded-md" /><Skeleton className="h-3.5 rounded" style={{ width }} /></div>)}</div>;
}
