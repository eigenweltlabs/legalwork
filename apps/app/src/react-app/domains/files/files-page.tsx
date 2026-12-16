import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Activity, AppWindow, Building2, ChevronRight, FolderPlus, History, Loader2, Lock, Plus, Search, Trash2, Upload, UserRound, Users } from "lucide-react";
import type { FolderLink, StorageEntry, StorageRoot } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { storageDisplayPath } from "@/app/lib/storage-display-path";
import { readStorageDrop, storageUploadFiles, uploadStorageBatch, type StorageUploadBatch } from "@/app/lib/storage-upload";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/sonner";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsMobile } from "@/hooks/use-mobile";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { ControlActionScope } from "@/react-app/shell/control/control-provider";
import { integrationsRoute } from "@/react-app/shell/workspace-routes";
import { useUiStateStore } from "@/react-app/shell/ui-state-store";
import { useOrgPolicyForbids } from "../connections/org-policy";
import { ArtifactIcon } from "../session/artifacts/artifact-icon";
import { classifyOpenTarget } from "../session/artifacts/open-target";
import { DocumentPane } from "../session/panel/document-pane";
import { filesPanelKey } from "../session/panel/panel-scope";
import { usePanelTabStore, useSessionPanelState } from "../session/panel/panel-tab-store";
import { SidePanel } from "../session/panel/side-panel";
import { StorageEntryMenu } from "../session/panel/storage-entry-menu";
import { storageFileTab } from "../session/panel/storage-file-tab";
import { AddStorageDialog } from "./add-storage-dialog";
import { DriveMark, driveHint, driveName, isDrive } from "./drive-mark";
import { FileVersionsDialog } from "./file-versions-dialog";
import { FolderActivityDialog } from "./folder-activity-dialog";
import { FolderLinkDialog } from "./folder-link-dialog";
import { FolderShareDialog } from "./folder-share-dialog";
import { canEdit, canManage } from "./legal-storage-labels";
import { LegalStorageTrash } from "./legal-storage-trash";
import { openStorageFileInApp } from "./open-in-app";

// Keep this identity stable: control registration updates the surrounding app.
const noControlSessions: readonly string[] = [];

/**
 * The firm's documents like a DMS: Legal storage, the network drives and
 * sync folders on this computer, and every connected storage, browsed,
 * searched and arranged in one table. Legal storage also keeps each file's
 * versions and a Trash. A file opens beside the list in the viewer the chats
 * have, or in its own app (open-in-app.ts).
 */
