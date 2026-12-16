import { ArrowRight, Loader2 } from "lucide-react";
import type { StorageRoot } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { orgPolicyAllows } from "../connections/org-policy";
import { DriveMark, driveHint, driveName } from "./drive-mark";
import { PlaceRow, useAddDrive } from "./storage-folder-picker";

export function AddStorageDialog({ client, workspaceId, drives, onClose, onContinue, onConnected }: {
  client: LegalworkServerClient; workspaceId: string; drives: StorageRoot[];
  onClose: () => void; onContinue: () => void; onConnected: (id: string) => void;
}) {
  const add = useAddDrive(client, workspaceId);
  const connect = async (root: StorageRoot) => {
    if (await orgPolicyAllows("storage.allowPersonal")) add.mutate(root, { onSuccess: () => onConnected(root.id) });
  };

  return <Dialog open onOpenChange={open => { if (!open && !add.isPending) onClose(); }}>
    <DialogContent showCloseButton={!add.isPending} className="max-h-[calc(100dvh-3rem)] grid-cols-1 gap-5 overflow-y-auto rounded-3xl p-5 sm:max-w-lg sm:gap-6 sm:p-8">
      <DialogHeader>
        <DialogTitle className="pe-8 text-xl font-semibold sm:text-2xl tracking-tight">{t("files.add_in_integrations")}</DialogTitle>
        <DialogDescription>{t("files.detected_storage", { count: drives.length })}</DialogDescription>
      </DialogHeader>
      <div className="space-y-3">
        <div className="max-h-72 divide-y divide-border overflow-y-auto rounded-xl border border-border">
          {drives.map(root => <PlaceRow key={root.id} icon={<DriveMark root={root} />} name={driveName(root)} detail={driveHint(root)}
            label={t("catalog.connect_named", { name: driveName(root) })} disabled={add.isPending}
            action={add.isPending && add.variables.id === root.id ? <Loader2 className="size-4 animate-spin" />
              : <span className="text-sm font-medium">{t("catalog.connect")}</span>}
            onClick={() => void connect(root)} />)}
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{t("files.storage_access")}</p>
        {add.error && <p role="alert" className="text-sm text-destructive">{add.error.message || t("storage.failed")}</p>}
      </div>
      <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
        <Button variant="ghost" disabled={add.isPending} onClick={onClose}>{t("common.cancel")}</Button>
        <Button disabled={add.isPending} onClick={onContinue}>{t("files.continue_integrations")}<ArrowRight /></Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
