import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Laptop, Loader2 } from "lucide-react";
import type { FolderLocation, StorageFolder, StorageRoot } from "@legalwork/types/file-storage";
import { SHARED_FOLDER_CONNECTION, type ProjectFolder, type ProjectFolderInput, type ProjectFolderStatus } from "@legalwork/types/workspace";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { pickDirectory } from "@/app/lib/desktop";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { t } from "@/i18n";
import { FolderBrowser, type BrowserChoice, type FolderCheck, type FolderFiling } from "../files/folder-browser";
import { folderCrumbs, folderError, validFolderName } from "../files/folder-plan";
export { validFolderName } from "../files/folder-plan";
import { PlaceRow, useAddDrive } from "../files/storage-folder-picker";
import { DriveMark, LegalStorageMark, driveHint, driveName } from "../files/drive-mark";
import { FolderLocationIcon, folderLogo } from "./connect-folder-menu";
import { useRemoteFolderSources, type FolderSource } from "./remote-folder-picker";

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
export function useFolderPicker(props: { client: LegalworkServerClient | null; workspaceId: string | null; enabled?: boolean; linked?: FolderCheck; onPlan?: (plan: PlannedProjectFolder) => void; onPick: (folder: PickedFolder) => void }) {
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
  const dialog = open && props.client ? <FolderPickerDialog client={props.client} places={places} newFolder={newFolder} linked={props.linked}
    onPlan={props.onPlan && (plan => { setOpen(false); props.onPlan?.(plan); })}
    onClose={() => setOpen(false)} onPick={(folder) => { setOpen(false); props.onPick(folder); }} /> : null;
  return { choose, dialog, places, available: places.legalStorage || places.drives.length > 0 || places.sources.length > 0 || places.computer };
}

export type Place = { kind: "legal-storage" } | { kind: "drive"; root: StorageRoot } | { kind: "cloud"; source: FolderSource };

export function folderPlaces(places: ReturnType<typeof useFolderPlaces>) {
  const sources: Place[] = [];
  if (places.legalStorage) sources.push({ kind: "legal-storage" });
  for (const root of places.drives) sources.push({ kind: "drive", root });
  for (const source of places.sources) sources.push({ kind: "cloud", source });
  return sources;
}

export type FolderBrowserPlace = { storageId: string; workspaceId: string; name: string };
export function browserPlace(place: Place, workspaceId: string | null): FolderBrowserPlace {
  if (place.kind === "cloud") return { storageId: place.source.connectionId, workspaceId: place.source.sourceWorkspaceId, name: place.source.name };
  if (place.kind === "drive") return { storageId: place.root.id, workspaceId: workspaceId ?? "", name: driveName(place.root) };
  return { storageId: LEGAL_STORAGE, workspaceId: workspaceId ?? "", name: t("files.legalwork_storage") };
}

/** A proposed project folder. Only the final confirmation may create it. */
export type PlannedProjectFolder = Pick<PickedFolder, "name" | "location" | "kind"> & {
  workspaceId: string;
  destination: FolderLocation;
  /** New folders above this one. */
  fresh?: number;
  resolve: (folder: BrowserChoice["folder"]) => PickedFolder;
};

export function plannedAt(place: Place, location: FolderBrowserPlace, name: string, path: string, fresh = 0): PlannedProjectFolder {
  return {
    name, fresh, location: [location.name, ...folderCrumbs(path).slice(0, -1).map(crumb => crumb.name)].join(" › "),
    kind: place.kind === "drive" ? "local" : place.kind, workspaceId: location.workspaceId,
    destination: { storageId: location.storageId, path },
    resolve: folder => pickedAt(place, location, { folder, made: true }),
  };
}