export function FilesPage({ client, workspaceId }: { client: LegalworkServerClient | null; workspaceId: string | null }) {
  const queries = useQueryClient();
  const [params, setParams] = useSearchParams();
  const rootId = params.get("root");
  const path = params.get("path") ?? "";
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const navigate = useNavigate();
  const storageForbidden = useOrgPolicyForbids("storage.allowPersonal");
  const [checkingStorage, setCheckingStorage] = useState(false);
  const [suggestions, setSuggestions] = useState<StorageRoot[]>([]);
  const [creating, setCreating] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState("");
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [linking, setLinking] = useState<{ path: string; name: string; kind: FolderLink["objectId"] } | null>(null);
  const [sharing, setSharing] = useState<{ path: string; name: string } | null>(null);
  const [versions, setVersions] = useState<{ path: string; name: string; editable: boolean } | null>(null);
  const [activity, setActivity] = useState<{ path: string; name: string } | null>(null);
  const dragged = useRef<StorageEntry | null>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  // Whether the page is still open, so an upload stops when it closes. Set again on every start:
  // React starts a page twice in development (StrictMode), stopping it in between.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const scope = filesPanelKey(workspaceId ?? "");
  const panel = useSessionPanelState(scope);
  const panelOpen = useUiStateStore((state) => state.sidePanelState[scope] === "panel");
  const [panelHost, setPanelHost] = useState<HTMLDivElement | null>(null);
  const mobile = useIsMobile();
  const viewing = panelOpen && panel.tabs.length > 0;
  const closeViewer = () => useUiStateStore.getState().setSidePanelState(scope, null);
  // The viewer's working copies are in the project Files is browsed through.
  const workspaceRoot = useQuery({
    queryKey: ["files-workspace-root", client?.baseUrl, workspaceId],
    queryFn: async () => (await client!.listWorkspaces()).items.find((item) => item.id === workspaceId)?.path ?? "",
    enabled: Boolean(client && workspaceId),
  }).data ?? "";
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const roots = useQuery({
    queryKey: ["files-roots", client?.baseUrl, workspaceId],
    queryFn: () => client!.storageRoots(workspaceId!),
    enabled: Boolean(client && workspaceId),
    networkMode: "always",
    retry: false,
  });
  const openIntegrations = () => navigate(integrationsRoute("storage"));
  const addStorage = async () => {
    if (!client || !workspaceId || storageForbidden) return openIntegrations();
    setCheckingStorage(true);
    // Refresh on each click. Only drives without an installed connection come back as disks.
    const latest = await roots.refetch({ cancelRefetch: false });
    if (!live.current) return;
    setCheckingStorage(false);
    const drives = latest.data?.roots.filter(item => item.kind === "disk" && item.localPath);
    if (latest.isError || !drives?.length) return openIntegrations();
    setSuggestions(drives);
  };
  // What is installed: Legal storage and connections. A project's folders show in the project; a drive found here once added as a connection.
  const locations = useMemo(() => (roots.data?.roots ?? []).filter((root) => root.kind !== "linked" && root.kind !== "disk"), [roots.data]);
  const root = locations.find((item) => item.id === rootId);
  const trash = root?.kind === "firm" && params.get("view") === "trash";
  useEffect(() => { setQuery(""); setSearch(""); }, [rootId, path, trash]);
  const children = useInfiniteQuery({
    queryKey: ["storage-children", workspaceId, root?.id, path],
    queryFn: ({ pageParam }) => client!.storageChildren(workspaceId!, root!.id, path, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    enabled: Boolean(client && workspaceId && root && !trash),
  });
  const results = useQuery({
    queryKey: ["storage-filename-search", workspaceId, root?.id, path, search],
    queryFn: ({ signal }) => client!.storageFilenameSearch(workspaceId!, root!.id, { query: search, path }, signal),
    enabled: Boolean(client && workspaceId && root && search),
  });
  const entries = search ? results.data?.entries ?? [] : (children.data?.pages ?? []).flatMap((page) => page.entries);
  const here = children.data?.pages[0]?.folder;
  const drive = Boolean(root && isDrive(root));
  // Nothing goes into a folder seen by name only.
  const filesHere = Boolean(root?.writable && !trash && !here?.limited);

  const go = (next: StorageRoot | null, nextPath = "", view?: "trash") => {
    const search = new URLSearchParams();
    if (next) search.set("root", next.id);
    if (nextPath) search.set("path", nextPath);
    if (view) search.set("view", view);
    setParams(search);
  };
  const refresh = () => {
    void queries.invalidateQueries({ queryKey: ["storage-children", workspaceId, root?.id] });
    void queries.invalidateQueries({ queryKey: ["storage-filename-search", workspaceId, root?.id] });
  };
  const open = (entry: StorageEntry) => {
    if (!root || !client || !workspaceId) return;
    if (entry.kind === "folder") { go(root, entry.path); return; }
    // Beside the list; the next file clicked takes its place unless this one was kept or changed.
    usePanelTabStore.getState().openTab(scope, storageFileTab(workspaceId, root, entry), undefined, undefined, { preview: true });
    useUiStateStore.getState().setSidePanelState(scope, "panel");
  };
  const upload = async (batch: StorageUploadBatch, destination = path) => {
    if (!root || !client || !workspaceId || !batch.entries.length) return;
    setUploading(t("files.uploading", { current: 0, total: batch.entries.length }));
    try {
      const failures = await uploadStorageBatch(client, workspaceId, root.id, destination, batch, (current, total) => setUploading(t("files.uploading", { current, total })), () => live.current);
      if (failures.length) toast.error(t("files.upload_failed", { count: failures.length }), { description: failures[0]?.cause instanceof Error ? failures[0].cause.message : undefined });
    } finally {
      setUploading("");
      refresh();
    }
  };
  const move = async (entry: StorageEntry, folder: StorageEntry) => {
    if (!root || !client || !workspaceId || entry.path === folder.path || folder.path.startsWith(`${entry.path}/`)) return;
    try {
      await client.transferStorageEntry(workspaceId, root.id, { path: entry.path, kind: entry.kind, destinationId: root.id, destinationPath: folder.path, mode: "move" });
      toast.success(t("files.moved", { name: folder.name }));
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t("storage.failed"));
    } finally {
      refresh();
    }
  };
  const createFolder = async () => {
    const name = folderName.trim();
    if (!root || !client || !workspaceId) return;
    if (!name || /[/\\\x00-\x1f\x7f]/.test(name) || name === "." || name === "..") { setError(t("storage.invalid_name")); return; }
    setBusy(true); setError("");
    try {
      await client.createStorageFolder(workspaceId, root.id, path ? `${path}/${name}` : name);
      setCreating(false);
      refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("storage.failed"));
    } finally {
      setBusy(false);
    }
  };
  const dropFiles = async (event: DragEvent, destination?: string) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    setDropTarget(null);
    await upload(await readStorageDrop(event.dataTransfer), destination);
  };

  const crumbs: { label: string; onClick: () => void }[] = [{ label: t("files.title"), onClick: () => go(null) }];
  if (root) {
    crumbs.push({ label: driveName(root), onClick: () => go(root) });
    if (trash) crumbs.push({ label: t("files.trash.title"), onClick: () => go(root, "", "trash") });
    else path.split("/").filter(Boolean).forEach((part, index, parts) => {
      const partPath = parts.slice(0, index + 1).join("/");
      crumbs.push({ label: storageDisplayPath(root, part), onClick: () => go(root, partPath) });
    });
  }
  const loading = roots.isPending || (root && (search ? results.isFetching && !results.data : children.isPending));
  const failed = roots.error ?? (search ? results.error : children.error);
  const linkable = (entry: StorageEntry) => Boolean(root && root.writable && (root.kind === "firm" || root.kind === "disk" || root.kind === "drive") && entry.kind === "folder" && !entry.limited && canManage(entry));

  return <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background"><ResizablePanelGroup orientation="horizontal" className="min-h-0 flex-1">
   <ResizablePanel id="files-browser" minSize={mobile ? "0px" : "360px"} className={cn("flex min-h-0 min-w-0 flex-col", mobile && viewing && "hidden")}>
    <header className="flex flex-wrap items-center gap-3 px-8 pb-2 pt-7">
      <div className="mr-auto min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight">{t("files.title")}</h1>
      </div>
      {!root && <Button disabled={checkingStorage} aria-busy={checkingStorage} onClick={() => void addStorage()}>
        {checkingStorage ? <Loader2 className="animate-spin" /> : <Plus />}{t("common.add")}
      </Button>}
      {/* One row: the search gives way when the viewer beside the list makes it narrow. */}
      {root && !trash && <div className="flex min-w-0 flex-1 basis-64 items-center justify-end gap-2">
      <label className="relative flex min-w-0 max-w-72 flex-1 items-center">
        <Search className="pointer-events-none absolute left-3 size-4 text-muted-foreground" />
        <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("files.search")} aria-label={t("files.search")} className="pl-9" />
      </label>
      {root.kind === "firm" && <Button variant="ghost" className="shrink-0" onClick={() => go(root, "", "trash")}><Trash2 />{t("files.trash.title")}</Button>}
      <Tooltip><TooltipTrigger render={<Button variant="outline" size="icon" aria-label={t("files.upload")} disabled={!filesHere || Boolean(uploading)} onClick={() => uploadInput.current?.click()} />}><Upload /></TooltipTrigger><TooltipContent>{t("files.upload")}</TooltipContent></Tooltip>
      <Tooltip><TooltipTrigger render={<Button size="icon" aria-label={t("files.new_folder")} disabled={!filesHere} onClick={() => { setFolderName(""); setError(""); setCreating(true); }} />}><FolderPlus /></TooltipTrigger><TooltipContent>{t("files.new_folder")}</TooltipContent></Tooltip>
      </div>}
      <input ref={uploadInput} type="file" multiple hidden onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ""; void upload(storageUploadFiles(files)); }} />
    </header>
    {/* On the list of locations the path is only "Files", which the heading already says. */}
    {root ? <nav aria-label={t("files.location")} className="flex min-w-0 items-center gap-1 px-8 pb-3 text-sm text-muted-foreground">
      {crumbs.map((crumb, index) => <span key={index} className="flex min-w-0 items-center gap-1">
        {index > 0 && <ChevronRight className="size-3.5 shrink-0" />}
        <button type="button" onClick={crumb.onClick} className={cn("truncate rounded px-1 hover:text-foreground", index === crumbs.length - 1 && "font-medium text-foreground")}>{crumb.label}</button>
      </span>)}
    </nav> : <div className="pb-3" />}
    <div className="mx-8 mb-6 flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/70"
      onDragOver={(event) => { if (filesHere && event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDropTarget(""); } }}
      onDragLeave={(event) => { if (event.currentTarget === event.target) setDropTarget(null); }}
      onDrop={(event) => { if (filesHere) void dropFiles(event); }}>
      {!root ? <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {roots.isPending ? <Loading /> : failed ? <Message>{failed instanceof Error ? failed.message : t("storage.failed")}</Message>
          : locations.length ? locations.map((location) => <button key={location.id} type="button" onClick={() => go(location)}
            className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-muted/50">
            <DriveMark root={location} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{driveName(location)}</span>
              <span className="block truncate text-xs text-muted-foreground">{driveHint(location)}</span>
            </span>
            <ChevronRight className="size-4 text-muted-foreground/60" />
          </button>) : <Message>{t("files.no_locations")}</Message>}
      </div> : trash && client && workspaceId ? <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-1">
        <LegalStorageTrash client={client} workspaceId={workspaceId} onRestored={refresh} />
      </div> : <>
        <div className="border-b border-border/70 px-4 py-2 text-xs font-medium text-muted-foreground">{t("files.column_name")}</div>
        {here?.limited && !search && <p className="flex items-center gap-2 border-b border-border/70 bg-muted/40 px-4 py-2 text-xs text-muted-foreground"><Lock className="size-3.5 shrink-0" />{t("files.limited_here")}</p>}
        <div className={cn("min-h-0 flex-1 overflow-y-auto p-1", dropTarget === "" && "bg-primary/5")}>
          {loading ? <Loading /> : failed ? <Message>{failed instanceof Error ? failed.message : t("storage.failed")}</Message>
            : !entries.length ? <Message>{search ? t("files.no_results", { query: search }) : t(drive && !path ? "files.empty_drive" : "files.empty_folder")}</Message>
              // A folder seen by name only is not this user's to rename, move or delete.
              : entries.map((entry) => <StorageEntryMenu key={entry.path} client={client!} workspaceId={workspaceId!} root={entry.limited ? { ...root, writable: false } : root} file={entry}
                onOpen={() => open(entry)} onDeleted={refresh} actions={[
                  ...(entry.kind === "file" ? [{ label: t("files.open_in_app"), icon: <AppWindow />, onClick: () => void openStorageFileInApp(client!, workspaceId!, root, entry) }] : []),
                  ...(root.kind === "firm" && entry.kind === "file" ? [{ label: t("files.versions.action"), icon: <History />, onClick: () => setVersions({ path: entry.path, name: entry.name, editable: canEdit(entry) }) }] : []),
                  ...(linkable(entry) ? [
                    { label: t("files.link_client_action"), icon: <UserRound />, onClick: () => setLinking({ path: entry.path, name: entry.name, kind: "clients" }) },
                    { label: t("files.link_matter_action"), icon: <Building2 />, onClick: () => setLinking({ path: entry.path, name: entry.name, kind: "matters" }) },
                  ] : []),
                  // Legal storage's folders are shared at the firm.
                  ...(root.kind === "firm" && entry.kind === "folder" && !entry.limited ? [{ label: t("files.share_action"), icon: <Users />, onClick: () => setSharing({ path: entry.path, name: entry.name }) }] : []),
                  // Who did what in it: for the folder's managers.
                  ...(root.kind === "firm" && entry.kind === "folder" && entry.permission === "manager" ? [{ label: t("files.activity.action"), icon: <Activity />, onClick: () => setActivity({ path: entry.path, name: entry.name }) }] : []),
                ]}>
                <div role="button" tabIndex={0} draggable={root.writable && !entry.limited} title={entry.limited ? t("files.limited_hint") : entry.localPath ?? storageDisplayPath(root, entry.path)}
                  onClick={() => open(entry)} onKeyDown={(event) => { if (event.key === "Enter") open(entry); }}
                  onDragStart={(event) => { dragged.current = entry; event.dataTransfer.effectAllowed = "move"; }}
                  onDragEnd={() => { dragged.current = null; setDropTarget(null); }}
                  onDragOver={(event) => { if (entry.kind === "folder" && !entry.limited && (dragged.current || event.dataTransfer.types.includes("Files"))) { event.preventDefault(); event.stopPropagation(); setDropTarget(entry.path); } }}
                  onDrop={(event) => {
                    if (entry.kind !== "folder") return;
                    event.preventDefault(); event.stopPropagation(); setDropTarget(null);
                    if (dragged.current) void move(dragged.current, entry);
                    else void dropFiles(event, entry.path);
                  }}
                  className={cn("flex cursor-default items-center gap-3 rounded-lg px-3 py-2 text-sm", dropTarget === entry.path && "bg-primary/10 ring-1 ring-primary/40")}>
                  <EntryIcon entry={entry} />
                  <span className="min-w-0">
                    <span className="block truncate">{entry.name}</span>
                    {search ? <span className="block truncate text-[11px] text-muted-foreground">{storageDisplayPath(root, entry.path).split("/").slice(0, -1).join(" › ")}</span>
                      : entry.limited && <span className="flex items-center gap-1 truncate text-[11px] text-muted-foreground"><Lock className="size-3 shrink-0" />{t("files.limited")}</span>}
                  </span>
                  {/* Linked to a Back Office client or matter. */}
                  {entry.link && <Badge variant="secondary" className="min-w-0 max-w-56 shrink gap-1 font-normal" title={entry.link.name}>
                    {entry.link.objectId === "matters" ? <Building2 className="size-3 shrink-0" /> : <UserRound className="size-3 shrink-0" />}<span className="truncate">{entry.link.name}</span>
                  </Badge>}
                </div>
              </StorageEntryMenu>)}
          {!search && children.hasNextPage && <div className="p-2 text-center"><Button variant="ghost" size="sm" disabled={children.isFetchingNextPage} onClick={() => void children.fetchNextPage()}>{children.isFetchingNextPage && <Loader2 className="animate-spin" />}{t("files.load_more")}</Button></div>}
        </div>
        {uploading && <p role="status" className="flex items-center gap-2 border-t border-border/70 px-4 py-2 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" />{uploading}</p>}
      </>}
    </div>
    {suggestions.length > 0 && !root && client && workspaceId && <AddStorageDialog client={client} workspaceId={workspaceId} drives={suggestions}
      onClose={() => setSuggestions([])} onContinue={openIntegrations} onConnected={id => setSuggestions(items => items.filter(item => item.id !== id))} />}
    <Dialog open={creating} onOpenChange={(next) => { if (!busy) setCreating(next); }}>
      <DialogContent className="gap-6 rounded-3xl p-7 sm:max-w-lg sm:p-8">
        <DialogHeader>
          <DialogTitle className="text-2xl font-semibold tracking-tight">{t("files.new_folder")}</DialogTitle>
        </DialogHeader>
        <form id="files-new-folder" onSubmit={(event) => { event.preventDefault(); void createFolder(); }}>
          <Input autoFocus value={folderName} maxLength={120} aria-label={t("files.column_name")} disabled={busy} onChange={(event) => setFolderName(event.target.value)} />
          {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
        </form>
        <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
          <Button variant="ghost" disabled={busy} onClick={() => setCreating(false)}>{t("common.cancel")}</Button>
          <Button type="submit" form="files-new-folder" disabled={busy || !folderName.trim()}>{busy && <Loader2 className="animate-spin" />}{t("files.create")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    {linking && root && client && workspaceId && <FolderLinkDialog client={client} workspaceId={workspaceId} root={root} path={linking.path} name={linking.name} kind={linking.kind}
      current={entries.find((entry) => entry.path === linking.path)?.link}
      onClose={() => setLinking(null)} onSaved={() => { setLinking(null); refresh(); }} />}
    {sharing && root && client && workspaceId && <FolderShareDialog client={client} workspaceId={workspaceId} storageId={root.id} path={sharing.path} name={sharing.name} onClose={() => setSharing(null)} />}
    {activity && client && workspaceId && <FolderActivityDialog client={client} workspaceId={workspaceId} path={activity.path} name={activity.name} onClose={() => setActivity(null)} />}
    {versions && client && workspaceId && <FileVersionsDialog client={client} workspaceId={workspaceId} path={versions.path} name={versions.name} editable={versions.editable} onClose={() => setVersions(null)} onRestored={refresh} />}
   </ResizablePanel>
   {viewing && <>
     {!mobile && <ResizableHandle withHandle />}
     <ResizablePanel id="files-viewer" defaultSize={mobile ? "100%" : "50%"} minSize={mobile ? "0px" : "360px"} className="flex min-h-0 flex-col overflow-hidden">
       {mobile && <div className="shrink-0 border-b border-border px-3 py-2"><Button variant="ghost" size="sm" onClick={closeViewer}>{t("files.back_to_files")}</Button></div>}
       <div ref={setPanelHost} className="min-h-0 flex-1" />
     </ResizablePanel>
   </>}
  </ResizablePanelGroup>
  {client && workspaceId && panel.tabs.length > 0 && <DocumentPane destination={viewing ? panelHost : null}>
    <ControlActionScope active={viewing}>
      <SidePanel sessionId={scope} client={client} workspaceId={workspaceId} workspaceRoot={workspaceRoot} controlSessionIds={noControlSessions} visible={viewing} onClose={closeViewer} />
    </ControlActionScope>
  </DocumentPane>}
  </div>;
}

/**
 * A row's icon. Shared with others, a folder has people on its front and a
 * file a small people mark.
 */
function EntryIcon({ entry }: { entry: StorageEntry }) {
  const shared = entry.shared === true;
  const title = shared ? t("files.shared") : undefined;
  if (entry.kind === "folder") return <span className="flex shrink-0" title={title}><FolderIcon className="size-6" shared={shared} /></span>;
  return <span className="relative shrink-0" title={title}>
    <ArtifactIcon type={classifyOpenTarget(entry.name, "file")} className="size-6" />
    {shared && <Users aria-hidden className="absolute -bottom-1 -right-1 size-3.5 rounded-full bg-background p-0.5 text-primary" />}
  </span>;
}

function Loading() {
  return <div className="flex justify-center p-8 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>;
}

function Message({ children }: { children: ReactNode }) {
  return <p className="px-4 py-10 text-center text-sm text-muted-foreground">{children}</p>;
}
