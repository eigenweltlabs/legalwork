import { Building2, Cloud, Laptop, Server } from "lucide-react";
import type { StorageRoot } from "@legalwork/types/file-storage";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { FolderLocationIcon, folderLogo } from "../workspace/connect-folder-menu";

/** The drives on this computer: LegalWork storage, network drives and sync folders, and the projects in none of them. */
export const isDrive = (root: StorageRoot) => root.kind === "firm" || root.kind === "disk" || root.kind === "projects";

export function driveName(root: StorageRoot): string {
  return root.kind === "firm" ? t("files.legalwork_storage") : root.kind === "projects" ? t("files.local_projects") : root.name;
}

export function driveHint(root: StorageRoot): string {
  if (root.kind === "firm") return t("files.legalwork_storage_hint");
  if (root.kind === "projects") return t("files.local_projects_hint");
  if (root.kind === "disk") return root.service === "Network drive" ? t("files.network_drive_hint") : root.service === "This computer" ? t("files.folder_hint") : t("files.sync_folder_hint", { service: root.service ?? "" });
  return t("files.connected_storage");
}

export function DriveMark({ root, className }: { root: StorageRoot; className?: string }) {
  const box = cn("flex size-6 shrink-0 items-center justify-center", className);
  if (root.kind === "firm") return <span className={cn(box, "rounded-md bg-primary/10 text-primary")}><Building2 className="size-4" /></span>;
  if (root.kind === "projects") return <span className={cn(box, "text-muted-foreground")}><Laptop className="size-4" /></span>;
  if (root.kind === "disk") return <span className={cn(box, "text-muted-foreground")}>
    <FolderLocationIcon kind={root.service === "Network drive" ? "network" : root.service === "This computer" ? "local" : "cloud"} brand={root.service ? { service: root.service } : undefined} className="size-4" />
  </span>;
  const logo = folderLogo({ provider: root.provider });
  if (logo) return <span className={box}><img src={logo} alt="" aria-hidden className="size-5 object-contain" /></span>;
  const Icon = root.kind === "oauth" ? Cloud : Server;
  return <span className={cn(box, "text-muted-foreground")}><Icon className="size-4" /></span>;
}