export function pickedAt(place: Place, location: FolderBrowserPlace, { folder, info, made }: BrowserChoice): PickedFolder {
  const selection = { storageId: location.storageId, path: folder.path };
  const parents = [location.name, ...folderCrumbs(folder.path).slice(0, -1).map(crumb => crumb.name)].join(" › ");
  const common = { selection, name: folder.name, location: parents, ...(made && { made: selection }) };
  if (place.kind === "drive" && place.root.localPath) {
    const separator = place.root.localPath.includes("\\") ? "\\" : "/";
    const path = [place.root.localPath.replace(/[\\/]+$/, ""), ...folder.path.split("/")].join(separator);
    const picked = { ...computerFolder(info?.localPath ?? path), ...common };
    return picked;
  } else if (place.kind === "cloud") {
    return { ...common, input: { kind: "cloud", connectionId: location.storageId, path: folder.path }, kind: "cloud", provider: place.source.provider };
  } else if (place.kind === "legal-storage" && folder.id) {
    return { ...common, input: { kind: "legal-storage", folderId: folder.id }, kind: "legal-storage",
      records: info?.records, storagePath: folder.path, ...(info?.permission === "viewer" && { readOnly: true }) };
  }
  throw new Error(t("filing.unavailable"));
}

export function FolderPlaces({ places, onPlace, onComputer }: {
  places: ReturnType<typeof useFolderPlaces>;
  onPlace: (place: Place) => void;
  onComputer: () => void;
}) {
  return places.loading ? <div className="flex justify-center p-6 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>
    : <div className="divide-y divide-border overflow-hidden rounded-xl border border-border">
      {places.legalStorage && <PlaceRow icon={<LegalStorageMark />} name={t("files.legalwork_storage")} detail={t("project_folders.legal_storage_hint")} onClick={() => onPlace({ kind: "legal-storage" })} />}
      {places.drives.map((root) => <PlaceRow key={root.id} icon={<DriveMark root={root} />} name={driveName(root)} detail={driveHint(root)} onClick={() => onPlace({ kind: "drive", root })} />)}
      {places.sources.map((source) => <PlaceRow key={`${source.sourceWorkspaceId}:${source.connectionId}`} icon={<FolderLocationIcon kind="storage" brand={{ provider: source.provider }} className="size-5 text-muted-foreground" />}
        name={source.name} detail={t("project_folders.cloud_hint")} onClick={() => onPlace({ kind: "cloud", source })} />)}
      {places.computer && <PlaceRow icon={<Laptop className="size-5 text-muted-foreground" />} name={t("folders.choose_on_computer")} detail={t("folders.on_computer_hint")} onClick={() => onComputer()} />}
    </div>;
}

