import type { ReactElement } from "react";
import { Cloud, HardDrive, Laptop, Server } from "lucide-react";
import type { ProjectFolderLocation } from "@legalwork/types/workspace";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { t } from "@/i18n";

/** One way into a project for every folder: on this computer (network drives included) or in connected storage. */
export function ConnectFolderMenu(props: {
  trigger: ReactElement;
  disabled?: boolean;
  /** Absent where LegalWork runs on another computer and cannot show this one's folders. */
  onComputer?: () => void;
  /** Absent while no storage is connected. */
  onStorage?: () => void;
  align?: "start" | "center" | "end";
}) {
  return <DropdownMenu>
    <DropdownMenuTrigger disabled={props.disabled} render={props.trigger} />
    <DropdownMenuContent align={props.align ?? "center"} className="w-88">
      <DropdownMenuItem className="items-start" disabled={!props.onComputer} onClick={props.onComputer}>
        <Laptop className="mt-0.5 text-muted-foreground" />
        <span className="min-w-0"><span className="block">{t("folders.on_computer")}</span><span className="block text-xs font-normal text-muted-foreground">{t("folders.on_computer_hint")}</span></span>
      </DropdownMenuItem>
      <DropdownMenuItem className="items-start" disabled={!props.onStorage} onClick={props.onStorage}>
        <Cloud className="mt-0.5 text-muted-foreground" />
        <span className="min-w-0"><span className="block">{t("folders.from_storage")}</span><span className="block text-xs font-normal text-muted-foreground">{t(props.onStorage ? "folders.from_storage_hint" : "folders.no_storage_hint")}</span></span>
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
}

/** Where a connected folder lives, in the words the Files page uses. */
export function folderLocationLabel(location: ProjectFolderLocation | undefined): string {
  if (location?.kind === "network") return t("folders.location_network", { volume: location.volume });
  if (location?.kind === "cloud") return t("folders.location_cloud");
  return t("folders.location_local");
}

export function FolderLocationIcon({ location, className }: { location: ProjectFolderLocation | "storage" | undefined; className?: string }) {
  const Icon = location === "storage" || location?.kind === "cloud" ? Cloud : location?.kind === "network" ? Server : location ? Laptop : HardDrive;
  return <Icon aria-hidden className={className} />;
}
