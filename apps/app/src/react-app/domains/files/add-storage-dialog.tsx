import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Loader2, Plus } from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { integrationsRoute } from "@/react-app/shell/workspace-routes";
import { orgPolicyAllows, useOrgPolicyForbids } from "../connections/org-policy";
import { DriveMark, driveHint, driveName } from "./drive-mark";
import { PlaceRow, useAddDrive } from "./storage-folder-picker";

export function AddStorageDialog({ client, workspaceId, onClose }: {
  client: LegalworkServerClient; workspaceId: string; onClose: () => void;
}) {
  const navigate = useNavigate();
  const forbidden = useOrgPolicyForbids("storage.allowPersonal");
  const add = useAddDrive(client, workspaceId);
  const roots = useQuery({
    queryKey: ["files-roots", client.baseUrl, workspaceId],
    queryFn: () => client.storageRoots(workspaceId),
    enabled: !forbidden,
    refetchOnMount: "always",
    networkMode: "always",
    retry: false,
  });
  // The server returns a disk only while its path has no installed drive connection.
  const drives = (roots.data?.roots ?? []).filter(root => root.kind === "disk" && root.localPath);
  const loading = roots.isFetching && !add.isPending;
  const empty = !loading && !roots.error && !drives.length;
  const description = forbidden ? t("org_policy.storage_off") : t(empty ? "files.no_new_drives" : "files.add_drive_hint");

  return <Dialog open onOpenChange={open => { if (!open && !add.isPending) onClose(); }}>
    <DialogContent showCloseButton={!add.isPending} className="max-h-[calc(100dvh-3rem)] gap-6 overflow-y-auto rounded-3xl p-7 sm:max-w-lg sm:p-8">
      <DialogHeader>
        <DialogTitle className="pe-8 text-2xl font-semibold tracking-tight">{t("storage.add")}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      {!forbidden && !empty && (loading
        ? <div role="status" className="flex justify-center p-6 text-muted-foreground"><Loader2 className="size-5 animate-spin" aria-label={t("common.loading")} /></div>
        : roots.error ? <p role="alert" className="text-sm text-destructive">{roots.error.message}</p>
        : <div className="max-h-72 divide-y divide-border overflow-y-auto rounded-xl border border-border">
          {drives.map(root => <PlaceRow key={root.id} icon={<DriveMark root={root} />} name={driveName(root)} detail={driveHint(root)}
            label={t("catalog.add_named", { name: driveName(root) })} disabled={add.isPending}
            action={add.isPending && add.variables.id === root.id ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4 text-muted-foreground" />}
            onClick={async () => {
              if (await orgPolicyAllows("storage.allowPersonal")) add.mutate(root, { onSuccess: onClose });
            }} />)}
        </div>)}
      {add.error && <p role="alert" className="text-sm text-destructive">{add.error.message || t("storage.failed")}</p>}
      <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
        <Button variant="ghost" disabled={add.isPending} onClick={onClose}>{t("common.cancel")}</Button>
        <Button disabled={add.isPending} onClick={() => { onClose(); navigate(integrationsRoute("storage")); }}>{t("files.add_remote")}<ArrowRight /></Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
