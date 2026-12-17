import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUp, Check, Eye, Folder, Loader2, Pencil, X } from "lucide-react";
import type { FolderField } from "@legalwork/types/back-office";
import type { FolderLocation, RecordFolder } from "@legalwork/types/file-storage";
import { pickDirectory } from "@/app/lib/desktop";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { t } from "@/i18n";
import type { BackOfficeDirectory } from "../back-office/api";
import { RecordFolderPicker } from "../back-office/record-folder-picker";
import { useDebounced } from "../back-office/record-pages";
import { checkFolderPlan, folderCrumbs, folderError, type FilingDecision, type FolderTarget } from "../files/folder-plan";
import { StorageFolderPicker, useStorageFolder, type FolderCrumb } from "../files/storage-folder-picker";
import { recordName, type RecordChoice } from "./project-creation-record-picker";
import {
  browserPlace, computerFolder, driveOf, FolderKindIcon, FolderPlaces, LEGAL_STORAGE,
  type PickedFolder, type PlannedProjectFolder, type useFolderPlaces,
} from "./project-folder-picker";

type Places = ReturnType<typeof useFolderPlaces>;
type Existing = { selection: Extract<FilingDecision, { action: "attach" }>["selection"]; workspaceId: string; private?: boolean };
export type Filing = {
  mode: "create" | "existing" | "none";
  existing?: Existing;
  destination?: FolderLocation;
  workspaceId?: string;
};
export type ProjectMatter = RecordChoice & { client?: RecordChoice; filing: Filing; useMatterProject?: boolean };
export type ProjectFolderChoice = PickedFolder | PlannedProjectFolder;

export function clientIds(matter: ProjectMatter) {
  const values = matter.record.values.clients;
  return Array.isArray(values) ? values.filter((id): id is string => typeof id === "string") : [];
}

export function pathLabel(places: Places, location: FolderLocation) {
  const root = places.roots.find(item => item.id === location.storageId)?.name
    ?? places.sources.find(item => item.connectionId === location.storageId)?.name ?? location.storageId;
  return [root, ...folderCrumbs(location.path).map(crumb => crumb.name)].join(" / ");
}

export function folderKey(folder: ProjectFolderChoice) {
  if ("destination" in folder) return JSON.stringify([folder.destination.storageId, folder.destination.path]);
  const input = folder.input;
  if (input.kind === "legal-storage") return JSON.stringify(["firm", input.folderId]);
  if (input.kind === "cloud") return JSON.stringify([input.connectionId, input.path]);
  if (input.kind === "legal-storage-new") return JSON.stringify(["firm", input.parentId, input.name]);
  return JSON.stringify(["local", input.path]);
}

export function pickedFolder(folder: RecordFolder): PickedFolder {
  const visibility: { private?: true } = folder.private ? { private: true } : {};
  if (folder.kind === "local") return { ...computerFolder(folder.path), input: { kind: "local", path: folder.path, ...visibility } };
  if (folder.kind === "cloud") return {
    input: { kind: "cloud", connectionId: folder.connectionId, path: folder.path, ...visibility },
    kind: "cloud", name: folder.name, location: folder.path, readOnly: folder.readOnly,
  };
  return {
    input: { kind: "legal-storage", folderId: folder.folderId, ...visibility }, kind: "legal-storage", name: folder.name,
    location: [t("files.legalwork_storage"), ...folderCrumbs(folder.path).slice(0, -1).map(crumb => crumb.name)].join(" › "),
    storagePath: folder.path, records: folder.records, readOnly: folder.readOnly,
  };
}

/** A preview uses the same folder settings and collision check as Back Office, even for an unsaved matter. */
export function useProjectFiling(
  client: LegalworkServerClient | null, directory: BackOfficeDirectory | undefined, field: FolderField | undefined,
  places: Places, matter: ProjectMatter | undefined, projectName: string,
) {
  const ids = matter ? clientIds(matter) : [];
  const clientId = matter?.client?.record.id ?? (ids.length === 1 ? ids[0] : undefined);
  const missingClient = !clientId && Boolean(field?.requireClient || ids.length > 1);
  const filing = matter?.filing;
  const name = matter && recordName(matter.record);
  const workspaceId = filing?.workspaceId ?? places.workspaceId;
  const target: FolderTarget | undefined = field && directory?.directoryId && matter && name && !missingClient ? {
    recordId: matter.record.id, directoryId: directory.directoryId, expectedUserId: directory.permissions.userId,
    fieldId: field.id, clientId, projectName: projectName || name.slice(0, 120),
    ...((matter.fresh || matter.client?.fresh) && { draftMatter: {
      name, fileNumber: String(matter.record.values.fileNumber ?? ""),
      client: matter.client?.fresh ? { id: matter.client.record.id, name: recordName(matter.client.record) } : undefined,
    } }),
  } : undefined;
  const destination = filing?.destination;
  const key = JSON.stringify([target, destination]);
  const settled = useDebounced(key, 180);
  const shouldCheck = Boolean(client && target && workspaceId && filing?.mode === "create");
  const check = useQuery({
    queryKey: ["project-folder-preview", client?.baseUrl, workspaceId, target, destination],
    enabled: shouldCheck && key === settled, retry: false, gcTime: 0, staleTime: Infinity, networkMode: "always",
    queryFn: () => checkFolderPlan(client!, workspaceId!, target!, destination),
  });
  const checking = shouldCheck && (settled !== key || check.isFetching || check.isPending);
  const plan = !shouldCheck || checking ? undefined : check.data;
  const error = !shouldCheck ? "" : check.error ? folderError(check.error)
    : plan?.status === "file" ? t("filing.file_exists") : plan?.status === "limited" ? t("filing.folder_limited")
    : plan?.status === "unavailable" ? plan.error || t("filing.unavailable") : "";
  const ready = !filing || filing.mode === "none" || Boolean(target && workspaceId && (
    filing.mode === "existing" ? filing.existing : !error && !checking && plan?.status === "new" && plan.token
  ));
  return { target, plan, checking, error, ready, missingClient, workspaceId, retry: check.refetch };
}