export function FolderPickerDialog(props: {
  title?: string;
  reconnect?: { busy: boolean; error: string };
  client: LegalworkServerClient;
  places: ReturnType<typeof useFolderPlaces>;
  newFolder?: string;
  onPlan?: (plan: PlannedProjectFolder) => void;
  /** Filing starts in a suggested place, with the same storage chooser one level above it. */
  filing?: FolderFiling;
  linked?: FolderCheck;
  content?: ReactNode;
  chooserError?: string;
  onClose: () => void;
  onPick: (folder: PickedFolder) => void;
}) {
  const [place, setPlace] = useState<Place | null | undefined>();
  const { places } = props;
  const [customName, setName] = useState<string | null | undefined>();
  const [creating, setCreating] = useState(false);
  const [offer, setOffer] = useState<PickedFolder>();
  const [pickError, setPickError] = useState("");
  const busy = creating || props.filing?.busy || props.reconnect?.busy;
  const leave = () => { props.filing?.clearError(); setPickError(""); setPlace(null); };
  const [resetCount, setResetCount] = useState(0);
  const draft = resetCount === 0 ? props.filing?.draft?.destination : undefined;
  const suggestion = draft ?? props.filing?.initial.location;
  const initial = suggestion?.storageId;
  const name = customName !== undefined ? customName : (suggestion ? folderCrumbs(suggestion.path).at(-1)?.name : props.newFolder) ?? null;
  const reset = () => {
    props.filing?.clearError();
    props.filing?.retry();
    setPlace(undefined);
    setName(undefined);
    setResetCount(value => value + 1);
  };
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
    setPickError("");
    try {
      const picked = await pickDirectory({ title: t("folders.choose_on_computer") });
      if (typeof picked === "string" && picked) props.onPick(computerFolder(picked));
    } catch (cause) { setPickError(folderError(cause)); }
  };
  const pick = (choice: BrowserChoice) => {
    if (!place || !location) return;
    if (place.kind === "legal-storage" && !choice.folder.id) { setPickError(t("filing.unavailable")); return; }
    setPickError("");
    const picked = pickedAt(place, location, choice);
    if (!props.reconnect && !props.onPlan && place.kind === "drive" && place.root.kind === "disk") setOffer(picked);
    else props.onPick(picked);
  };
  const defer = props.onPlan && place && location ? (name: string, path: string) =>
    props.onPlan?.(plannedAt(place, location, name, path)) : undefined;
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) props.onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-3rem)] gap-5 overflow-y-auto rounded-3xl p-7 sm:max-w-lg sm:p-8" showCloseButton={!busy}>
      <DialogHeader>
        <DialogTitle className="text-2xl font-semibold tracking-tight">{props.title ?? t("project_folders.choose_title")}</DialogTitle>
        <DialogDescription>{props.reconnect ? t("filing.reconnect_hint") : t("project_folders.choose_description")}</DialogDescription>
        {props.reconnect?.error && <p role="alert" className="text-sm text-destructive">{props.reconnect.error}</p>}
      </DialogHeader>
      {pickError && <p role="alert" className="text-sm text-destructive">{pickError}</p>}
      <div inert={props.reconnect?.busy} ref={body} className="contents">
        {props.content ?? (offer && place?.kind === "drive" && location ?
          <AddDrive client={props.client} workspaceId={location.workspaceId} root={place.root} onDone={() => props.onPick(offer)} onBack={() => setOffer(undefined)} />
          : location ? <FolderBrowser key={JSON.stringify([location.storageId, location.workspaceId, resetCount, suggestion])}
            client={props.client} workspaceId={location.workspaceId} storageId={location.storageId} rootName={location.name}
            writable={!props.reconnect && places.roots.find(item => item.id === location.storageId)?.writable}
            startPath={place === undefined ? suggestion?.path.split("/").slice(0, -1).join("/") : undefined}
            name={name} onName={setName} filing={props.filing} linked={props.linked}
            onReset={suggestion ? reset : undefined} onBusy={setCreating} onLeave={leave} onClose={props.onClose} onPick={pick} onPlan={defer} />
          : <>
            <FolderPlaces places={places} onPlace={next => { setPickError(""); setPlace(next); }} onComputer={fromComputer} />
            {suggestion && <Button type="button" variant="ghost" onClick={reset}>{t("filing.reset")}</Button>}
            {props.chooserError && <p role="alert" className="text-sm text-destructive">{props.chooserError}</p>}
            <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
              <Button type="button" variant="ghost" onClick={props.onClose}>{t("common.cancel")}</Button>
            </DialogFooter>
          </>)}
      </div>
    </DialogContent>
  </Dialog>;
}

/**
 * A folder chosen on a drive found here (S:, Tresorit…): the drive can be
 * added as a connection, so it shows in Files and Memory Drive and agents in
 * every project use it. Either way the folder is used.
 */
export function AddDrive(props: { client: LegalworkServerClient; workspaceId: string; root: StorageRoot; onDone: () => void; onBack: () => void }) {
  const { mutate, isPending: adding, error } = useAddDrive(props.client, props.workspaceId);
  const name = driveName(props.root);
  return <>
    <div className="flex items-start gap-3 rounded-xl border border-border px-4 py-3">
      <span className="flex size-6 shrink-0 items-center justify-center"><DriveMark root={props.root} /></span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{t("project_folders.add_drive_title", { name })}</span>
        <span className="block text-sm text-muted-foreground">{t("project_folders.add_drive_body", { name })}</span>
      </span>
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error.message || t("storage.failed")}</p>}
    <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
      <Button type="button" variant="ghost" disabled={adding} onClick={props.onBack}>{t("common.back")}</Button>
      <Button type="button" variant="outline" disabled={adding} onClick={props.onDone}>{t("project_folders.add_drive_no")}</Button>
      <Button type="button" disabled={adding} aria-busy={adding} onClick={() => mutate(props.root, { onSuccess: props.onDone })}>{adding ? <Loader2 className="animate-spin" /> : null}{t("project_folders.add_drive_yes", { name })}</Button>
    </DialogFooter>
  </>;
}
