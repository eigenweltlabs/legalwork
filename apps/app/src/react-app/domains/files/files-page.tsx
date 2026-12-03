import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { Briefcase, Building2, ChevronRight, FolderPlus, Link2, Loader2, Search, Upload, UserRound } from "lucide-react";
import type { MattersPlace, StorageEntry, StorageRoot } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { openDesktopPath, openDesktopUrl } from "@/app/lib/desktop";
import { readStorageDrop, storageUploadFiles, uploadStorageBatch, type StorageUploadBatch } from "@/app/lib/storage-upload";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { cn, formatFileSize } from "@/lib/utils";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { ArtifactIcon } from "../session/artifacts/artifact-icon";
import { classifyOpenTarget } from "../session/artifacts/open-target";
import { StorageEntryMenu } from "../session/panel/storage-entry-menu";
import { drivePlaceLabel, drivePlaceOf, ProjectFolderMark, type ProjectFolderStart } from "../workspace/project-folder-browser";
import { DriveMark, driveHint, driveName, isDrive } from "./drive-mark";
import { FolderLinkDialog } from "./folder-link-dialog";
import { MattersPlaceDialog } from "./matters-place-dialog";

function modifiedLabel(value: string | null): string {
  if (!value) return "";
  const date = new Date(value), today = new Date();
  const days = Math.round((new Date(today.toDateString()).getTime() - new Date(date.toDateString()).getTime()) / 86_400_000);
  if (days === 0) return t("files.today");
  if (days === 1) return t("files.yesterday");
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
}

/** A practice area keeps its colour wherever it shows. */
const AREA_TONES = ["bg-orange-3 text-orange-11", "bg-blue-3 text-blue-11", "bg-purple-3 text-purple-11", "bg-pink-3 text-pink-11", "bg-green-3 text-green-11", "bg-amber-3 text-amber-11"];
const areaTone = (area: string) => AREA_TONES[[...area].reduce((sum, char) => sum + char.charCodeAt(0), 0) % AREA_TONES.length];

/**
 * The firm's documents like a DMS: LegalWork storage, the network drives and
 * sync folders on this computer, the projects only on this computer, and
 * every connected storage, browsed, searched and arranged in one table.
 * Folders and files go anywhere; New project makes a project in any folder.
 */
