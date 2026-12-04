import { Cloud, Server } from "lucide-react";
import type { StorageRoot } from "@legalwork/types/file-storage";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { FolderLocationIcon, folderLogo } from "../workspace/connect-folder-menu";
import legalStorageLogo from "@/assets/legal-storage.png";

/** Legal storage's mark: the LegalWork flower on a drive of petals. */
export function LegalStorageMark({ className }: { className?: string }) {
  return <img src={legalStorageLogo} alt="" aria-hidden className={cn("size-6 shrink-0 object-contain", className)} />;
}

/** The drives on this computer: Legal storage, network drives and sync folders. */
export const isDrive = (root: StorageRoot) => root.kind === "firm" || root.kind === "disk";

export function driveName(root: StorageRoot): string {
  return root.kind === "firm" ? t("files.legalwork_storage") : root.name;
}

export function driveHint(root: StorageRoot): string {
  if (root.kind === "firm") return t("files.legalwork_storage_hint");
  if (root.kind === "disk") return root.service === "Network drive" ? t("files.network_drive_hint") : t("files.sync_folder_hint", { service: root.service ?? "" });
  return t("files.connected_storage");
}

export function DriveMark({ root, className }: { root: StorageRoot; className?: string }) {
  const box = cn("flex size-6 shrink-0 items-center justify-center", className);
  if (root.kind === "firm") return <LegalStorageMark className={className} />;
  if (root.kind === "disk") {
    // The logo the app ships for the service, else its sync app's icon as Finder shows it.
    const logo = folderLogo(root.service ? { service: root.service } : undefined);
    if (logo) return <span className={box}><img src={logo} alt="" aria-hidden className="size-5 object-contain" /></span>;
    if (root.icon) return <span className={box}><img src={root.icon} alt="" aria-hidden className="size-6 object-contain" /></span>;
    return <span className={cn(box, "text-muted-foreground")}><FolderLocationIcon kind={root.service === "Network drive" ? "network" : "cloud"} className="size-4" /></span>;
  }
  const logo = folderLogo({ provider: root.provider });
  if (logo) return <span className={box}><img src={logo} alt="" aria-hidden className="size-5 object-contain" /></span>;
  const Icon = root.kind === "oauth" ? Cloud : Server;
  return <span className={cn(box, "text-muted-foreground")}><Icon className="size-4" /></span>;
}
