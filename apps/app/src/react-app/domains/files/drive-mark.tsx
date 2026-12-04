import { useEffect, useState, type ReactNode } from "react";
import { Cloud, Server } from "lucide-react";
import type { StorageRoot } from "@legalwork/types/file-storage";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { IconTile } from "@/react-app/design-system/surface";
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

/**
 * A location's mark: the same tile for every location, its logo in it. A
 * sync app's own icon is a tile itself: its transparent margin trimmed, it
 * fills ours, so every mark has the same size and outline.
 */
export function DriveMark({ root, className }: { root: StorageRoot; className?: string }) {
  const appIcon = useTrimmedIcon(root.kind === "disk" && root.appIcon ? root.icon : undefined);
  const tile = (content: ReactNode, fill = false) => <IconTile aria-hidden className={cn(fill && "overflow-hidden", className)}>{content}</IconTile>;
  const logo = (src: string, size = "size-5") => tile(<img src={src} alt="" className={cn(size, "object-contain")} />);
  if (root.kind === "firm") return logo(legalStorageLogo, "size-6");
  if (root.kind === "disk") {
    // The logo the app ships for the service, else its sync app's icon as Finder shows it.
    const shipped = folderLogo(root.service ? { service: root.service } : undefined);
    if (shipped) return logo(shipped);
    if (root.icon && root.appIcon) return tile(appIcon && <img src={appIcon} alt="" className="size-full object-cover" />, true);
    if (root.icon) return logo(root.icon, "size-6");
    return tile(<FolderLocationIcon kind={root.service === "Network drive" ? "network" : "cloud"} />);
  }
  const shipped = folderLogo({ provider: root.provider });
  if (shipped) return logo(shipped);
  const Icon = root.kind === "oauth" ? Cloud : Server;
  return tile(<Icon />);
}

/**
 * An app icon without the margin and soft shadow macOS icons have around
 * their tile (what is less than half opaque), as a square PNG data URL.
 */
function useTrimmedIcon(src: string | undefined): string | undefined {
  const [trimmed, setTrimmed] = useState<{ src: string; result: string }>();
  useEffect(() => {
    if (!src) return;
    let live = true;
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d");
      if (!context) return;
      context.drawImage(image, 0, 0);
      const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
      let top = height, left = width, right = -1, bottom = -1;
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        if (data[(y * width + x) * 4 + 3] < 128) continue;
        top = Math.min(top, y); bottom = Math.max(bottom, y); left = Math.min(left, x); right = Math.max(right, x);
      }
      if (right < 0) return;
      const size = Math.max(right - left, bottom - top) + 1;
      const square = document.createElement("canvas");
      square.width = square.height = size;
      square.getContext("2d")?.drawImage(canvas, left - (size - (right - left + 1)) / 2, top - (size - (bottom - top + 1)) / 2, size, size, 0, 0, size, size);
      if (live) setTrimmed({ src, result: square.toDataURL("image/png") });
    };
    image.src = src;
    return () => { live = false; };
  }, [src]);
  return trimmed && trimmed.src === src ? trimmed.result : undefined;
}
