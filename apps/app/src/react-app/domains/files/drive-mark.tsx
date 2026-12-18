import { useEffect, useState, type ReactNode } from "react";
import { Cloud, Server } from "lucide-react";
import type { StorageRoot } from "@legalwork/types/file-storage";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { FolderLocationIcon, folderLogo } from "../workspace/connect-folder-menu";
import legalStorageLogo from "@/assets/legal-storage.png";

/** Legal storage's mark: three binders painted like the LegalWork flower, its ink centre as their finger holes. */
export function LegalStorageMark({ className }: { className?: string }) {
  return <img src={legalStorageLogo} alt="" aria-hidden className={cn("size-6 shrink-0 object-contain", className)} />;
}

/** A network drive or sync folder here: found on this computer, or added as a drive connection. */
const onDisk = (root: StorageRoot) => root.kind === "disk" || root.kind === "drive";

/** The drives on this computer: Legal storage, network drives and sync folders. */
export const isDrive = (root: StorageRoot) => root.kind === "firm" || onDisk(root);

export function driveName(root: StorageRoot): string {
  return root.kind === "firm" ? t("files.legalwork_storage") : root.name;
}

export function driveHint(root: StorageRoot): string {
  if (root.kind === "firm") return t("files.legalwork_storage_hint");
  if (onDisk(root) && (!root.service || root.service === "This computer")) return t("folders.on_computer");
  if (onDisk(root)) return root.service === "Network drive" ? t("files.network_drive_hint") : t("files.sync_folder_hint", { service: root.service ?? "" });
  return t("files.connected_storage");
}

/**
 * A location's mark, small and in the same 20 px for every location: its
 * logo, or a sync app's own icon with the transparent margin macOS icons
 * have trimmed, so it is as large as the logos beside it.
 */
export function DriveMark({ root, className }: { root: StorageRoot; className?: string }) {
  const appIcon = useTrimmedIcon(onDisk(root) && root.appIcon ? root.icon : undefined);
  const box = cn("flex size-6 shrink-0 items-center justify-center", className);
  const image = (src: string | undefined) => <span className={box}>{src && <img src={src} alt="" aria-hidden className="size-5 object-contain" />}</span>;
  const glyph = (icon: ReactNode) => <span className={cn(box, "text-muted-foreground [&_svg]:size-4")}>{icon}</span>;
  if (root.kind === "firm") return image(legalStorageLogo);
  if (onDisk(root)) {
    // The logo the app ships for the service, else its sync app's icon as Finder shows it.
    const shipped = folderLogo(root.service ? { service: root.service } : undefined);
    if (shipped) return image(shipped);
    if (root.icon) return image(root.appIcon ? appIcon : root.icon);
    return glyph(<FolderLocationIcon kind={root.service === "Network drive" ? "network" : "cloud"} />);
  }
  const shipped = folderLogo({ provider: root.provider });
  if (shipped) return image(shipped);
  const Icon = root.kind === "oauth" ? Cloud : Server;
  return glyph(<Icon />);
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
