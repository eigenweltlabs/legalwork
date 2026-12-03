import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, RotateCcw, Trash2 } from "lucide-react";
import type { DmsTrashItem } from "@legalwork/types/legal-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { PanelEmptyState } from "@/react-app/design-system/panel-chrome";
import { ArtifactIcon } from "../session/artifacts/artifact-icon";
import { classifyOpenTarget } from "../session/artifacts/open-target";
import { useTaskMembers } from "../tasks/tasks-queries";
import { formatWhen, memberName } from "./legal-storage-labels";

/**
 * Legal storage's Trash: the deleted folders and files this user may edit,
 * newest first (a folder once, with everything that was in it). Restore puts
 * one back where it was.
 */
export function LegalStorageTrash({ client, workspaceId, onRestored }: { client: LegalworkServerClient; workspaceId: string; onRestored: () => void }) {
  const queries = useQueryClient();
  const key = ["legal-storage-trash", workspaceId];
  const trash = useQuery({ queryKey: key, queryFn: () => client.legalStorageTrash(workspaceId) });
  const members = useTaskMembers({ client, workspaceId });
  const [restoring, setRestoring] = useState<string | null>(null);
  const restore = async (item: DmsTrashItem) => {
    setRestoring(item.id);
    try {
      await client.restoreLegalStorageTrashItem(workspaceId, item);
      toast.success(t("files.trash.restored", { name: item.name }));
      onRestored();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t("storage.failed"));
    } finally {
      setRestoring(null);
      void queries.invalidateQueries({ queryKey: key });
    }
  };

  if (trash.isPending) return <div className="flex justify-center p-8 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>;
  if (trash.error) return <p role="alert" className="px-4 py-10 text-center text-sm text-destructive">{trash.error instanceof Error ? trash.error.message : t("storage.failed")}</p>;
  if (!trash.data.items.length) return <PanelEmptyState icon={<Trash2 />} title={t("files.trash.empty_title")} description={t("files.trash.empty_description")} />;
  return <ul aria-label={t("files.trash.title")}>
    {trash.data.items.map((item) => {
      const who = memberName(members.data, item.deletedByUserId);
      const when = formatWhen(item.deletedAt);
      return <li key={`${item.kind}:${item.id}`} className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm hover:bg-muted/40">
        {item.kind === "folder" ? <FolderIcon className="size-6 shrink-0" /> : <ArtifactIcon type={classifyOpenTarget(item.name, "file")} className="size-6 shrink-0" />}
        <span className="min-w-0 flex-1">
          <span className="block truncate">{item.name}</span>
          <span className="block truncate text-[11px] text-muted-foreground">
            {t("files.trash.from", { place: [t("files.legalwork_storage"), ...item.path].join(" › ") })} · {who ? t("files.trash.deleted_by", { when, name: who }) : t("files.trash.deleted", { when })}
          </span>
        </span>
        <Button variant="outline" size="sm" disabled={restoring !== null} aria-busy={restoring === item.id || undefined} onClick={() => void restore(item)}>
          {restoring === item.id ? <Loader2 className="animate-spin" /> : <RotateCcw />}{t("files.trash.restore")}
        </Button>
      </li>;
    })}
  </ul>;
}
