import { useEffect, useState, type ReactElement } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Cloud, HardDrive, Laptop, Server } from "lucide-react";
import { connectorDefinitions } from "@legalwork/types/connectors";
import type { ProjectFolderLocation, ProjectFolders, UnconnectedProjectFolder } from "@legalwork/types/workspace";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { pickConnectionFolder } from "@/react-app/domains/files/pick-connection-folder";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { resolveBrandIconSrc } from "@/react-app/design-system/extension-icon-src";
import { cn } from "@/lib/utils";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { projectErrorMessage } from "./project-errors";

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
  if (location?.kind === "cloud") return location.service ?? t("folders.location_cloud");
  return t("folders.location_local");
}

/** Sync apps LegalWork recognizes, by the logo the app ships for them. */
const SERVICE_LOGOS: Record<string, string> = {
  "Google Drive": "googledrive", OneDrive: "microsoftonedrive", SharePoint: "microsoftsharepoint", Dropbox: "dropbox", Box: "box", Egnyte: "egnyte",
};

export type FolderBrand = { service?: string; provider?: string };

/** The provider's logo for a folder in a known cloud service (`service`) or storage connection (`provider`), when the app ships it. */
export function folderLogo(brand: FolderBrand | undefined): string | undefined {
  const slug = brand?.provider ? connectorDefinitions.find((item) => item.id === brand.provider)?.icon : brand?.service ? SERVICE_LOGOS[brand.service] : undefined;
  return resolveBrandIconSrc(undefined, slug);
}

/**
 * Where a folder is, as a small mark: the provider's logo for a folder in a
 * known cloud service (`service`) or storage connection (`provider`), else
 * an icon for this computer, a network drive or the cloud.
 */
export function FolderLocationIcon({ kind, brand, className }: { kind: ProjectFolderLocation["kind"] | "storage" | undefined; brand?: FolderBrand; className?: string }) {
  const logo = folderLogo(brand);
  if (logo) return <img src={logo} alt="" aria-hidden className={cn("object-contain", className)} />;
  const Icon = kind === "storage" || kind === "cloud" ? Cloud : kind === "network" ? Server : kind ? Laptop : HardDrive;
  return <Icon aria-hidden className={className} />;
}

/**
 * Connects a folder the project shares with colleagues (on a network drive or
 * in a cloud service): where this computer has it already, or the folder the
 * user chooses. The server checks that it is the same folder. The shared
 * project folder becomes this project's folder.
 */
export function useConnectSharedFolder(client: LegalworkServerClient | null | undefined, workspaceId: string | null | undefined) {
  const queries = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const canChoose = isDesktopRuntime();
  const connect = async (folder: UnconnectedProjectFolder, choose = !folder.found) => {
    if (!client || !workspaceId) return;
    const picked = choose ? await pickConnectionFolder(t("folders.choose_shared", { name: folder.name })) : undefined;
    if (choose && typeof picked !== "string") return;
    setBusy(folder.id);
    try {
      queries.setQueryData(["project-folders", client.baseUrl, workspaceId], await client.connectSharedProjectFolder(workspaceId, folder.id, typeof picked === "string" ? picked : undefined));
      // A new project folder changes what every view of the project shows.
      void queries.invalidateQueries({ predicate: (query) => query.queryKey.includes(workspaceId) && query.queryKey[0] !== "project-folders" });
      toast.success(t(folder.main ? "folders.moved" : "folders.connected"));
    } catch (error) {
      toast.error(projectErrorMessage(error));
    } finally {
      setBusy(null);
    }
  };
  return { connect, busy, canChoose };
}

const ANNOUNCED_FOLDERS = "legalwork.folders.announced";

/** Says once on this computer that a folder the project shares was found here and connected by itself. */
export function useAnnounceConnectedFolders(workspaceId: string | null | undefined, folders: ProjectFolders["folders"] | undefined) {
  useEffect(() => {
    const connected = workspaceId ? (folders ?? []).filter((folder) => folder.auto) : [];
    if (!connected.length) return;
    let stored: unknown = [];
    try { stored = JSON.parse(localStorage.getItem(ANNOUNCED_FOLDERS) ?? "[]"); } catch { /* announce again */ }
    const seen = Array.isArray(stored) ? stored.filter((item): item is string => typeof item === "string") : [];
    const fresh = connected.filter((folder) => !seen.includes(`${workspaceId}:${folder.id}`));
    if (!fresh.length) return;
    try { localStorage.setItem(ANNOUNCED_FOLDERS, JSON.stringify([...seen, ...fresh.map((folder) => `${workspaceId}:${folder.id}`)].slice(-200))); } catch { /* still announce */ }
    for (const folder of fresh) toast.success(t("folders.auto_connected", { name: folder.name }), { description: t("folders.auto_connected_detail", { place: folderLocationLabel(folder.location) }) });
  }, [workspaceId, folders]);
}
