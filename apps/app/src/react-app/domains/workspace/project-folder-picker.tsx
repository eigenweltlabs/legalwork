import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Eye, FolderPlus, Laptop, Loader2, X } from "lucide-react";
import type { StorageFolder, StorageRoot } from "@legalwork/types/file-storage";
import { SHARED_FOLDER_CONNECTION, type ProjectFolder, type ProjectFolderInput, type ProjectFolderStatus } from "@legalwork/types/workspace";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { pickDirectory } from "@/app/lib/desktop";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { t } from "@/i18n";
import { StorageFolderPicker, useStorageFolder, type FolderCrumb } from "../files/storage-folder-picker";
import { DriveMark, LegalStorageMark, driveHint, driveName } from "../files/drive-mark";
import { FolderLocationIcon, folderLogo } from "./connect-folder-menu";
import { useRemoteFolderSources, type FolderSource } from "./remote-folder-picker";
import { STORAGE_CHANGED_EVENT } from "../settings/pages/storage-providers";

/** Legal storage's id among the storages of this computer. */
export const LEGAL_STORAGE = "firm";

/** A folder chosen for a project, before it is connected. */
export type PickedFolder = {
  input: ProjectFolderInput;
  selection?: { storageId:string; path:string };
  kind: ProjectFolder["kind"];
  name: string;
  /** Where it is, for people: the folders it is in. */
  location: string;
  /** Legal storage: the matter and client the folder, or the folders above it, name. */
  records?: NonNullable<StorageFolder["records"]>;
  /** Legal storage: the user may only view it, so the assistant only reads it. */
  readOnly?: boolean;
  /** Legal storage: the folder's path there, as the storage tools reach it. */
  storagePath?: string;
  /** Connected storage: its provider, for its logo. */
  provider?: string;
  /** Made in the folder dialog, in Legal storage or on a drive here: where, to link it to a matter. */
  made?: { storageId: string; path: string };
};

