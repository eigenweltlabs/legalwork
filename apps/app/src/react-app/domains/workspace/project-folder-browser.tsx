import { useEffect, useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ArrowLeft, Briefcase, Check, ChevronRight, FolderPlus, Loader2, Lock } from "lucide-react";
import type { StorageEntry, StorageFolder, StorageRoot } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { t } from "@/i18n";
import { DriveMark, driveHint, driveName, isDrive } from "../files/drive-mark";

/** A folder on a drive on this computer, or Local projects. */
export type DrivePlace = { kind: "drive"; rootId: string; rootName: string; path: string; localPath: string } | { kind: "local" };
type DriveFolder = Extract<DrivePlace, { kind: "drive" }>;
/**
 * A project's folder, which names the project: a folder on a drive as it is
 * (`existing`), a new folder in a place (`new`), or any folder on this
 * computer chosen in its own window (`computer`).
 */
export type ProjectFolderChoice = ({ kind: "existing"; folder: DriveFolder; name: string } | { kind: "new"; place: DrivePlace; name: string } | { kind: "computer"; localPath: string; name: string }) & {
  /** The matter and client the folder, or the folders above it, name: what the project gets. */
  records?: FolderRecords;
};
export type FolderRecords = NonNullable<StorageFolder["records"]>;

/** A folder's own link before what it takes from the folders above it. */
function withOwnLink(records: FolderRecords | undefined, link: StorageEntry["link"]): FolderRecords {
  if (!link) return records ?? {};
  return { ...records, ...(link.objectId === "matters" ? { matter: link } : { client: link }) };
}
/** Where choosing starts: a folder, with a folder already chosen, or with a new folder being named. */
export type ProjectFolderStart = { place: DrivePlace; choice?: ProjectFolderChoice; naming?: boolean };

export function drivePlaceLabel(place: DrivePlace): string {
  return place.kind === "local" ? t("files.local_projects") : [place.rootName, ...place.path.split("/").filter(Boolean)].join(" › ");
}

export function projectFolderLabel(choice: ProjectFolderChoice): string {
  return choice.kind === "existing" ? drivePlaceLabel(choice.folder) : choice.kind === "computer" ? choice.localPath : `${drivePlaceLabel(choice.place)} › ${choice.name}`;
}

