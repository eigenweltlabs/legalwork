import { useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ArrowLeft, Briefcase, Check, ChevronRight, FolderPlus, Loader2 } from "lucide-react";
import type { MattersPlace, StorageRoot } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { t } from "@/i18n";
import { DriveMark, driveHint, driveName, isDrive } from "../files/drive-mark";

/** Where a new project's folder goes: a folder on a drive on this computer, or only on this computer. */
export type DrivePlace = { kind: "drive"; rootId: string; rootName: string; path: string; localPath: string } | { kind: "local" };

export function drivePlaceLabel(place: DrivePlace): string {
  return place.kind === "local" ? t("files.local_projects") : [place.rootName, ...place.path.split("/").filter(Boolean)].join(" › ");
}

const separator = (path: string) => path.includes("\\") ? "\\" : "/";
const isWithin = (root: string, path: string) => path === root || path.startsWith(/[\\/]$/.test(root) ? root : `${root}${separator(root)}`);

/** The folder where the firm's matters live, on one of the drives here; null while the drives are unknown. */
export function drivePlaceOf(place: MattersPlace | null | undefined, roots: StorageRoot[]): DrivePlace | null {
  if (place?.kind === "local") return { kind: "local" };
  const folder = place?.kind === "folder" ? place.path : undefined;
  const root = folder
    ? roots.filter((item) => item.kind === "disk" && item.localPath && isWithin(item.localPath, folder)).sort((a, b) => (b.localPath?.length ?? 0) - (a.localPath?.length ?? 0))[0]
    : roots.find((item) => item.kind === "firm");
  if (!root?.localPath) return null;
  const path = folder ? folder.slice(root.localPath.length).split(/[\\/]+/).filter(Boolean).join("/") : "";
  return { kind: "drive", rootId: root.id, rootName: driveName(root), path, localPath: folder ?? root.localPath };
}

/**
 * Picks the folder a new project goes in, on a drive on this computer, or
 * Only on this computer. A project's own folder holds no further project.
 */
