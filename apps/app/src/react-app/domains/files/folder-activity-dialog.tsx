import { useInfiniteQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import type { DmsActivityEntry } from "@legalwork/types/legal-storage";
import type { LegalworkServerClient, LegalworkTaskMember } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { useTaskMembers } from "../tasks/tasks-queries";
import { formatWhen, memberName } from "./legal-storage-labels";

/** The phrase for each action Legal storage records; others read as the action's name. */
const PHRASES: Record<string, string> = {
  "folder.create": "files.activity.folder_create",
  "folder.rename": "files.activity.folder_rename",
  "folder.move": "files.activity.folder_move",
  "folder.share": "files.activity.folder_share",
  "folder.delete": "files.activity.folder_delete",
  "folder.restore": "files.activity.folder_restore",
  "file.upload": "files.activity.file_upload",
  "file.rename": "files.activity.file_rename",
  "file.move": "files.activity.file_move",
  "file.delete": "files.activity.file_delete",
  "file.restore": "files.activity.file_restore",
  "file.revision.restore": "files.activity.file_revision_restore",
  "file.download": "files.activity.file_download",
};
const text = (value: unknown) => typeof value === "string" ? value : "";

/** One entry in plain words: "Anna Probe uploaded “Klage.docx” (version 3)". */
export function activityText(entry: DmsActivityEntry, members: LegalworkTaskMember[] | undefined): string {
  const { details } = entry;
  const who = memberName(members, entry.userId) || t("files.activity.someone");
  // The item as it is now, else as the entry names it (one no longer there).
  const item = entry.item ?? (text(details.name) || text(details.to) || t("files.activity.item_gone"));
  const values = { who, item, revision: entry.revision ?? "", from: text(details.from) || String(details.from ?? ""), to: text(details.to) || item };
  if (entry.action === "folder.link") return t(details.record ? "files.activity.folder_link" : "files.activity.folder_unlink", values);
  const phrase = PHRASES[entry.action];
  return phrase ? t(phrase, values) : t("files.activity.other", { ...values, action: entry.action });
}

/** The entries of a folder's activity, newest first, with Load more. */
export function FolderActivityList(props: { client: LegalworkServerClient; workspaceId: string; path: string }) {
  const { client, workspaceId, path } = props;
  const activity = useInfiniteQuery({
    queryKey: ["legal-storage-activity", workspaceId, path],
    queryFn: ({ pageParam }) => client.legalStorageActivity(workspaceId, path, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const members = useTaskMembers({ client, workspaceId });
  const entries = (activity.data?.pages ?? []).flatMap((page) => page.entries);
  if (activity.isPending) return <div className="flex justify-center p-6 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>;
  if (activity.error) return <p role="alert" className="text-sm text-destructive">{activity.error instanceof Error ? activity.error.message : t("storage.failed")}</p>;
  if (!entries.length) return <p className="rounded-xl border border-border px-4 py-8 text-center text-sm text-muted-foreground">{t("files.activity.empty")}</p>;
  return <div className="max-h-96 overflow-y-auto rounded-xl border border-border p-1">
    <ul aria-label={t("files.activity.list")} className="space-y-1">
      {entries.map((entry) => <li key={entry.id} className="rounded-lg px-3 py-2 hover:bg-muted/40">
        <p className="text-sm" title={entry.item ?? undefined}>{activityText(entry, members.data)}</p>
        <p className="truncate text-xs text-muted-foreground">{formatWhen(entry.at)}</p>
      </li>)}
    </ul>
    {activity.hasNextPage && <div className="p-2 text-center">
      <Button variant="ghost" size="sm" disabled={activity.isFetchingNextPage} onClick={() => void activity.fetchNextPage()}>
        {activity.isFetchingNextPage && <Loader2 className="animate-spin" />}{t("files.activity.load_more")}
      </Button>
    </div>}
  </div>;
}

/** Who did what in a folder of Legal storage and everything in it, for its managers. */
export function FolderActivityDialog(props: { client: LegalworkServerClient; workspaceId: string; path: string; name: string; onClose: () => void }) {
  return <Dialog open onOpenChange={(next) => { if (!next) props.onClose(); }}>
    <DialogContent className="gap-6 rounded-3xl p-7 sm:max-w-lg sm:p-8">
      <DialogHeader>
        <DialogTitle className="text-2xl font-semibold tracking-tight">{t("files.activity.title", { name: props.name })}</DialogTitle>
        <DialogDescription>{t("files.activity.description")}</DialogDescription>
      </DialogHeader>
      <FolderActivityList client={props.client} workspaceId={props.workspaceId} path={props.path} />
      <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
        <Button variant="ghost" onClick={props.onClose}>{t("common.close")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
