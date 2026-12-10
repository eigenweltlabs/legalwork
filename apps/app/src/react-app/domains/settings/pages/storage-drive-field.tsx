/** @jsxImportSource react */
import { useQuery } from "@tanstack/react-query";
import type { DrivePlace } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { pickDirectory } from "@/app/lib/desktop";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { t } from "@/i18n";
import { DriveMark } from "../../files/drive-mark";
import { driveAddress } from "./storage-providers";

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/**
 * A drive connection's folder: one of this computer's network drives or sync
 * apps' folders, or a folder in one chosen in the computer's own window.
 */
export function StorageDriveField({ client, workspaceId, path, place, disabled, onChange }: {
  client: LegalworkServerClient; workspaceId: string;
  /** The folder chosen here; empty while an existing connection keeps its folder. */
  path: string;
  place?: DrivePlace;
  disabled?: boolean;
  onChange: (path: string, name: string) => void;
}) {
  const roots = useQuery({ queryKey: ["files-roots", client.baseUrl, workspaceId], queryFn: () => client.storageRoots(workspaceId) });
  const drives = (roots.data?.roots ?? []).filter((root) => root.kind === "disk" && root.localPath);
  const choose = async () => {
    const picked = await pickDirectory({ title: t("storage.drive_choose_title") });
    const folder = typeof picked === "string" ? picked : Array.isArray(picked) ? picked[0] : null;
    if (folder) onChange(folder, folderName(folder));
  };
  return <Field>
    <FieldLabel>{t("storage.drive_folder")}</FieldLabel>
    {drives.length ? <div className="flex flex-wrap gap-2">
      {drives.map((drive) => <Button key={drive.id} type="button" size="sm" variant={drive.localPath === path ? "default" : "outline"} aria-pressed={drive.localPath === path} disabled={disabled}
        onClick={() => onChange(drive.localPath!, drive.name)}><DriveMark root={drive} className="size-5" />{drive.name}</Button>)}
    </div> : null}
    <div className="flex items-center gap-3 rounded-lg border border-border px-3 py-2">
      <span className="min-w-0 flex-1 truncate text-sm">{path || (place ? driveAddress(place) : <span className="text-muted-foreground">{t("storage.drive_none")}</span>)}</span>
      {isDesktopRuntime() ? <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => void choose()}>{t("storage.drive_choose")}</Button> : null}
    </div>
    <FieldDescription>{t("storage.drive_help")}</FieldDescription>
  </Field>;
}
