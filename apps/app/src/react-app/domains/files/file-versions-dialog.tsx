import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import type { DmsRevision } from "@legalwork/types/legal-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { openDesktopPath } from "@/app/lib/desktop";
import { formatBytes } from "@/app/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { ConfirmModal } from "@/react-app/design-system/modals/confirm-modal";
import { useTaskMembers } from "../tasks/tasks-queries";
import { formatWhen, memberName } from "./legal-storage-labels";

/**
 * Every saved version of a file of Legal storage, newest first. Any version
 * opens as a read-only copy; restoring an older one saves it again as the
 * newest version, so nothing in between is lost.
 */
export function FileVersionsDialog(props: {
  client: LegalworkServerClient; workspaceId: string; path: string; name: string;
  /** Whether this user may restore: editors and managers. */
  editable: boolean; onClose: () => void; onRestored: () => void;
}) {
  const { client, workspaceId, path } = props;
  const queries = useQueryClient();
  const key = ["legal-storage-versions", workspaceId, path];
  const versions = useQuery({ queryKey: key, queryFn: () => client.legalStorageVersions(workspaceId, path) });
  const members = useTaskMembers({ client, workspaceId });
  const [opening, setOpening] = useState<number | null>(null);
  const [confirming, setConfirming] = useState<DmsRevision | null>(null);
  const [restoring, setRestoring] = useState(false);
  const revisions = [...versions.data?.revisions ?? []].sort((left, right) => right.number - left.number);
  const open = async (revision: DmsRevision) => {
    setOpening(revision.number);
    try {
      const copy = await client.openLegalStorageVersion(workspaceId, path, revision.number);
      await openDesktopPath(copy.localPath);
      toast.info(t("files.versions.opened", { number: revision.number }));
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t("storage.failed"));
    } finally {
      setOpening(null);
    }
  };
  const restore = async (revision: DmsRevision) => {
    setRestoring(true);
    try {
      await client.restoreLegalStorageVersion(workspaceId, path, revision.number);
      toast.success(t("files.versions.restored", { number: revision.number }));
      props.onRestored();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t("storage.failed"));
    } finally {
      setRestoring(false);
      setConfirming(null);
      void queries.invalidateQueries({ queryKey: key });
    }
  };

  return <Dialog open onOpenChange={(next) => { if (!next && !restoring) props.onClose(); }}>
    <DialogContent className="gap-6 rounded-3xl p-7 sm:max-w-lg sm:p-8">
      <DialogHeader>
        <DialogTitle className="text-2xl font-semibold tracking-tight">{t("files.versions.title", { name: props.name })}</DialogTitle>
        <DialogDescription>{t("files.versions.description")}</DialogDescription>
      </DialogHeader>
      {versions.isPending ? <div className="flex justify-center p-6 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>
        : versions.error ? <p role="alert" className="text-sm text-destructive">{versions.error instanceof Error ? versions.error.message : t("storage.failed")}</p>
        : <ul aria-label={t("files.versions.list")} className="max-h-80 space-y-1 overflow-y-auto rounded-xl border border-border p-1">
          {revisions.map((revision, index) => <li key={revision.number} className="flex min-h-14 items-center gap-3 rounded-lg px-3 py-2 hover:bg-muted/40">
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2 text-sm font-medium">
                {t("files.versions.number", { number: revision.number })}
                {index === 0 && <Badge variant="secondary" className="font-normal">{t("files.versions.current")}</Badge>}
              </p>
              <p className="truncate text-xs text-muted-foreground">
                {[formatWhen(revision.createdAt), memberName(members.data, revision.createdByUserId), formatBytes(revision.size)].filter(Boolean).join(" · ")}
              </p>
              {revision.restoredFrom !== null && <p className="truncate text-xs text-muted-foreground">{t("files.versions.restored_from", { number: revision.restoredFrom })}</p>}
            </div>
            <Button variant="ghost" size="sm" disabled={opening !== null || restoring} aria-busy={opening === revision.number || undefined} onClick={() => void open(revision)}>
              {opening === revision.number && <Loader2 className="animate-spin" />}{t("files.versions.open")}
            </Button>
            {index > 0 && props.editable && <Button variant="outline" size="sm" disabled={opening !== null || restoring} aria-busy={confirming?.number === revision.number && restoring || undefined} onClick={() => setConfirming(revision)}>{t("files.versions.restore")}</Button>}
          </li>)}
        </ul>}
      <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
        <Button variant="ghost" disabled={restoring} onClick={props.onClose}>{t("common.close")}</Button>
      </DialogFooter>
      {confirming && <ConfirmModal open pending={restoring}
        title={t("files.versions.restore_title", { number: confirming.number })}
        message={t("files.versions.restore_message", { number: confirming.number })}
        confirmLabel={t("files.versions.restore")} cancelLabel={t("common.cancel")}
        onConfirm={() => void restore(confirming)} onCancel={() => setConfirming(null)} />}
    </DialogContent>
  </Dialog>;
}
