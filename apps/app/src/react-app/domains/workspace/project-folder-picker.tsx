import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Building2, ChevronRight, FolderPlus, Laptop, Loader2, X } from "lucide-react";
import type { StorageFolder } from "@legalwork/types/file-storage";
import type { ProjectFolder, ProjectFolderInput } from "@legalwork/types/workspace";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { pickDirectory } from "@/app/lib/desktop";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { t } from "@/i18n";
import { StorageFolderPicker, useStorageFolder, type FolderCrumb } from "../files/storage-folder-picker";
import { FolderLocationIcon } from "./connect-folder-menu";
import { useRemoteFolderSources, type FolderSource } from "./remote-folder-picker";

/** Legal storage's id among the storages of this computer. */
export const LEGAL_STORAGE = "firm";

export type FolderRecords = NonNullable<StorageFolder["records"]>;

/** A folder chosen for a project, before it is connected. */
export type PickedFolder = {
  input: ProjectFolderInput;
  kind: ProjectFolder["kind"];
  name: string;
  /** Where it is, for people: the folders it is in. */
  location: string;
  /** Legal storage: the matter and client the folder, or the folders above it, name. */
  records?: FolderRecords;
};

/** A folder name every file system takes. */
export const validFolderName = (name: string) => Boolean(name.trim()) && !/[/\\:*?"<>|\x00-\x1f\x7f]/.test(name) && !/^\.+$/.test(name.trim()) && !/[. ]$/.test(name);

/** A folder name made from a project's name: characters no folder takes become dashes. */
export const folderNameFor = (name: string) => name.trim().replace(/[/\\:*?"<>|\x00-\x1f\x7f]/g, "-").replace(/[. ]+$/, "");

/** Where a folder on this computer is: its name and the folder it is in. */
export function computerFolder(path: string): PickedFolder {
  const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  const location = path.replace(/[\\/]+$/, "").slice(0, -name.length).replace(/[\\/]+$/, "");
  return { input: { kind: "local", path }, kind: "local", name, location: location || path };
}

/** A project folder's mark: a folder of Legal storage, a cloud folder, or a folder on this computer. */
export function FolderKindIcon({ kind, className }: { kind: ProjectFolder["kind"]; className?: string }) {
  if (kind === "cloud") return <FolderIcon className={className} cloud />;
  const Mark = kind === "local" ? Laptop : Building2;
  return <span className="relative flex shrink-0">
    <FolderIcon className={className} />
    <Mark aria-hidden className="absolute -bottom-0.5 -right-1 size-3 rounded-sm bg-background p-px text-muted-foreground" />
  </span>;
}

/** Where a project's folders can come from here: Legal storage (signed in to a firm), connected cloud storages, this computer. */
export function useFolderPlaces(client: LegalworkServerClient | null, workspaceId: string | null, enabled = true) {
  const roots = useQuery({ queryKey: ["files-roots", client?.baseUrl, workspaceId], queryFn: () => client!.storageRoots(workspaceId!), enabled: Boolean(enabled && client && workspaceId) });
  const sources = useRemoteFolderSources(client, enabled);
  return {
    legalStorage: Boolean(roots.data?.roots.some((root) => root.kind === LEGAL_STORAGE)),
    sources: sources.data?.sources ?? [],
    computer: isDesktopRuntime(),
    loading: roots.isLoading || sources.isLoading,
  };
}

/**
 * Choosing a folder for a project: a dialog with Legal storage, the
 * connected cloud storages and this computer, or straight away the computer's
 * own window when there is nothing else.
 */
export function useFolderPicker(props: { client: LegalworkServerClient | null; workspaceId: string | null; enabled?: boolean; newFolderName?: string; onPick: (folder: PickedFolder) => void }) {
  const places = useFolderPlaces(props.client, props.workspaceId, props.enabled);
  const [open, setOpen] = useState(false);
  const choose = async () => {
    if (places.loading || places.legalStorage || places.sources.length) { setOpen(true); return; }
    const picked = await pickDirectory({ title: t("folders.choose_on_computer") });
    if (typeof picked === "string" && picked) props.onPick(computerFolder(picked));
  };
  const dialog = open && props.client ? <FolderPickerDialog client={props.client} workspaceId={props.workspaceId} places={places} newFolderName={props.newFolderName}
    onClose={() => setOpen(false)} onPick={(folder) => { setOpen(false); props.onPick(folder); }} /> : null;
  return { choose, dialog, places, available: places.legalStorage || places.sources.length > 0 || places.computer };
}

type Place = { kind: "legal-storage" } | { kind: "cloud"; source: FolderSource };

function FolderPickerDialog(props: {
  client: LegalworkServerClient;
  workspaceId: string | null;
  places: ReturnType<typeof useFolderPlaces>;
  newFolderName?: string;
  onClose: () => void;
  onPick: (folder: PickedFolder) => void;
}) {
  const [place, setPlace] = useState<Place | null>(null);
  const { places } = props;
  const fromComputer = async () => {
    const picked = await pickDirectory({ title: t("folders.choose_on_computer") });
    if (typeof picked === "string" && picked) props.onPick(computerFolder(picked));
  };
  return <Dialog open onOpenChange={(open) => { if (!open) props.onClose(); }}>
    <DialogContent className="gap-6 rounded-3xl p-7 sm:max-w-lg sm:p-8">
      <DialogHeader>
        <DialogTitle className="text-2xl font-semibold tracking-tight">{t("project_folders.choose_title")}</DialogTitle>
        <DialogDescription>{t("project_folders.choose_description")}</DialogDescription>
      </DialogHeader>
      {place ? <PlaceBrowser client={props.client} workspaceId={props.workspaceId} place={place} newFolderName={props.newFolderName}
        onBack={() => setPlace(null)} onCancel={props.onClose} onPick={props.onPick} />
        : <>
          {places.loading ? <div className="flex justify-center p-6 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>
            : <div className="divide-y divide-border overflow-hidden rounded-xl border border-border">
              {places.legalStorage && <PlaceRow icon={<FolderIcon className="size-6" />} name={t("files.legalwork_storage")} detail={t("project_folders.legal_storage_hint")} onClick={() => setPlace({ kind: "legal-storage" })} />}
              {places.sources.map((source) => <PlaceRow key={`${source.sourceWorkspaceId}:${source.connectionId}`} icon={<FolderLocationIcon kind="storage" className="size-5 text-muted-foreground" />}
                name={source.name} detail={t("project_folders.cloud_hint")} onClick={() => setPlace({ kind: "cloud", source })} />)}
              {places.computer && <PlaceRow icon={<Laptop className="size-5 text-muted-foreground" />} name={t("folders.choose_on_computer")} detail={t("folders.on_computer_hint")} onClick={() => void fromComputer()} />}
            </div>}
          <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
            <Button type="button" variant="ghost" onClick={props.onClose}>{t("common.cancel")}</Button>
          </DialogFooter>
        </>}
    </DialogContent>
  </Dialog>;
}

function PlaceRow(props: { icon: ReactNode; name: string; detail: string; onClick: () => void }) {
  return <button type="button" onClick={props.onClick} className="flex min-h-14 w-full items-center gap-3 px-4 py-2 text-left hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none">
    <span className="flex size-6 shrink-0 items-center justify-center">{props.icon}</span>
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium">{props.name}</span>
      <span className="block truncate text-xs text-muted-foreground">{props.detail}</span>
    </span>
    <ChevronRight className="size-4 shrink-0 text-muted-foreground/60" />
  </button>;
}

/** One place, browsed down to the folder to use; in Legal storage a new folder can be made where you are. */
function PlaceBrowser(props: {
  client: LegalworkServerClient;
  workspaceId: string | null;
  place: Place;
  newFolderName?: string;
  onBack: () => void;
  onCancel: () => void;
  onPick: (folder: PickedFolder) => void;
}) {
  const { place } = props;
  const legal = place.kind === "legal-storage";
  const storageId = place.kind === "cloud" ? place.source.connectionId : LEGAL_STORAGE;
  const storageWorkspace = place.kind === "cloud" ? place.source.sourceWorkspaceId : props.workspaceId ?? "";
  const rootName = place.kind === "cloud" ? place.source.name : t("files.legalwork_storage");
  const [trail, setTrail] = useState<FolderCrumb[]>([]);
  const [naming, setNaming] = useState<string | null>(null);
  const listing = useStorageFolder(props.client, storageWorkspace, storageId, trail.at(-1)?.path ?? "");
  const here = listing.data?.pages[0]?.folder;
  const open = trail.at(-1);
  // Legal storage's top is no folder; a folder seen by name only takes nothing.
  const listed = Boolean(listing.data && !here?.limited);
  const canName = legal && listed && (!open || Boolean(open.id));
  const usable = naming !== null ? validFolderName(naming) : listed && (legal ? Boolean(open?.id) : true);
  const parents = [rootName, ...trail.slice(0, -1).map((crumb) => crumb.name)].join(" › ");
  const use = () => {
    if (naming !== null) {
      props.onPick({ input: { kind: "legal-storage-new", parentId: open?.id ?? null, name: naming.trim() }, kind: "legal-storage", name: naming.trim(), location: [rootName, ...trail.map((crumb) => crumb.name)].join(" › "), records: here?.records });
    } else if (place.kind === "cloud") {
      props.onPick({ input: { kind: "cloud", connectionId: place.source.connectionId, path: open?.path ?? "" }, kind: "cloud", name: open?.name ?? rootName, location: open ? parents : t("project_folders.cloud_hint") });
    } else if (open?.id) {
      props.onPick({ input: { kind: "legal-storage", folderId: open.id }, kind: "legal-storage", name: open.name, location: parents, records: here?.records });
    }
  };
  return <>
    <StorageFolderPicker client={props.client} workspaceId={storageWorkspace} storageId={storageId} name={rootName} trail={trail}
      onChange={(next) => { setTrail(next); setNaming(null); }} onLeave={props.onBack}
      action={canName && naming === null ? <Button type="button" variant="ghost" size="sm" className="shrink-0 text-muted-foreground" onClick={() => setNaming(props.newFolderName ? folderNameFor(props.newFolderName) : "")}>
        <FolderPlus />{t("project_folders.new_folder_here")}
      </Button> : null}>
      {naming !== null && <div className="mb-1 flex items-center gap-3 rounded-lg bg-muted px-3 py-1.5">
        <FolderPlus className="size-5 shrink-0 text-muted-foreground" />
        <Input autoFocus value={naming} maxLength={120} aria-label={t("folders.new_folder_name")} placeholder={t("folders.new_folder_name")}
          aria-invalid={Boolean(naming) && !validFolderName(naming)} className="h-8 bg-background" onChange={(event) => setNaming(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && usable) { event.preventDefault(); use(); } }} />
        <Button type="button" variant="ghost" size="icon-sm" aria-label={t("common.cancel")} onClick={() => setNaming(null)}><X /></Button>
      </div>}
    </StorageFolderPicker>
    {naming !== null && naming && !validFolderName(naming) && <p role="alert" className="text-sm text-destructive">{t("storage.invalid_name")}</p>}
    <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
      <Button type="button" variant="ghost" onClick={props.onCancel}>{t("common.cancel")}</Button>
      <Button type="button" disabled={!usable} onClick={use}>{t(naming !== null ? "project_folders.use_new_folder" : "folders.use_folder")}</Button>
    </DialogFooter>
  </>;
}