/** A folder name every file system takes. */
export const validFolderName = (name: string) => Boolean(name.trim()) && !/[/\\:*?"<>|\x00-\x1f\x7f]/.test(name) && !/^\.+$/.test(name.trim()) && !/[. ]$/.test(name);

/** A name made valid for a folder (a matter's, say): what no file system takes becomes a space; empty when nothing is left. */
export const folderNameFrom = (name: string) => {
  const cleaned = name.replace(/[/\\:*?"<>|\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 120).trim();
  return validFolderName(cleaned) ? cleaned : "";
};

/** Whether something goes into a Legal storage folder of this permission. */
export const canAddTo = (permission: StorageFolder["permission"]) => permission === "editor" || permission === "manager";

/** Where a folder on this computer is: its name and the folder it is in. */
export function computerFolder(path: string): PickedFolder {
  const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  const location = path.replace(/[\\/]+$/, "").slice(0, -name.length).replace(/[\\/]+$/, "");
  return { input: { kind: "local", path }, kind: "local", name, location: location || path };
}

/** A cloud folder's provider (google-drive…), from its connector reference, for its logo. */
export const folderProvider = (folder: Pick<ProjectFolder, "remote">) => folder.remote?.folder.namespace?.split(":")[0];

/** A project folder's mark: Legal storage's, its storage's or drive's logo, a cloud folder, or a folder on this computer. */
export function FolderKindIcon({ kind, drive, provider, className }: { kind: ProjectFolder["kind"]; drive?: StorageRoot; provider?: string; className?: string }) {
  if (kind === "legal-storage") return <LegalStorageMark className={className} />;
  // A folder in a sync app's folder or on a network drive here: that location's logo.
  if (drive) return <DriveMark root={drive} />;
  // A folder in connected storage: the provider's logo, as Files shows that storage.
  if (kind === "cloud" && folderLogo({ provider })) return <DriveMark root={{ id: "", name: "", kind: "linked", writable: false, provider }} />;
  if (kind === "cloud") return <FolderIcon className={className} cloud />;
  return <span className="relative flex shrink-0">
    <FolderIcon className={className} />
    <Laptop aria-hidden className="absolute -bottom-0.5 -right-1 size-3 rounded-sm bg-background p-px text-muted-foreground" />
  </span>;
}

/** The network drive or sync app's folder here (Nextcloud, iCloud Drive…) a folder on this computer is in, the innermost. */
export function driveOf(drives: StorageRoot[], path: string | undefined): StorageRoot | undefined {
  const inside = (root: string) => path === root || Boolean(path?.startsWith(/[\\/]$/.test(root) ? root : `${root}${root.includes("\\") ? "\\" : "/"}`));
  return path ? drives.filter((drive) => drive.localPath && inside(drive.localPath)).sort((a, b) => (b.localPath?.length ?? 0) - (a.localPath?.length ?? 0))[0] : undefined;
}

/**
 * Whether a project's folder is only on this computer: not in LegalStorage or
 * connected storage, nor in a sync app's folder or on a network drive, which
 * share it already. Only such a folder is copied into LegalStorage to share it.
 * Not claimed while this computer's drives are not known yet (`undefined`),
 * nor for a shared folder: only a folder on a drive or in a sync app is shared.
 */
export function onlyHere(drives: StorageRoot[] | undefined, folder: Pick<ProjectFolder, "kind" | "path" | "shared"> & { deviceOnly?: boolean }): boolean {
  if (folder.deviceOnly !== undefined) return folder.deviceOnly;
  return drives !== undefined && folder.kind === "local" && !folder.shared && !driveOf(drives, folder.path);
}

/** A colleague's folder on a network drive or in a sync app, shared as where it is: it opens where this computer has it. */
export function isDriveFolder(folder: Pick<ProjectFolder, "kind" | "remote">): boolean {
  return folder.kind === "cloud" && folder.remote?.connectionId === SHARED_FOLDER_CONNECTION;
}

/** The drive a project's folder is on: its own path's, or for a colleague's, where this computer has it or else its service's here. */
export function folderDrive(drives: StorageRoot[], folder: Pick<ProjectFolderStatus, "kind" | "path" | "localPath" | "remote" | "service">): StorageRoot | undefined {
  // One a sync app syncs on its own folder here (a tresor): that app's drive.
  if (folder.kind === "local") return driveOf(drives, folder.path) ?? (folder.service ? drives.find((drive) => drive.service === folder.service) : undefined);
  if (!isDriveFolder(folder)) return undefined;
  return driveOf(drives, folder.localPath) ?? drives.find((drive) => drive.service === folder.remote?.connectionName);
}

/**
 * Whether this computer has Legal storage (signed in to a firm that keeps
 * it), and the project through which its folders are browsed: the one given,
 * or any registered here (the assistant's always is) before the first project.
 */
export function useLegalStorage(client: LegalworkServerClient | null, workspaceId: string | null, enabled = true) {
  const any = useQuery({
    queryKey: ["any-local-workspace", client?.baseUrl],
    queryFn: async () => (await client!.listWorkspaces()).items.find((workspace) => workspace.workspaceType === "local")?.id ?? null,
    enabled: Boolean(enabled && client && !workspaceId),
  });
  const browseWorkspace = workspaceId ?? any.data ?? null;
  const roots = useQuery({ queryKey: ["files-roots", client?.baseUrl, browseWorkspace], queryFn: () => client!.storageRoots(browseWorkspace!), enabled: Boolean(enabled && client && browseWorkspace) });
  return {
    roots: roots.data?.roots ?? [],
    available: Boolean(roots.data?.roots.some((root) => root.id === LEGAL_STORAGE)),
    /** Network drives and sync apps' folders here (Nextcloud, iCloud Drive…), found or added as drive connections, browsed like a storage. */
    drives: (roots.data?.roots ?? []).filter((root) => (root.kind === "disk" || root.kind === "drive") && root.localPath),
    workspaceId: browseWorkspace, loading: any.isLoading || roots.isLoading,
  };
}

/** Where a project's folders can come from here: Legal storage, network drives and sync folders, connected cloud storages, this computer. */
export function useFolderPlaces(client: LegalworkServerClient | null, workspaceId: string | null, enabled = true) {
  const legal = useLegalStorage(client, workspaceId, enabled);
  const sources = useRemoteFolderSources(client, enabled);
  return {
    roots: legal.roots,
    legalStorage: legal.available,
    drives: legal.drives,
    /** The project Legal storage is browsed through. */
    workspaceId: legal.workspaceId,
    sources: sources.data?.sources ?? [],
    computer: isDesktopRuntime(),
    loading: legal.loading || sources.isLoading,
  };
}

/**
 * Choosing a folder for a project: a dialog with Legal storage, the
 * connected cloud storages and this computer, or straight away the computer's
 * own window when there is nothing else.
 */
export function useFolderPicker(props: { client: LegalworkServerClient | null; workspaceId: string | null; enabled?: boolean; onPick: (folder: PickedFolder) => void }) {
  const places = useFolderPlaces(props.client, props.workspaceId, props.enabled);
  const [open, setOpen] = useState(false);
  // A name to make a new folder of: the dialog starts naming it in the place the user opens.
  const [newFolder, setNewFolder] = useState<string | undefined>();
  const choose = async (folderName?: string) => {
    setNewFolder(folderName);
    if (places.loading || places.legalStorage || places.drives.length || places.sources.length) { setOpen(true); return; }
    const picked = await pickDirectory({ title: t("folders.choose_on_computer") });
    if (typeof picked === "string" && picked) props.onPick(computerFolder(picked));
  };
  const dialog = open && props.client ? <FolderPickerDialog client={props.client} places={places} newFolder={newFolder}
    onClose={() => setOpen(false)} onPick={(folder) => { setOpen(false); props.onPick(folder); }} /> : null;
  return { choose, dialog, places, available: places.legalStorage || places.drives.length > 0 || places.sources.length > 0 || places.computer };
}

type Place = { kind: "legal-storage" } | { kind: "drive"; root: StorageRoot } | { kind: "cloud"; source: FolderSource };

export type FolderBrowserPlace = { storageId: string; workspaceId: string; name: string };
function browserPlace(place: Place, workspaceId: string | null): FolderBrowserPlace {
  if (place.kind === "cloud") return { storageId: place.source.connectionId, workspaceId: place.source.sourceWorkspaceId, name: place.source.name };
  if (place.kind === "drive") return { storageId: place.root.id, workspaceId: workspaceId ?? "", name: driveName(place.root) };
  return { storageId: LEGAL_STORAGE, workspaceId: workspaceId ?? "", name: t("files.legalwork_storage") };
}

export function FolderPickerDialog(props: {
  client: LegalworkServerClient;
  places: ReturnType<typeof useFolderPlaces>;
  newFolder?: string;
  /** Filing starts in a suggested place, with the same storage chooser one level above it. */
  initialStorageId?: string;
  browser?: (place: FolderBrowserPlace, leave: () => void) => ReactNode;
  content?: ReactNode;
  chooserError?: string;
  onClose: () => void;
  onPick: (folder: PickedFolder) => void;
}) {
  const [place, setPlace] = useState<Place | null | undefined>();
  const { places } = props;
  const leave = () => setPlace(null);
  const initial = props.initialStorageId;
  const source = places.sources.find(item => item.connectionId === initial);
  const root = places.roots.find(item => item.id === initial);
  const location = place ? browserPlace(place, places.workspaceId) : place === undefined && initial ? {
    storageId: initial, workspaceId: source?.sourceWorkspaceId ?? places.workspaceId ?? "",
    name: root?.name ?? source?.name ?? (initial === LEGAL_STORAGE ? t("files.legalwork_storage") : initial),
  } : null;
  // The rows clicked leave the page as the view changes: focus goes to the first control of the new view.
  const body = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    if (moved.current) body.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
    moved.current = true;
  }, [place]);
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
      <div ref={body} className="contents">
        {props.content ?? (location && props.browser ? props.browser(location, leave)
          : place ? <PlaceBrowser client={props.client} workspaceId={places.workspaceId} place={place} newFolder={props.newFolder}
          onBack={leave} onCancel={props.onClose} onPick={props.onPick} />
          : <>
            {places.loading ? <div className="flex justify-center p-6 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>
              : <div className="divide-y divide-border overflow-hidden rounded-xl border border-border">
                {places.legalStorage && <PlaceRow icon={<LegalStorageMark />} name={t("files.legalwork_storage")} detail={t("project_folders.legal_storage_hint")} onClick={() => setPlace({ kind: "legal-storage" })} />}
                {places.drives.map((root) => <PlaceRow key={root.id} icon={<DriveMark root={root} />} name={driveName(root)} detail={driveHint(root)} onClick={() => setPlace({ kind: "drive", root })} />)}
                {places.sources.map((source) => <PlaceRow key={`${source.sourceWorkspaceId}:${source.connectionId}`} icon={<FolderLocationIcon kind="storage" brand={{ provider: source.provider }} className="size-5 text-muted-foreground" />}
                  name={source.name} detail={t("project_folders.cloud_hint")} onClick={() => setPlace({ kind: "cloud", source })} />)}
                {places.computer && <PlaceRow icon={<Laptop className="size-5 text-muted-foreground" />} name={t("folders.choose_on_computer")} detail={t("folders.on_computer_hint")} onClick={() => void fromComputer()} />}
              </div>}
            {props.chooserError && <p role="alert" className="text-sm text-destructive">{props.chooserError}</p>}
            <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
              <Button type="button" variant="ghost" onClick={props.onClose}>{t("common.cancel")}</Button>
            </DialogFooter>
          </>)}
      </div>
    </DialogContent>
  </Dialog>;
}

export function FolderNameInput(props: {
  value: string; invalid: boolean; busy: boolean; hint: string; onName: (name: string) => void;
  onSubmit: () => void; onCancel?: () => void; children?: ReactNode;
}) {
  return <form className="mb-1 flex items-center gap-2 rounded-lg bg-muted px-3 py-1.5" onSubmit={(event) => {
    event.preventDefault(); event.stopPropagation(); props.onSubmit();
  }}>
    <FolderPlus className="size-5 shrink-0 text-muted-foreground" />
    <Input autoFocus value={props.value} maxLength={120} disabled={props.busy} aria-label={t("folders.new_folder_name")} placeholder={t("folders.new_folder_name")}
      aria-invalid={props.invalid} aria-describedby={props.invalid ? props.hint : undefined} className="h-8 bg-background" onChange={(event) => props.onName(event.target.value)} />
    {props.children}
    {props.onCancel && <Button type="button" variant="ghost" size="icon-sm" aria-label={t("common.cancel")} disabled={props.busy} onClick={props.onCancel}><X /></Button>}
  </form>;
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

/**
 * One place, browsed to the folder to use (never a storage's top): the one
 * selected, else the one open. New folder makes a folder where the user may
 * add folders and selects it; opening it makes the next one in it. In Legal
 * storage a folder they may only view can be used, read only.
 */
function PlaceBrowser(props: {
  client: LegalworkServerClient;
  workspaceId: string | null;
  place: Place;
  newFolder?: string;
  onBack: () => void;
  onCancel: () => void;
  onPick: (folder: PickedFolder) => void;
}) {
  const { place } = props;
  const legal = place.kind === "legal-storage";
  const { storageId, workspaceId: storageWorkspace, name: rootName } = browserPlace(place, props.workspaceId);
  const [trail, setTrail] = useState<FolderCrumb[]>([]);
  const [selected, setSelected] = useState<FolderCrumb | null>(null);
  const [naming, setNaming] = useState<string | null>(props.newFolder ?? null);
  // The folders made here, by path.
  const madeFolders = useRef(new Set<string>());
  const [creating, setCreating] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [offer, setOffer] = useState<PickedFolder | null>(null);
  const hint = useId();
  const listing = useStorageFolder(props.client, storageWorkspace, storageId, trail.at(-1)?.path ?? "");
  const here = listing.data?.pages[0]?.folder;
  const open = trail.at(-1);
  // What Use takes: the folder selected (its listing says what the user may do there), else the one open.
  const target = selected ? [...trail, selected] : trail;
  const chosen = target.at(-1);
  const chosenListing = useStorageFolder(props.client, storageWorkspace, storageId, chosen?.path ?? "");
  const info = chosenListing.data?.pages[0]?.folder;
  // A folder seen by name only takes nothing; at Legal storage's top, anyone makes folders.
  const listed = Boolean(listing.data && !here?.limited);
  const canName = listed && (!legal || !open || (Boolean(open.id) && canAddTo(here?.permission)));
  const usable = naming === null && Boolean(chosenListing.data && !info?.limited) && Boolean(chosen) && (!legal || Boolean(chosen?.id));
  const readOnly = legal && Boolean(chosen) && info?.permission === "viewer";
  const parents = [rootName, ...target.slice(0, -1).map((crumb) => crumb.name)].join(" › ");
  const invalid = Boolean(naming) && naming !== null && !validFolderName(naming);
  const go = (next: FolderCrumb[]) => { setTrail(next); setSelected(null); setNaming(null); setFailed(null); };
  const create = async () => {
    const name = naming?.trim().normalize("NFC") ?? "";
    if (creating || !validFolderName(name)) return;
    const parent = open?.path ?? "";
    setCreating(true);
    setFailed(null);
    try {
      await props.client.createStorageFolder(storageWorkspace, storageId, parent ? `${parent}/${name}` : name);
      const entries = ((await listing.refetch()).data?.pages ?? []).flatMap((page) => page.entries);
      const made = entries.find((entry) => entry.kind === "folder" && entry.name.normalize("NFC") === name);
      // The new folder is selected: Use takes it, opening it makes the next one in it.
      if (made) madeFolders.current.add(made.path);
      setSelected(made ? { path: made.path, name: made.name, id: made.id } : null);
      setNaming(null);
    } catch (error) {
      setFailed(error instanceof Error ? error.message : t("storage.failed"));
    } finally {
      setCreating(false);
    }
  };
  const use = () => {
    if (!usable) return;
    if (place.kind === "drive" && chosen && place.root.localPath) {
      // A folder on this computer, where the drive or sync app keeps it. One a link in the drive leads elsewhere
      // is where it really is: a synced tresor's own folder, not Tresorit Drive's online copy.
      const separator = place.root.localPath.includes("\\") ? "\\" : "/";
      const root = place.root.localPath.replace(/[\\/]+$/, "");
      const elsewhere = info?.localPath && info.localPath !== root && !info.localPath.startsWith(root + separator) ? info.localPath : undefined;
      const folder = { ...computerFolder(elsewhere ?? [root, ...chosen.path.split("/")].join(separator)), name: chosen.name, location: parents, selection: {storageId,path:chosen.path},
        ...(madeFolders.current.has(chosen.path) ? { made: { storageId: place.root.id, path: chosen.path } } : {}) };
      // A drive found here, not added yet: offered for every project first.
      if (place.root.kind === "disk") setOffer(folder);
      else props.onPick(folder);
    } else if (place.kind === "cloud" && chosen) {
      props.onPick({ selection:{storageId:place.source.connectionId,path:chosen.path}, input: { kind: "cloud", connectionId: place.source.connectionId, path: chosen.path }, kind: "cloud", name: chosen.name, location: parents, provider: place.source.provider });
    } else if (chosen?.id) {
      props.onPick({ selection:{storageId,path:chosen.path}, input: { kind: "legal-storage", folderId: chosen.id }, kind: "legal-storage", name: chosen.name, location: parents, records: info?.records, storagePath: chosen.path, ...(readOnly ? { readOnly } : {}),
        ...(madeFolders.current.has(chosen.path) ? { made: { storageId: LEGAL_STORAGE, path: chosen.path } } : {}) });
    }
  };
  if (offer && place.kind === "drive") return <AddDrive client={props.client} workspaceId={storageWorkspace} root={place.root} onDone={() => props.onPick(offer)} onBack={() => setOffer(null)} />;
  return <>
    <StorageFolderPicker client={props.client} workspaceId={storageWorkspace} storageId={storageId} name={rootName} trail={trail}
      onChange={go} onLeave={props.onBack} selected={selected?.path} onSelect={(folder) => setSelected(selected?.path === folder.path ? null : folder)}
      action={canName && naming === null ? <Button type="button" variant="ghost" size="sm" className="shrink-0 text-muted-foreground" onClick={() => { setNaming(""); setFailed(null); }}>
        <FolderPlus />{t("files.new_folder")}
      </Button> : null}>
      {naming !== null && <FolderNameInput value={naming} invalid={invalid} busy={creating} hint={hint} onSubmit={() => void create()}
        onName={value => { setNaming(value); setFailed(null); }} onCancel={() => { setNaming(null); setFailed(null); }}>
        <Button type="submit" size="sm" disabled={creating || !validFolderName(naming)} aria-busy={creating}>{creating ? <Loader2 className="animate-spin" /> : null}{t("files.create")}</Button>
      </FolderNameInput>}
    </StorageFolderPicker>
    {invalid ? <p id={hint} role="alert" className="text-sm text-destructive">{t("storage.invalid_name")}</p>
      : failed ? <p role="alert" className="text-sm text-destructive">{failed}</p>
      : readOnly && naming === null ? <p className="flex items-center gap-2 rounded-xl bg-muted px-4 py-3 text-sm"><Eye aria-hidden className="size-4 shrink-0 text-muted-foreground" />{t("project_folders.view_only_hint")}</p> : null}
    <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
      <Button type="button" variant="ghost" onClick={props.onCancel}>{t("common.cancel")}</Button>
      <Button type="button" disabled={!usable} onClick={use} className="max-w-64"><span className="truncate">{selected ? t("folders.use_named", { name: selected.name }) : t("folders.use_folder")}</span></Button>
    </DialogFooter>
  </>;
}

/**
 * A folder chosen on a drive found here (S:, Tresorit…): the drive can be
 * added as a connection, so it shows in Files and Memory Drive and agents in
 * every project use it. Either way the folder is used.
 */
export function AddDrive(props: { client: LegalworkServerClient; workspaceId: string; root: StorageRoot; onDone: () => void; onBack: () => void }) {
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const name = driveName(props.root);
  const add = async () => {
    setAdding(true);
    setFailed(null);
    try {
      await props.client.saveStorageConnection(props.workspaceId, { name, config: { kind: "drive", place: { kind: "local", path: props.root.localPath ?? "" } }, readOnly: false, enabled: true, secrets: {} });
      await Promise.all([queryClient.invalidateQueries({ queryKey: ["files-roots"] }), queryClient.invalidateQueries({ queryKey: ["storage-roots"] }), queryClient.invalidateQueries({ queryKey: ["storage-connections"] })]);
      window.dispatchEvent(new Event(STORAGE_CHANGED_EVENT));
      props.onDone();
    } catch (error) {
      setFailed(error instanceof Error ? error.message : t("storage.failed"));
      setAdding(false);
    }
  };
  return <>
    <div className="flex items-start gap-3 rounded-xl border border-border px-4 py-3">
      <span className="flex size-6 shrink-0 items-center justify-center"><DriveMark root={props.root} /></span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{t("project_folders.add_drive_title", { name })}</span>
        <span className="block text-sm text-muted-foreground">{t("project_folders.add_drive_body", { name })}</span>
      </span>
    </div>
    {failed ? <p role="alert" className="text-sm text-destructive">{failed}</p> : null}
    <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
      <Button type="button" variant="ghost" disabled={adding} onClick={props.onBack}>{t("common.back")}</Button>
      <Button type="button" variant="outline" disabled={adding} onClick={props.onDone}>{t("project_folders.add_drive_no")}</Button>
      <Button type="button" disabled={adding} aria-busy={adding} onClick={() => void add()}>{adding ? <Loader2 className="animate-spin" /> : null}{t("project_folders.add_drive_yes", { name })}</Button>
    </DialogFooter>
  </>;
}
