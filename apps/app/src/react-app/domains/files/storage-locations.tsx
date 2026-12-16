import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ChevronRight, FolderOpen, Loader2, Settings, Unplug } from "lucide-react";
import type { StorageConnection, StorageRoot } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { FileEntryActions } from "../session/panel/file-entry-actions";
import { DriveMark, driveHint, driveName } from "./drive-mark";
import { useStorageChanged } from "./storage-folder-picker";

export function StorageLocations({ client, workspaceId, locations, onOpen, onIntegrations }: {
  client: LegalworkServerClient; workspaceId: string; locations: StorageRoot[];
  onOpen: (location: StorageRoot) => void; onIntegrations: () => void;
}) {
  const [removingId, setRemovingId] = useState<string | null>(null);
  // A root's writable flag applies to files. Connection ownership and installation are separate.
  const connections = useQuery({
    queryKey: ["storage-connections", workspaceId],
    queryFn: () => client.storageConnections(workspaceId),
    enabled: client.canApprove && locations.some(root => root.kind !== "firm"),
    retry: false,
  });
  const removable = new Map(connections.data?.connections.filter(item =>
    client.canApprove && !item.id.startsWith("connector:") &&
    (!item.team || (item.teamInstallation === "optional" && item.team.installed))
  ).map(item => [item.id, item]));
  const removing = removingId ? removable.get(removingId) : undefined;
  const refresh = useStorageChanged();
  const remove = useMutation({
    gcTime: 0,
    networkMode: "always",
    mutationFn: (connection: StorageConnection) => connection.team
      ? client.setTeamStorageInstalled(workspaceId, connection.id, false)
      : client.removeStorageConnection(workspaceId, connection.id),
    onSuccess: refresh,
  });

  return <>
    {locations.map(location => {
      const open = () => onOpen(location);
      const connection = location.kind !== "firm" && removable.get(location.id);
      const account = location.id.startsWith("connector:");
      return <FileEntryActions key={location.id} name={driveName(location)} eager contextOnly={!connection && !account} className="rounded-lg hover:bg-muted/50"
        actions={[
          { label: t("storage.open"), icon: <FolderOpen />, onClick: open },
          ...(account ? [{ label: t("legalmemory.open_integrations"), icon: <Settings />, onClick: onIntegrations }] : []),
          ...(connection ? [{
            label: t(connection.team ? "storage.remove_local" : "storage.disconnect"), icon: <Unplug />, destructive: true, disabled: remove.isPending,
            onClick: () => { remove.reset(); setRemovingId(connection.id); },
          }] : []),
        ]}>
        <button type="button" onClick={open} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left">
          <DriveMark root={location} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{driveName(location)}</span>
            <span className="block truncate text-xs text-muted-foreground">{driveHint(location)}</span>
          </span>
          {!connection && !account && <ChevronRight className="size-4 text-muted-foreground/60" />}
        </button>
      </FileEntryActions>;
    })}
    {removing && <Dialog open onOpenChange={open => { if (!open && !remove.isPending) setRemovingId(null); }}>
      <DialogContent showCloseButton={!remove.isPending}>
        <DialogHeader>
          <DialogTitle>{t(removing.team ? "files.remove_local_title" : "storage.remove_title")}</DialogTitle>
          <DialogDescription className="break-words">{t(removing.team ? "files.remove_local_body" : "storage.remove_body", { name: removing.name })}</DialogDescription>
        </DialogHeader>
        {remove.error && <p role="alert" className="text-sm text-destructive">{remove.error.message || t("storage.failed")}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={remove.isPending} onClick={() => setRemovingId(null)}>{t("common.cancel")}</Button>
          <Button variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate(removing, { onSuccess: () => setRemovingId(null) })}>
            {remove.isPending && <Loader2 className="animate-spin" />}{t(removing.team ? "common.remove" : "storage.disconnect")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>}
  </>;
}