/** A folder name every file system takes. */
export const validFolderName = (name: string) => Boolean(name.trim()) && !/[/\\:*?"<>|\x00-\x1f\x7f]/.test(name) && !/^\.+$/.test(name.trim()) && !/[. ]$/.test(name);

/** The top of Legal storage, or Local projects without it. */
export function legalworkStorageTop(roots: StorageRoot[]): DrivePlace {
  const root = roots.find((item) => item.kind === "firm");
  return root?.localPath ? { kind: "drive", rootId: root.id, rootName: driveName(root), path: "", localPath: root.localPath } : { kind: "local" };
}

/**
 * Chooses a new project's folder among the drives on this computer: select
 * a folder to make it the project, or make a new folder for it. A project's
 * folder holds no further project; Local projects takes new folders only.
 */
export function ProjectFolderBrowser(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  start: ProjectFolderStart;
  value: ProjectFolderChoice | null;
  disabled?: boolean;
  onChange: (choice: ProjectFolderChoice | null) => void;
  /** The matter and client a project gets here: the chosen folder's, or the open folder's while none is chosen. */
  onRecords?: (records: FolderRecords) => void;
}) {
  const { client, workspaceId, value } = props;
  const roots = useQuery({ queryKey: ["files-roots", client.baseUrl, workspaceId], queryFn: () => client.storageRoots(workspaceId) });
  const drives = (roots.data?.roots ?? []).filter(isDrive);
  const [rootId, setRootId] = useState<string | null>(props.start.place.kind === "drive" ? props.start.place.rootId : "projects");
  const [path, setPath] = useState(props.start.place.kind === "drive" ? props.start.place.path : "");
  const [naming, setNaming] = useState<string | null>(props.start.naming ? props.start.choice?.kind === "new" ? props.start.choice.name : "" : null);
  const root = drives.find((item) => item.id === rootId);
  const children = useInfiniteQuery({
    queryKey: ["storage-children", workspaceId, root?.id, path],
    queryFn: ({ pageParam }) => client.storageChildren(workspaceId, root!.id, path, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    enabled: Boolean(root),
  });
  const folders = (children.data?.pages ?? []).flatMap((page) => page.entries).filter((entry) => entry.kind === "folder");
  const here = children.data?.pages[0]?.folder;
  // An older server names only the open folder's own link.
  const hereRecords = here?.records ?? withOwnLink(undefined, here?.link);
  const place: DrivePlace | null = !root ? null : root.kind === "projects" ? { kind: "local" } : { kind: "drive", rootId: root.id, rootName: driveName(root), path, localPath: here?.localPath ?? "" };
  const open = (next: StorageRoot | null, nextPath = "") => {
    setRootId(next?.id ?? null); setPath(nextPath); setNaming(null);
    // A new folder belongs where it was named; a folder chosen stays chosen.
    if (value?.kind === "new") props.onChange(null);
  };
  const back = () => root && path ? open(root, path.split("/").slice(0, -1).join("/")) : open(null);
  const crumbs = root ? [driveName(root), ...path.split("/").filter(Boolean)] : [t("files.title")];
  const name = (next: string) => {
    setNaming(next);
    props.onChange(place && (place.kind === "local" || place.localPath) && next.trim() ? { kind: "new", place, name: next.trim(), records: hereRecords } : null);
  };
  const choose = (entry: StorageEntry) => {
    if (!root || root.kind === "projects" || !entry.localPath) return;
    setNaming(null);
    props.onChange({ kind: "existing", folder: { kind: "drive", rootId: root.id, rootName: driveName(root), path: entry.path, localPath: entry.localPath }, name: entry.name, records: withOwnLink(hereRecords, entry.link) });
  };
  // A folder chosen before its folder was listed (Make this a project) learns its matter and client once it is.
  useEffect(() => {
    if (!value || value.records || !children.data) return;
    if (value.kind === "new") { props.onChange({ ...value, records: hereRecords }); return; }
    if (value.kind !== "existing") return;
    const entry = folders.find((item) => value.folder.rootId === root?.id && item.path === value.folder.path);
    if (entry) props.onChange({ ...value, records: withOwnLink(hereRecords, entry.link) });
  }, [value, children.data]);
  // While browsing, the folder open now already decides; Local projects and the list of drives name none.
  const records = value?.records ?? (root && root.kind !== "projects" && children.data ? hereRecords : {});
  const recordsKey = JSON.stringify(records);
  useEffect(() => { props.onRecords?.(records); }, [recordsKey]);
  const chosen = (entry: StorageEntry) => value?.kind === "existing" && value.folder.rootId === root?.id && value.folder.path === entry.path;
  // A name-only folder (above what is shared with you) takes nothing: it only leads further in.
  const canName = Boolean(root?.writable && !here?.inProject && !here?.limited && children.data && !props.disabled);

  return <div className="overflow-hidden rounded-xl border border-border">
    <div className="flex h-11 items-center gap-2 border-b border-border px-2 text-sm">
      {root && <Button type="button" variant="ghost" size="icon-sm" aria-label={t("projects.remote.back")} disabled={props.disabled} onClick={back}><ArrowLeft /></Button>}
      <span className="min-w-0 truncate px-1 text-muted-foreground" title={crumbs.join(" › ")}>{crumbs.join(" › ")}</span>
      {canName && naming === null && <Button type="button" variant="ghost" size="sm" className="ml-auto shrink-0 text-muted-foreground" onClick={() => name("")}>
        <FolderPlus />{t("files.new_folder")}
      </Button>}
    </div>
    <div role="listbox" aria-label={crumbs.join(" › ")} className="h-60 overflow-y-auto p-1.5">
      {naming !== null && <div className="mb-1 flex items-center gap-3 rounded-lg bg-muted px-3 py-1.5">
        <FolderPlus className="size-5 shrink-0 text-muted-foreground" />
        <Input autoFocus value={naming} maxLength={120} disabled={props.disabled} aria-label={t("folders.new_folder_name")} placeholder={t("folders.new_folder_name")}
          aria-invalid={Boolean(naming) && !validFolderName(naming)} className="h-8 bg-background" onChange={(event) => name(event.target.value)} />
      </div>}
      {!root ? roots.isPending ? <Loading /> : drives.map((drive) => <Row key={drive.id} mark={<DriveMark root={drive} />} name={driveName(drive)} detail={driveHint(drive)} disabled={props.disabled} onOpen={() => open(drive)} />)
        : children.isPending ? <Loading /> : <>
          {here?.inProject && <p className="p-3 text-sm text-muted-foreground">{t("folders.place_in_project")}</p>}
          {here?.limited && !here.inProject && <p className="px-3 pb-1 pt-2 text-xs text-muted-foreground">{t("files.limited_here")}</p>}
          {!here?.inProject && folders.map((entry) => entry.projectId || root.kind === "projects"
            ? <Row key={entry.path} mark={<ProjectFolderMark />} name={entry.name} detail={t("folders.place_project_folder")} disabled />
            : entry.limited ? <Row key={entry.path} mark={<LimitedFolderMark />} name={entry.name} detail={t("files.limited")} disabled={props.disabled} onOpen={() => open(root, entry.path)} />
            : <Row key={entry.path} mark={<FolderIcon className="size-5 shrink-0" />} name={entry.name} detail={entry.details?.matter ?? entry.details?.client} disabled={props.disabled}
              selected={chosen(entry)} onSelect={() => choose(entry)} onOpen={() => open(root, entry.path)} />)}
          {!here?.inProject && !folders.length && naming === null && <p className="p-3 text-sm text-muted-foreground">{t("folders.place_empty")}</p>}
          {children.hasNextPage && <div className="p-2 text-center"><Button type="button" variant="ghost" size="sm" disabled={children.isFetchingNextPage} onClick={() => void children.fetchNextPage()}>{t("files.load_more")}</Button></div>}
        </>}
    </div>
  </div>;
}

/** A folder seen by name only: it leads to what is shared inside it. */
function LimitedFolderMark() {
  return <span className="relative shrink-0" title={t("files.limited_hint")}>
    <FolderIcon className="size-5 opacity-60" />
    <Lock aria-hidden className="absolute -bottom-0.5 -right-1 size-3 rounded-sm bg-background text-muted-foreground" />
  </span>;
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

/** A drive or folder: select a folder to make it the project, open it to look inside. */
function Row(props: { mark: ReactNode; name: string; detail?: string; disabled?: boolean; selected?: boolean; onSelect?: () => void; onOpen?: () => void }) {
  return <div role="option" aria-selected={Boolean(props.selected)} aria-disabled={props.disabled}
    className={cn("flex min-h-11 items-center gap-1 rounded-lg pl-3 text-sm", props.selected ? "bg-primary/10 ring-1 ring-primary/40" : "hover:bg-muted/60", props.disabled && "pointer-events-none opacity-50")}>
    <button type="button" disabled={props.disabled} className="flex min-w-0 flex-1 items-center gap-3 py-1.5 text-left"
      onClick={props.onSelect ?? props.onOpen} onDoubleClick={props.onSelect ? props.onOpen : undefined}>
      {props.mark}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{props.name}</span>
        {props.detail && <span className="block truncate text-xs text-muted-foreground">{props.detail}</span>}
      </span>
      {props.selected && <Check className="size-4 shrink-0 text-primary" />}
    </button>
    {props.onOpen && <Button type="button" variant="ghost" size="icon-sm" className="mr-1 shrink-0 text-muted-foreground" disabled={props.disabled}
      aria-label={t("folders.open", { name: props.name })} onClick={props.onOpen}><ChevronRight /></Button>}
  </div>;
}
