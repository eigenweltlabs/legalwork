/** @jsxImportSource react */
import { useQuery } from "@tanstack/react-query";
import { FolderPlus, X } from "lucide-react";
import type { WikiFolderInput } from "@legalwork/types/wiki";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { DriveMark, LegalStorageMark } from "../files/drive-mark";
import { FolderKindIcon, LEGAL_STORAGE, driveOf, useFolderPicker, type PickedFolder } from "../workspace/project-folder-picker";

/** A folder chosen with the project folder picker, as a wiki keeps it: here by its path, else in its storage. */
export function wikiFolderOf(picked: PickedFolder): WikiFolderInput {
  const { input } = picked;
  if (input.kind === "local") return { kind: "local", name: picked.name, path: input.path };
  if (input.kind === "cloud") return { kind: "storage", name: picked.name, rootId: input.connectionId, path: input.path };
  return { kind: "storage", name: picked.name, rootId: LEGAL_STORAGE, path: picked.storagePath ?? "" };
}

const sameFolder = (a: WikiFolderInput, b: WikiFolderInput) =>
  a.kind === b.kind && a.path === b.path && (a.kind === "local" || (b.kind === "storage" && a.rootId === b.rootId));

/**
 * The wiki's folders in its Agent access settings: further folders its
 * agent works with, chosen like a project's (Legal storage, a drive or sync
 * app, a connected storage, this computer). Saved with the settings.
 */
export function WikiFoldersSection(props: { client: LegalworkServerClient; workspaceId: string; folders: WikiFolderInput[]; disabled?: boolean; onChange: (folders: WikiFolderInput[]) => void }) {
  const picker = useFolderPicker({ client: props.client, workspaceId: props.workspaceId,
    onPick: (picked) => { const folder = wikiFolderOf(picked); if (!props.folders.some((item) => sameFolder(item, folder))) props.onChange([...props.folders, folder]); } });
  const roots = useQuery({ queryKey: ["files-roots", props.client.baseUrl, props.workspaceId], queryFn: () => props.client.storageRoots(props.workspaceId), enabled: props.folders.some((folder) => folder.kind === "storage") });
  const storageName = (rootId: string) => rootId === LEGAL_STORAGE ? t("files.legalwork_storage") : roots.data?.roots.find((root) => root.id === rootId)?.name ?? t("wiki.folders_storage");
  // The same marks as a project's folders: its storage's or drive's logo.
  const mark = (folder: WikiFolderInput) => {
    if (folder.kind === "local") return <FolderKindIcon kind="local" drive={driveOf(picker.places.drives, folder.path)} className="size-5" />;
    if (folder.rootId === LEGAL_STORAGE) return <LegalStorageMark className="size-5" />;
    const root = roots.data?.roots.find((item) => item.id === folder.rootId);
    return root ? <DriveMark root={root} className="size-5" /> : <FolderIcon className="size-5 shrink-0" cloud />;
  };
  return <section className="space-y-3">
    <div><p className="text-sm font-medium">{t("wiki.folders")}</p><p className="mt-2 text-xs leading-relaxed text-muted-foreground">{t("wiki.folders_hint")}</p></div>
    {props.folders.length ? <ul className="divide-y overflow-hidden rounded-xl border">
      {props.folders.map((folder, index) => <li key={folder.id ?? `${folder.kind}:${folder.kind === "storage" ? folder.rootId : ""}:${folder.path}`} className="flex items-center gap-3 px-4 py-2.5">
        {mark(folder)}
        <span className="min-w-0 flex-1"><span className="block truncate text-sm">{folder.name}</span>
          <span className="block truncate text-xs text-muted-foreground" title={folder.path}>{folder.kind === "local" ? folder.path : [storageName(folder.rootId), ...folder.path.split("/").filter(Boolean)].join(" › ")}</span></span>
        <Button type="button" size="icon-sm" variant="ghost" aria-label={t("wiki.folders_remove", { name: folder.name })} disabled={props.disabled}
          onClick={() => props.onChange(props.folders.filter((_, other) => other !== index))}><X /></Button>
      </li>)}
    </ul> : null}
    {picker.available ? <Button type="button" variant="outline" size="sm" disabled={props.disabled} onClick={() => void picker.choose()}><FolderPlus />{t("wiki.folders_add")}</Button> : null}
    {picker.dialog}
  </section>;
}