export function DrivePlacePicker(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  value: DrivePlace | null;
  onClose: () => void;
  onChoose: (place: DrivePlace) => void;
}) {
  const { client, workspaceId } = props;
  const roots = useQuery({ queryKey: ["files-roots", client.baseUrl, workspaceId], queryFn: () => client.storageRoots(workspaceId) });
  const drives = (roots.data?.roots ?? []).filter(isDrive);
  const start = props.value?.kind === "drive" ? props.value : null;
  const [rootId, setRootId] = useState<string | null>(start?.rootId ?? null);
  const [path, setPath] = useState(start?.path ?? "");
  const [local, setLocal] = useState(props.value?.kind === "local");
  const [naming, setNaming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const root = drives.find((item) => item.id === rootId);
  const children = useInfiniteQuery({
    queryKey: ["storage-children", workspaceId, root?.id, path],
    queryFn: ({ pageParam }) => client.storageChildren(workspaceId, root!.id, path, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    enabled: Boolean(root),
  });
  const folders = (children.data?.pages ?? []).flatMap((page) => page.entries).filter((entry) => entry.kind === "folder");
  const inProject = Boolean(children.data?.pages[0]?.folder?.inProject);
  // Where the folder open now is on this computer: the new project's folder goes in it.
  const localPath = children.data?.pages[0]?.folder?.localPath ?? "";
  const open = (next: StorageRoot | null, nextPath = "") => {
    setRootId(next?.id ?? null); setPath(nextPath); setNaming(null); setError("");
  };
  const crumbs = root ? [driveName(root), ...path.split("/").filter(Boolean)] : [];
  const current: DrivePlace | null = root ? { kind: "drive", rootId: root.id, rootName: driveName(root), path, localPath } : local ? { kind: "local" } : null;
  const back = () => {
    if (!root || !path) open(null);
    else open(root, path.split("/").slice(0, -1).join("/"));
  };
  const createFolder = async () => {
    const name = naming?.trim() ?? "";
    if (!root || !name || /[/\\\x00-\x1f\x7f]/.test(name) || name === "." || name === "..") { setError(t("storage.invalid_name")); return; }
    setBusy(true); setError("");
    try {
      await client.createStorageFolder(workspaceId, root.id, path ? `${path}/${name}` : name);
      setNaming(null);
      await children.refetch();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("storage.failed"));
    } finally {
      setBusy(false);
    }
  };

  return <Dialog open onOpenChange={(value) => { if (!value) props.onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-3rem)] gap-6 overflow-y-auto rounded-3xl p-7 sm:max-w-xl sm:p-8">
      <DialogHeader>
        <DialogTitle className="text-2xl font-semibold tracking-tight">{t("folders.place_title")}</DialogTitle>
        <DialogDescription>{t("folders.place_hint")}</DialogDescription>
      </DialogHeader>
      <div className="overflow-hidden rounded-xl border border-border">
        <div className="flex h-12 items-center gap-2 border-b border-border px-3 text-sm">
          {root && <Button type="button" variant="ghost" size="icon-sm" aria-label={t("projects.remote.back")} onClick={back}><ArrowLeft /></Button>}
          <span className="min-w-0 truncate px-1" title={crumbs.join(" › ")}>{root ? crumbs.join(" › ") : t("files.title")}</span>
          {root && root.writable && !inProject && naming === null && <Button type="button" variant="ghost" size="sm" className="ml-auto shrink-0 text-muted-foreground" onClick={() => { setNaming(""); setError(""); }}>
            <FolderPlus />{t("files.new_folder")}
          </Button>}
        </div>
        {naming !== null && <form className="flex items-center gap-2 border-b border-border p-2" onSubmit={(event) => { event.preventDefault(); void createFolder(); }}>
          <Input autoFocus value={naming} maxLength={120} aria-label={t("files.new_folder")} placeholder={t("files.new_folder")} disabled={busy} onChange={(event) => setNaming(event.target.value)} />
          <Button type="submit" size="sm" disabled={busy || !naming.trim()}>{busy && <Loader2 className="animate-spin" />}{t("files.create")}</Button>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setNaming(null)}>{t("common.cancel")}</Button>
        </form>}
        <div role="listbox" aria-label={root ? crumbs.join(" › ") : t("files.title")} className="min-h-48 max-h-72 overflow-y-auto p-2">
          {!root ? roots.isPending ? <Loading /> : drives.map((drive) => drive.kind === "projects"
            ? <PlaceRow key={drive.id} mark={<DriveMark root={drive} />} name={driveName(drive)} detail={t("folders.place_local_hint")} selected={local}
              onSelect={() => setLocal(true)} onChoose={() => props.onChoose({ kind: "local" })} />
            : <PlaceRow key={drive.id} mark={<DriveMark root={drive} />} name={driveName(drive)} detail={driveHint(drive)} onOpen={() => { setLocal(false); open(drive); }} />)
            : children.isPending ? <Loading /> : <>
              {inProject && <p className="p-3 text-sm text-muted-foreground">{t("folders.place_in_project")}</p>}
              {!inProject && folders.map((entry) => entry.projectId
                ? <PlaceRow key={entry.path} mark={<ProjectFolderMark />} name={entry.name} detail={t("folders.place_project_folder")} disabled />
                : <PlaceRow key={entry.path} mark={<FolderIcon className="size-5 shrink-0" />} name={entry.name} detail={entry.details?.matter ?? entry.details?.client}
                  onOpen={() => open(root, entry.path)} />)}
              {!inProject && !folders.length && <p className="p-3 text-sm text-muted-foreground">{t("folders.place_empty")}</p>}
              {children.hasNextPage && <div className="p-2 text-center"><Button type="button" variant="ghost" size="sm" disabled={children.isFetchingNextPage} onClick={() => void children.fetchNextPage()}>{t("files.load_more")}</Button></div>}
            </>}
        </div>
      </div>
      {error && <p role="alert" className="-mt-2 text-sm text-destructive">{error}</p>}
      {current && <p className="-mt-2 truncate text-xs text-muted-foreground" title={drivePlaceLabel(current)}>{t("folders.place_new_folder_in", { place: drivePlaceLabel(current) })}</p>}
      <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
        <Button type="button" variant="ghost" onClick={props.onClose}>{t("projects.cancel")}</Button>
        <Button type="button" disabled={!current || inProject || (root ? !localPath : false)} onClick={() => current && props.onChoose(current)}>{t("folders.place_choose")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

export function ProjectFolderMark() {
  return <span className="relative shrink-0">
    <FolderIcon className="size-5" />
    <Briefcase aria-hidden className="absolute -bottom-0.5 -right-1 size-3 rounded-sm bg-background text-primary" />
  </span>;
}

function Loading() {
  return <div className="flex justify-center p-6 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>;
}

/** A drive or folder to open, or a place to pick (Only on this computer). */
function PlaceRow(props: { mark: ReactNode; name: string; detail?: string; disabled?: boolean; selected?: boolean; onOpen?: () => void; onSelect?: () => void; onChoose?: () => void }) {
  return <button type="button" role={props.onSelect ? "option" : undefined} aria-selected={props.onSelect ? Boolean(props.selected) : undefined} disabled={props.disabled}
    className={cn("flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-1.5 text-left text-sm hover:bg-muted/60 disabled:pointer-events-none disabled:opacity-50", props.selected && "bg-muted")}
    onClick={props.onOpen ?? props.onSelect} onDoubleClick={props.onChoose}>
    {props.mark}
    <span className="min-w-0 flex-1">
      <span className="block truncate">{props.name}</span>
      {props.detail && <span className="block truncate text-xs text-muted-foreground">{props.detail}</span>}
    </span>
    {props.onOpen ? <ChevronRight className="size-4 shrink-0 text-muted-foreground" /> : props.selected ? <Check className="size-4 shrink-0" /> : null}
  </button>;
}
