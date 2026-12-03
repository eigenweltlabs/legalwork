import { useEffect } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Loader2, Lock } from "lucide-react";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { FolderIcon } from "@/react-app/design-system/folder-icon";

/** Legal storage's id among the drives on this computer. */
const LEGAL_STORAGE = "firm";

/**
 * Chooses a folder of Legal storage to put a project in: the folder open in
 * it is the one chosen. Projects' folders are not listed; a folder seen by
 * name only opens, to reach what is shared inside, but takes nothing.
 */
export function StorageFolderPicker(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  path: string;
  disabled?: boolean;
  onChange: (path: string) => void;
  /** Whether the open folder takes a project. */
  onUsable: (usable: boolean) => void;
}) {
  const { client, workspaceId, path, onUsable } = props;
  const children = useInfiniteQuery({
    queryKey: ["storage-children", workspaceId, LEGAL_STORAGE, path],
    queryFn: ({ pageParam }) => client.storageChildren(workspaceId, LEGAL_STORAGE, path, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
  });
  const here = children.data?.pages[0]?.folder;
  const folders = (children.data?.pages ?? []).flatMap((page) => page.entries).filter((entry) => entry.kind === "folder" && !entry.projectId);
  const usable = Boolean(children.data && !here?.limited && !here?.inProject);
  useEffect(() => onUsable(usable), [usable, onUsable]);
  const parts = path.split("/").filter(Boolean);

  return <div className="overflow-hidden rounded-xl border border-border">
    <div className="flex h-11 items-center gap-2 border-b border-border px-2 text-sm">
      {parts.length > 0 && <Button type="button" variant="ghost" size="icon-sm" aria-label={t("projects.remote.back")} disabled={props.disabled}
        onClick={() => props.onChange(parts.slice(0, -1).join("/"))}><ArrowLeft /></Button>}
      <span className="min-w-0 truncate px-1 font-medium" title={[t("files.legalwork_storage"), ...parts].join(" › ")}>{[t("files.legalwork_storage"), ...parts].join(" › ")}</span>
    </div>
    <div className="h-44 overflow-y-auto p-1.5">
      {children.isPending ? <div className="flex justify-center p-6 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>
        : children.error ? <p className="p-3 text-sm text-destructive">{children.error instanceof Error ? children.error.message : t("storage.failed")}</p>
        : <>
          {here?.limited && <p className="flex items-center gap-2 p-2 text-xs text-muted-foreground"><Lock className="size-3.5 shrink-0" />{t("files.limited_here")}</p>}
          {folders.map((entry) => <button key={entry.path} type="button" disabled={props.disabled} onClick={() => props.onChange(entry.path)}
            className="flex min-h-10 w-full items-center gap-3 rounded-lg px-3 py-1.5 text-left text-sm hover:bg-muted/60 disabled:opacity-50">
            <FolderIcon className="size-5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            {entry.limited && <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("files.limited")} />}
            <ChevronRight className="size-4 shrink-0 text-muted-foreground/60" />
          </button>)}
          {!folders.length && !here?.limited && <p className="p-3 text-sm text-muted-foreground">{t("folders.place_empty")}</p>}
        </>}
    </div>
  </div>;
}