type Preview = ReturnType<typeof useProjectFiling>;

function ExistingFolder({ client, places, field, value, onChange }: {
  client: LegalworkServerClient; places: Places; field: FolderField; value?: Existing; onChange: (choice?: Existing) => void;
}) {
  const location = value && "storageId" in value.selection ? value.selection : undefined;
  const initial = location?.storageId ?? field.storageId;
  const source = places.sources.find(item => item.connectionId === initial);
  const root = places.roots.find(item => item.id === initial);
  const [place, setPlace] = useState(() => (source || root) && !(value && "localPath" in value.selection) ? {
    storageId: initial, workspaceId: source?.sourceWorkspaceId ?? places.workspaceId ?? "", name: source?.name ?? root?.name ?? initial,
  } : null);
  const [trail, setTrail] = useState<FolderCrumb[]>(() => location ? folderCrumbs(location.path).slice(0, -1) : []);
  const [error, setError] = useState("");
  const here = trail.at(-1)?.path;
  const listing = useStorageFolder(client, place?.workspaceId ?? "", place?.storageId ?? "", here ?? "", Boolean(place && here));
  const select = (path: string) => {
    if (place) onChange({ workspaceId: place.workspaceId, selection: { storageId: place.storageId, path } });
  };
  const computer = async () => {
    try {
      const path = await pickDirectory({ title: t("folders.choose_on_computer") });
      if (typeof path === "string" && path && places.workspaceId) onChange({ workspaceId: places.workspaceId, selection: { localPath: path } });
    } catch (cause) { setError(folderError(cause)); }
  };
  return <div className="space-y-2">
    {place ? <StorageFolderPicker client={client} workspaceId={place.workspaceId} storageId={place.storageId} name={place.name}
      trail={trail} selected={location?.path} onChange={next => { setTrail(next); onChange(); }}
      onSelect={folder => select(folder.path)} onLeave={() => { setPlace(null); onChange(); }}
      action={here && listing.data && !listing.data.pages[0]?.folder?.limited &&
        <Button type="button" size="sm" variant="ghost" onClick={() => select(here)}>{t("folders.use_folder")}</Button>} />
      : <FolderPlaces places={places} onComputer={() => void computer()} onPlace={item => {
        setPlace(browserPlace(item, places.workspaceId)); setTrail([]); setError(""); onChange();
      }} />}
    {value && <p className="flex items-start gap-2 break-all text-xs text-muted-foreground" role="status">
      <Check className="size-4 shrink-0" />{"localPath" in value.selection ? value.selection.localPath : pathLabel(places, value.selection)}
    </p>}
    {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
  </div>;
}

export function MatterFolderFields({ client, field, places, filing, preview, onChange }: {
  client: LegalworkServerClient; field: FolderField; places: Places; filing: Filing;
  preview: Preview; onChange: (filing: Filing) => void;
}) {
  const [editing, setEditing] = useState(false);
  const { target, plan, error, missingClient, workspaceId } = preview;
  const select = (selection: Existing["selection"], workspaceId: string, privateLink?: boolean) =>
    onChange({ ...filing, mode: "existing", existing: { selection, workspaceId, private: privateLink } });
  return <div className="space-y-2">
    <div className="text-sm font-medium">{t("projects.new.matter_folder")}</div>
    <Tabs value={filing.mode} onValueChange={mode => {
      if (mode === "none" || mode === "create" || mode === "existing") onChange({ ...filing, mode });
    }}>
      <TabsList className="w-full" aria-label={t("projects.new.matter_folder")}>
        <TabsTrigger value="create">{t("projects.new.create_folder")}</TabsTrigger>
        <TabsTrigger value="existing">{t("projects.new.existing_folder")}</TabsTrigger>
        <TabsTrigger value="none">{t("projects.new.no_folder")}</TabsTrigger>
      </TabsList>
      <TabsContent value="create" className="space-y-2">
        {plan && <div className="flex items-center gap-2 rounded-xl border border-border px-3 py-2">
          <Folder className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 break-words text-sm">{pathLabel(places, plan.location)}</span>
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(true)}>{t("projects.new.edit_path")}</Button>
        </div>}
        {preview.checking && <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t("filing.checking")}</p>}
        {!target && !missingClient && <p className="text-xs text-muted-foreground">{t("projects.new.enter_name")}</p>}
        {target && !workspaceId && !places.loading && <p role="alert">{t("filing.unavailable")}</p>}
        {error && <div className="flex items-center justify-between gap-2 text-sm"><p role="alert" className="text-destructive">{error}</p>
          <Button type="button" size="sm" variant="ghost" onClick={() => void preview.retry()}>{t("back_office.history.retry")}</Button></div>}
        {plan?.status === "folder" && workspaceId && <div className="flex items-center justify-between gap-2 text-sm">
          <span role="status">{t("filing.folder_exists")}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => select(plan.location, workspaceId, plan.privateParent)}>{t("folders.choose_folder")}</Button>
        </div>}
      </TabsContent>
      <TabsContent value="existing">
        <ExistingFolder client={client} field={field} places={places} value={filing.existing}
          onChange={existing => onChange({ ...filing, existing })} />
      </TabsContent>
      <TabsContent value="none" />
    </Tabs>
    {missingClient && filing.mode !== "none" && <p className="text-xs text-muted-foreground">{t("filing.client_missing")}</p>}
    {editing && target && <RecordFolderPicker client={client} places={places} target={target} draft={{ destination: filing.destination }} busy={false} error="" clearError={() => {}}
      onClose={() => setEditing(false)} onSave={(request, id) => {
        if (request.action === "attach") select(request.selection, id, request.visibility === "private");
        else onChange({ ...filing, workspaceId: id, destination: request.destination });
        setEditing(false);
      }} />}
  </div>;
}

