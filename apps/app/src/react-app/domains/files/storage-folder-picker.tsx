import { useEffect, useRef, type ReactNode } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, ChevronRight, Loader2, Lock } from "lucide-react";
import type { StorageRoot } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { classifyOpenTarget } from "../session/artifacts/open-target";
import { ArtifactIcon } from "../session/artifacts/artifact-icon";
import { STORAGE_CHANGED_EVENT } from "../settings/pages/storage-providers";

export function PlaceRow(props: { icon: ReactNode; name: string; detail: string; onClick: () => void; disabled?: boolean; label?: string; action?: ReactNode }) {
  return <button type="button" aria-label={props.label} disabled={props.disabled} onClick={props.onClick}
    className="flex min-h-14 w-full items-center gap-3 px-4 py-2 text-left enabled:hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none disabled:opacity-60">
    <span className="flex size-6 shrink-0 items-center justify-center">{props.icon}</span>
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium">{props.name}</span>
      <span className="block truncate text-xs text-muted-foreground">{props.detail}</span>
    </span>
    {props.action ?? <ChevronRight className="size-4 shrink-0 text-muted-foreground/60" />}
  </button>;
}

export function useStorageChanged() {
  const queries = useQueryClient();
  return async () => {
    await Promise.all(["files-roots", "storage-roots", "storage-connections", "storage-children"].map(key => queries.invalidateQueries({ queryKey: [key] })));
    window.dispatchEvent(new Event(STORAGE_CHANGED_EVENT));
  };
}

/** Add a detected drive for all projects, whether chosen in Files or while picking a project folder. */
export function useAddDrive(client: LegalworkServerClient, workspaceId: string) {
  const refresh = useStorageChanged();
  return useMutation({
    gcTime: 0,
    networkMode: "always",
    mutationFn: (root: StorageRoot) => {
      if (root.kind !== "disk" || !root.localPath) throw new Error(t("storage.drive_required"));
      return client.saveStorageConnection(workspaceId, {
        name: root.name, config: { kind: "drive", place: { kind: "local", path: root.localPath } },
        readOnly: false, enabled: true, secrets: {},
      });
    },
    onSuccess: refresh,
  });
}

/** A folder opened on the way down: its path in the storage, its name, and its id (Legal storage: the folder's id at the firm). */
export type FolderCrumb = { path: string; name: string; id?: string };