export function FilesPage({ client, workspaceId, onCreateProject, onOpenProject }: {
  client: LegalworkServerClient | null; workspaceId: string | null;
  onCreateProject: (start: ProjectFolderStart) => void; onOpenProject: (projectId: string) => void;
}) {
  const queries = useQueryClient();
  const [params, setParams] = useSearchParams();
  const rootId = params.get("root");
  const path = params.get("path") ?? "";
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState("");
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);
  const [linking, setLinking] = useState<{ path: string; name: string } | null>(null);
  const dragged = useRef<StorageEntry | null>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);
  useEffect(() => { setQuery(""); setSearch(""); }, [rootId, path]);

  const roots = useQuery({
    queryKey: ["files-roots", client?.baseUrl, workspaceId],
    queryFn: () => client!.storageRoots(workspaceId!),
    enabled: Boolean(client && workspaceId),
  });
  const mattersPlace = useQuery({ queryKey: ["matters-place", client?.baseUrl], queryFn: () => client!.mattersPlace(), enabled: Boolean(client) });
  // Linked project folders belong to their project; their connection shows them here already.
  const locations = useMemo(() => (roots.data?.roots ?? []).filter((root) => root.kind !== "linked"), [roots.data]);
  const root = locations.find((item) => item.id === rootId);
  const children = useInfiniteQuery({
    queryKey: ["storage-children", workspaceId, root?.id, path],
    queryFn: ({ pageParam }) => client!.storageChildren(workspaceId!, root!.id, path, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    enabled: Boolean(client && workspaceId && root),
  });
  const results = useQuery({
    queryKey: ["storage-filename-search", workspaceId, root?.id, path, search],
    queryFn: ({ signal }) => client!.storageFilenameSearch(workspaceId!, root!.id, { query: search, path }, signal),
    enabled: Boolean(client && workspaceId && root && search),
  });
  const entries = search ? results.data?.entries ?? [] : (children.data?.pages ?? []).flatMap((page) => page.entries);
  const here = children.data?.pages[0]?.folder;
  const drive = Boolean(root && isDrive(root));
  // The list of projects only on this computer holds projects only; files go into one.
  const filesHere = Boolean(root?.writable && (root.kind !== "projects" || path));
  const projectsHere = Boolean(drive && root?.writable && children.data && !here?.inProject);
  const place = mattersPlace.data ? drivePlaceOf(mattersPlace.data.place, locations) : null;

  const go = (next: StorageRoot | null, nextPath = "") => {
    const search = new URLSearchParams();
    if (next) search.set("root", next.id);
    if (nextPath) search.set("path", nextPath);
    setParams(search);
  };
  const refresh = () => {
    void queries.invalidateQueries({ queryKey: ["storage-children", workspaceId, root?.id] });
    void queries.invalidateQueries({ queryKey: ["storage-filename-search", workspaceId, root?.id] });
  };
  const open = async (entry: StorageEntry) => {
    if (!root || !client || !workspaceId) return;
    if (entry.kind === "folder") { go(root, entry.path); return; }
    try {
      // Files on this computer open where they are, so changes save in place.
      if (entry.localPath) await openDesktopPath(entry.localPath);
      else if (entry.webUrl) await openDesktopUrl(entry.webUrl);
      else {
        const copy = await client.checkoutStorageFile(workspaceId, root.id, entry.path);
        await openDesktopPath(copy.localPath);
        toast.info(t("files.opened_copy"));
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t("storage.failed"));
    }
  };
  // New project names a new folder where you are; Make this a project uses a folder as it is.
  const currentPlace = () => root?.kind === "projects" ? { kind: "local" as const } : root ? { kind: "drive" as const, rootId: root.id, rootName: driveName(root), path, localPath: here?.localPath ?? "" } : null;
  const newProject = () => {
    const place = currentPlace();
    if (place && here) onCreateProject({ place, naming: true });
  };
  const makeProject = (entry: StorageEntry) => {
    const place = currentPlace();
    if (!root || !place || !entry.localPath) return;
    onCreateProject({ place, choice: { kind: "existing", folder: { kind: "drive", rootId: root.id, rootName: driveName(root), path: entry.path, localPath: entry.localPath }, name: entry.name } });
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
  const savedPlace = (next: MattersPlace) => {
    queries.setQueryData(["matters-place", client?.baseUrl], { place: next });
    void queries.invalidateQueries({ queryKey: ["files-roots", client?.baseUrl] });
    setPlacing(false);
  };

  const crumbs: { label: string; onClick: () => void }[] = [{ label: t("files.title"), onClick: () => go(null) }];
  if (root) {
    crumbs.push({ label: driveName(root), onClick: () => go(root) });
    path.split("/").filter(Boolean).forEach((part, index, parts) => {
      const partPath = parts.slice(0, index + 1).join("/");
      crumbs.push({ label: part, onClick: () => go(root, partPath) });
    });
  }
  const columns = drive ? "grid-cols-[minmax(11rem,2.4fr)_minmax(5rem,0.9fr)_minmax(6rem,1fr)_minmax(5.5rem,0.9fr)_5.5rem_4.5rem]" : "grid-cols-[minmax(11rem,3fr)_6rem_5rem]";
  const loading = roots.isPending || (root && (search ? results.isFetching && !results.data : children.isPending));
  const failed = roots.error ?? (search ? results.error : children.error);
  const linkable = (entry: StorageEntry) => Boolean(root && root.writable && (root.kind === "firm" || root.kind === "disk") && entry.kind === "folder" && !entry.projectId && !here?.inProject);

  return <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
    <header className="flex flex-wrap items-center gap-3 px-8 pb-2 pt-7">
      <div className="mr-auto min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight">{t("files.title")}</h1>
      </div>
      {root && <label className="relative flex w-72 items-center">
        <Search className="pointer-events-none absolute left-3 size-4 text-muted-foreground" />
        <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("files.search")} aria-label={t("files.search")} className="pl-9" />
      </label>}
      {here?.projectId && <Button variant="outline" onClick={() => onOpenProject(here.projectId!)}><Briefcase />{t("files.open_project")}</Button>}
      {root && <Button variant="outline" disabled={!filesHere || Boolean(uploading)} onClick={() => uploadInput.current?.click()}><Upload />{t("files.upload")}</Button>}
      {root && <Button variant={drive ? "outline" : "default"} disabled={!filesHere} onClick={() => { setFolderName(""); setError(""); setCreating(true); }}><FolderPlus />{t("files.new_folder")}</Button>}
      {drive && <Button disabled={!projectsHere} title={here?.inProject ? t("files.no_project_in_project") : undefined} onClick={newProject}><Briefcase />{t("files.new_project")}</Button>}
      <input ref={uploadInput} type="file" multiple hidden onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ""; void upload(storageUploadFiles(files)); }} />
    </header>
    {/* On the list of locations the path is only "Files", which the heading already says. */}
    {root ? <nav aria-label={t("files.location")} className="flex min-w-0 items-center gap-1 px-8 pb-3 text-sm text-muted-foreground">
      {crumbs.map((crumb, index) => <span key={index} className="flex min-w-0 items-center gap-1">
        {index > 0 && <ChevronRight className="size-3.5 shrink-0" />}
        <button type="button" onClick={crumb.onClick} className={cn("truncate rounded px-1 hover:text-foreground", index === crumbs.length - 1 && "font-medium text-foreground")}>{crumb.label}</button>
      </span>)}
      {here?.link && <Badge variant="secondary" className="ml-2 shrink-0 cursor-pointer gap-1 font-normal" onClick={() => setLinking({ path, name: path.split("/").at(-1) ?? "" })}>
        {here.link.objectId === "matters" ? <Building2 className="size-3" /> : <UserRound className="size-3" />}{here.link.name || t("projects.reference.unavailable")}
      </Badge>}
    </nav> : <div className="pb-3" />}
    <div className="mx-8 mb-6 flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/70"
      onDragOver={(event) => { if (filesHere && event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDropTarget(""); } }}
      onDragLeave={(event) => { if (event.currentTarget === event.target) setDropTarget(null); }}
      onDrop={(event) => { if (filesHere) void dropFiles(event); }}>
      {!root ? <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {mattersPlace.data && client && <div className="mb-2 flex items-center gap-3 rounded-lg bg-muted/50 px-3 py-2.5 text-sm">
          <span className="min-w-0 flex-1">
            <span className="block font-medium">{mattersPlace.data.place ? t("files.place_current", { place: place ? drivePlaceLabel(place) : t("files.place_unavailable") }) : t("files.place_title")}</span>
            <span className="block text-xs text-muted-foreground">{t("files.place_current_hint")}</span>
          </span>
          <Button size="sm" variant={mattersPlace.data.place ? "ghost" : "default"} onClick={() => setPlacing(true)}>{t(mattersPlace.data.place ? "folders.place_change" : "files.place_answer")}</Button>
        </div>}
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
      </div> : <>
        <div className={cn("grid items-center gap-3 border-b border-border/70 px-4 py-2 pr-12 text-xs font-medium text-muted-foreground", columns)}>
          <span>{t("files.column_name")}</span>
          {drive && <><span>{t("files.column_matter")}</span><span>{t("files.column_client")}</span><span>{t("files.column_practice_area")}</span></>}
          <span>{t("files.column_modified")}</span>
          <span className="text-right">{t("files.column_size")}</span>
        </div>
        <div className={cn("min-h-0 flex-1 overflow-y-auto p-1", dropTarget === "" && "bg-primary/5")}>
          {loading ? <Loading /> : failed ? <Message>{failed instanceof Error ? failed.message : t("storage.failed")}</Message>
            : !entries.length ? <Message>{search ? t("files.no_results", { query: search }) : root.kind === "projects" && !path ? t("files.no_local_projects") : t(drive && !path ? "files.empty_drive" : "files.empty_folder")}</Message>
              : entries.map((entry) => <StorageEntryMenu key={entry.path} client={client!} workspaceId={workspaceId!} root={root} file={entry}
                onOpen={() => void open(entry)} onDeleted={refresh} actions={[
                  ...(entry.projectId ? [{ label: t("files.open_project"), icon: <Briefcase />, onClick: () => onOpenProject(entry.projectId!) }] : []),
                  ...(linkable(entry) ? [
                    { label: t("files.make_project"), icon: <Briefcase />, onClick: () => makeProject(entry) },
                    { label: t("files.link_action"), icon: <Link2 />, onClick: () => setLinking({ path: entry.path, name: entry.name }) },
                  ] : []),
                ]}>
                <div role="button" tabIndex={0} draggable={root.writable} title={entry.localPath ?? entry.path}
                  onClick={() => void open(entry)} onKeyDown={(event) => { if (event.key === "Enter") void open(entry); }}
                  onDragStart={(event) => { dragged.current = entry; event.dataTransfer.effectAllowed = "move"; }}
                  onDragEnd={() => { dragged.current = null; setDropTarget(null); }}
                  onDragOver={(event) => { if (entry.kind === "folder" && (dragged.current || event.dataTransfer.types.includes("Files"))) { event.preventDefault(); event.stopPropagation(); setDropTarget(entry.path); } }}
                  onDrop={(event) => {
                    if (entry.kind !== "folder") return;
                    event.preventDefault(); event.stopPropagation(); setDropTarget(null);
                    if (dragged.current) void move(dragged.current, entry);
                    else void dropFiles(event, entry.path);
                  }}
                  className={cn("grid cursor-default items-center gap-3 rounded-lg px-3 py-2 text-sm", columns, dropTarget === entry.path && "bg-primary/10 ring-1 ring-primary/40")}>
                  <span className="flex min-w-0 items-center gap-3">
                    {entry.projectId ? <ProjectFolderMark /> : entry.kind === "folder" ? <FolderIcon className="size-6 shrink-0" /> : <ArtifactIcon type={classifyOpenTarget(entry.name, "file")} className="size-6 shrink-0" />}
                    <span className="min-w-0">
                      <span className="block truncate">{entry.name}</span>
                      {search ? <span className="block truncate text-[11px] text-muted-foreground">{entry.path.split("/").slice(0, -1).join(" › ")}</span>
                        : entry.projectId && <span className="block truncate text-[11px] text-muted-foreground">{t("files.project")}</span>}
                    </span>
                  </span>
                  {drive && <>
                    <span className="min-w-0">{entry.details?.matter && <Badge variant="secondary" className="max-w-full gap-1 font-normal"><Building2 className="size-3" /><span className="truncate">{entry.details.matter}</span></Badge>}</span>
                    <span className="min-w-0">{entry.details?.client && <Badge variant="secondary" className="max-w-full gap-1 font-normal"><UserRound className="size-3" /><span className="truncate">{entry.details.client}</span></Badge>}</span>
                    <span className="min-w-0">{entry.details?.practiceArea && <span className={cn("inline-block max-w-full truncate rounded-md px-1.5 py-0.5 text-xs", areaTone(entry.details.practiceArea))}>{entry.details.practiceArea}</span>}</span>
                  </>}
                  <span className="truncate text-muted-foreground">{modifiedLabel(entry.modifiedAt)}</span>
                  <span className="truncate text-right text-muted-foreground">{entry.size === null ? "" : formatFileSize(entry.size)}</span>
                </div>
              </StorageEntryMenu>)}
          {!search && children.hasNextPage && <div className="p-2 text-center"><Button variant="ghost" size="sm" disabled={children.isFetchingNextPage} onClick={() => void children.fetchNextPage()}>{children.isFetchingNextPage && <Loader2 className="animate-spin" />}{t("files.load_more")}</Button></div>}
        </div>
        {uploading && <p role="status" className="flex items-center gap-2 border-t border-border/70 px-4 py-2 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" />{uploading}</p>}
      </>}
    </div>
    <Dialog open={creating} onOpenChange={(next) => { if (!busy) setCreating(next); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("files.new_folder")}</DialogTitle>
        </DialogHeader>
        <form id="files-new-folder" onSubmit={(event) => { event.preventDefault(); void createFolder(); }}>
          <Input autoFocus value={folderName} maxLength={120} aria-label={t("files.column_name")} disabled={busy} onChange={(event) => setFolderName(event.target.value)} />
          {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
        </form>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => setCreating(false)}>{t("common.cancel")}</Button>
          <Button type="submit" form="files-new-folder" disabled={busy || !folderName.trim()}>{busy && <Loader2 className="animate-spin" />}{t("files.create")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    {placing && client && <MattersPlaceDialog client={client} roots={locations} value={mattersPlace.data?.place ?? null} onClose={() => setPlacing(false)} onSaved={savedPlace} />}
    {linking && root && client && workspaceId && <FolderLinkDialog client={client} workspaceId={workspaceId} root={root} path={linking.path} name={linking.name}
      current={linking.path === path ? here?.link : entries.find((entry) => entry.path === linking.path)?.link}
      onClose={() => setLinking(null)} onSaved={() => { setLinking(null); refresh(); }} />}
  </div>;
}

function Loading() {
  return <div className="flex justify-center p-8 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>;
}

function Message({ children }: { children: ReactNode }) {
  return <p className="px-4 py-10 text-center text-sm text-muted-foreground">{children}</p>;
}