export function filingLocation(filing: Filing, preview: Preview) {
  return filing.mode === "existing" ? filing.existing?.selection : filing.mode === "create" ? preview.plan?.location : undefined;
}

/** Compare the path while a new matter folder has no provider id yet. */
export function matchesFiling(folder: ProjectFolderChoice, location: ReturnType<typeof filingLocation>) {
  if (!location) return false;
  if ("localPath" in location) return "input" in folder && folder.input.kind === "local" && folder.input.path === location.localPath;
  const selection = "destination" in folder ? folder.destination : folder.selection;
  return selection?.storageId === location.storageId && selection.path === location.path;
}

export function projectFolderRow(folder: ProjectFolderChoice, places: Places) {
  const local = "input" in folder && folder.input.kind === "local" ? folder.input.path : undefined;
  return {
    key: folderKey(folder), name: folder.name, location: folder.location, kind: folder.kind,
    readOnly: "input" in folder && folder.readOnly, provider: "input" in folder ? folder.provider : undefined,
    drive: driveOf(places.drives, local), pending: "destination" in folder,
  };
}

export function filingRow(filing: Filing, preview: Preview, places: Places) {
  const location = filingLocation(filing, preview);
  if (!location) return;
  if ("localPath" in location) return { ...projectFolderRow(computerFolder(location.localPath), places), key: "filing" };
  const path = folderCrumbs(location.path);
  const drive = places.drives.find(root => root.id === location.storageId);
  const kind: PickedFolder["kind"] = drive ? "local" : location.storageId === LEGAL_STORAGE ? "legal-storage" : "cloud";
  return {
    key: "filing", kind, name: path.at(-1)?.name ?? location.path, pending: filing.mode === "create" && preview.plan?.status === "new",
    location: pathLabel(places, { ...location, path: path.at(-2)?.path ?? "" }),
    drive, readOnly: false, provider: places.sources.find(source => source.connectionId === location.storageId)?.provider,
  };
}

export function ProjectFolderRow({ item, main, onMain, onRemove, onEdit }: {
  item: ReturnType<typeof projectFolderRow>; main: boolean; onMain?: () => void; onRemove: () => void; onEdit?: () => void;
}) {
  return <li className="flex min-h-14 min-w-0 items-center gap-3 py-2 pl-4 pr-2">
    <FolderKindIcon kind={item.kind} drive={item.drive} provider={item.provider} className="size-6" />
    <span className="min-w-0 flex-1">
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate text-sm" title={item.name}>{item.name}</span>
        {main && <Badge variant="secondary">{t("project_folders.main")}</Badge>}
        {item.pending && <Badge variant="secondary">{t("projects.new.to_create")}</Badge>}
        {item.readOnly && <Badge variant="secondary"><Eye aria-hidden />{t("project_folders.read_only")}</Badge>}
      </span>
      <span className="block truncate text-xs text-muted-foreground" title={item.location}>{item.location}</span>
    </span>
    <div className="flex shrink-0 text-muted-foreground">
      {onMain && <Button type="button" variant="ghost" size="icon-sm" title={t("filing.make_main")} aria-label={t("filing.make_main")} onClick={onMain}><ArrowUp /></Button>}
      {onEdit && <Button type="button" variant="ghost" size="icon-sm" aria-label={t("projects.new.edit_path")} onClick={onEdit}><Pencil /></Button>}
      <Button type="button" variant="ghost" size="icon-sm" aria-label={t("project_folders.remove_named", { name: item.name })} onClick={onRemove}><X /></Button>
    </div>
  </li>;
}