/** One page after another of a storage folder's listing; the browser and whoever reads the open folder share it. */
export function useStorageFolder(client: LegalworkServerClient, workspaceId: string, storageId: string, path: string, enabled = true) {
  return useInfiniteQuery({
    enabled,
    queryKey: ["storage-children", workspaceId, storageId, path],
    queryFn: ({ pageParam }) => client.storageChildren(workspaceId, storageId, path, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
  });
}

/**
 * Browses the folders of a storage, Legal storage or a connected cloud
 * storage: the folder open in it is the one chosen. With `onSelect`, a
 * click selects a folder instead and a double click or its arrow opens it. A
 * folder seen by name only opens, to reach what is shared inside, but takes
 * nothing.
 */
export function StorageFolderPicker(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  storageId: string;
  /** The storage's name, the first part of the path shown. */
  name: string;
  /** The folders opened, from the top. */
  trail: FolderCrumb[];
  onChange: (trail: FolderCrumb[]) => void;
  /** Back from the storage's top, when there is somewhere to go back to. */
  onLeave?: () => void;
  /** Beside the path, such as New folder. */
  action?: ReactNode;
  /** Above the folders, such as the new folder's name. */
  children?: ReactNode;
  /** A suggested parent folder that will be created on confirmation. */
  pendingParent?: boolean;
  /** The path of the folder selected in the one open. */
  selected?: string;
  onSelect?: (folder: FolderCrumb) => void;
}) {
  const { trail } = props;
  const children = useStorageFolder(props.client, props.workspaceId, props.storageId, trail.at(-1)?.path ?? "", !props.pendingParent);
  const here = children.data?.pages[0]?.folder;
  const entries = (children.data?.pages ?? []).flatMap((page) => page.entries);
  const folders = entries.filter((entry) => entry.kind === "folder");
  // Files show what a folder holds, greyed, as in the computer's own folder window: only a folder can be chosen.
  const files = entries.filter((entry) => entry.kind === "file");
  const label = [props.name, ...trail.map((crumb) => crumb.name)].join(" › ");
  const back = trail.length ? () => props.onChange(trail.slice(0, -1)) : props.onLeave;
  // The folder clicked leaves the page as the next one opens: focus stays in the list.
  const list = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) list.current?.focus();
    opened.current = true;
  }, [trail.length]);
  // A folder selected from outside the list, such as one just made, comes into view.
  useEffect(() => {
    list.current?.querySelector("[data-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [props.selected, children.data]);

  return <div className="overflow-hidden rounded-xl border border-border">
    <div className="flex h-11 items-center gap-2 border-b border-border px-2 text-sm">
      {back && <Button type="button" variant="ghost" size="icon-sm" aria-label={t("projects.remote.back")} onClick={back}><ArrowLeft /></Button>}
      <span className="min-w-0 flex-1 truncate px-1 font-medium" title={label}>{label}</span>
      {props.action}
    </div>
    <div ref={list} tabIndex={-1} role="group" aria-label={label} className="h-60 overflow-y-auto p-1.5 outline-none">
      {props.children}
      {props.pendingParent ? <p className="p-3 text-sm text-muted-foreground">{t("filing.pending_parent")}</p>
        : children.isPending ? <div className="flex justify-center p-6 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>
        : children.error ? <p role="alert" className="p-3 text-sm text-destructive">{children.error instanceof Error ? children.error.message : t("storage.failed")}</p>
        : <>
          {here?.limited && <p className="flex items-center gap-2 p-2 text-xs text-muted-foreground"><Lock className="size-3.5 shrink-0" />{t("files.limited_here")}</p>}
          {folders.map((entry) => {
            const crumb = { path: entry.path, name: entry.name, id: entry.id };
            const open = () => props.onChange([...trail, crumb]);
            const select = entry.limited ? undefined : props.onSelect;
            const selected = Boolean(select) && props.selected === entry.path;
            return <div key={entry.path} data-selected={selected} className={cn("flex min-h-10 items-center rounded-lg", selected ? "bg-muted" : "hover:bg-muted/60")}>
              <button type="button" aria-pressed={select ? selected : undefined} onClick={select ? () => select(crumb) : open} onDoubleClick={select ? open : undefined}
                className="flex min-h-10 min-w-0 flex-1 items-center gap-3 rounded-lg px-3 py-1.5 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
                <FolderIcon className="size-5 shrink-0" shared={entry.shared} />
                <span className={cn("min-w-0 flex-1 truncate", selected && "font-medium")}>{entry.name}</span>
                {entry.limited && <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("files.limited")} />}
                {selected && <Check aria-hidden className="size-4 shrink-0" />}
                {!select && <ChevronRight className="size-4 shrink-0 text-muted-foreground/60" />}
              </button>
              {select && <Button type="button" variant="ghost" size="icon-sm" className="mr-1 shrink-0 text-muted-foreground" aria-label={t("folders.open_named", { name: entry.name })} onClick={open}><ChevronRight /></Button>}
            </div>;
          })}
          {files.map((entry) => <div key={entry.path} aria-disabled="true" className="flex min-h-10 items-center gap-3 rounded-lg px-3 py-1.5 text-sm text-muted-foreground opacity-60">
            <ArtifactIcon type={classifyOpenTarget(entry.name, "file")} className="size-5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{entry.name}</span>
          </div>)}
          {!folders.length && !files.length && !here?.limited && <p className="p-3 text-sm text-muted-foreground">{t("folders.place_empty")}</p>}
          {children.hasNextPage && <div className="p-2 text-center"><Button type="button" variant="ghost" size="sm" disabled={children.isFetchingNextPage} onClick={() => void children.fetchNextPage()}>{t("files.load_more")}</Button></div>}
        </>}
    </div>
  </div>;
}
