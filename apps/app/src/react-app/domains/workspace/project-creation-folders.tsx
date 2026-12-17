import { queryOptions, useQueries } from "@tanstack/react-query";
import { ArrowUp, Eye, Pencil, X } from "lucide-react";
import type { FolderField } from "@legalwork/types/back-office";
import type { FolderLocation, RecordFolder } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import type { BackOfficeDirectory } from "../back-office/api";
import { useDebounced } from "../back-office/record-pages";
import { checkFolderPlan, folderCrumbs, folderError, type FilingDecision, type FolderTarget } from "../files/folder-plan";
import { recordName, type RecordChoice } from "./project-creation-record-picker";
import {
  computerFolder, driveOf, FolderKindIcon, LEGAL_STORAGE,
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
export type ProjectMatter = RecordChoice & {
  client?: RecordChoice;
  filingClientId?: string;
  filing: Filing;
  filed?: PickedFolder;
  legacyFolder?: PlannedProjectFolder;
  useMatterProject?: boolean;
};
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
export function useProjectFilings(
  client: LegalworkServerClient | null, directory: BackOfficeDirectory | undefined, field: FolderField | undefined,
  places: Places, matters: ProjectMatter[], projectName: string,
) {
  const settled = useDebounced(projectName, 180);
  const inputs = matters.map(matter => {
    const ids = clientIds(matter);
    const clientId = matter.client?.record.id ?? (ids.length === 1 ? ids[0] : undefined);
    const missingClient = !clientId && Boolean(field?.requireClient || ids.length > 1);
    const filing = matter.filing;
    const name = recordName(matter.record);
    const workspaceId = filing.workspaceId ?? places.workspaceId;
    const target: FolderTarget | undefined = field && directory?.directoryId && name && !missingClient ? {
      recordId: matter.record.id, directoryId: directory.directoryId, expectedUserId: directory.permissions.userId,
      fieldId: field.id, clientId, projectName: projectName || name.slice(0, 120),
      ...((matter.fresh || matter.client?.fresh) && { draftMatter: {
        name, fileNumber: String(matter.record.values.fileNumber ?? ""),
        client: matter.client?.fresh ? { id: matter.client.record.id, name: recordName(matter.client.record) } : undefined,
      } }),
    } : undefined;
    const destination = filing.destination;
    const shouldCheck = Boolean(client && target && workspaceId && filing.mode === "create");
    return { id: matter.record.id, target, destination, workspaceId, filing, missingClient, shouldCheck };
  });
  const checks = useQueries({ queries: inputs.map(({ id, target, workspaceId, destination, shouldCheck }) => queryOptions({
    queryKey: ["project-folder-preview", client?.baseUrl, workspaceId, target ?? id, destination],
    enabled: shouldCheck && projectName === settled, retry: false, gcTime: 0, staleTime: Infinity, networkMode: "always",
    queryFn: () => checkFolderPlan(client!, workspaceId!, target!, destination),
  })) });
  return inputs.map(({ target, workspaceId, filing, missingClient, shouldCheck }, index) => {
    const check = checks[index];
    const checking = shouldCheck && (settled !== projectName || check.isFetching || check.isPending);
    const plan = !shouldCheck || checking ? undefined : check.data;
    const error = !shouldCheck ? "" : check.error ? folderError(check.error)
      : plan?.status === "file" ? t("filing.file_exists") : plan?.status === "limited" ? t("filing.folder_limited")
      : plan?.status === "unavailable" ? plan.error || t("filing.unavailable") : "";
    const ready = filing.mode === "none" || Boolean(target && workspaceId && (
      filing.mode === "existing" ? filing.existing : !error && !checking && plan?.status === "new" && plan.token
    ));
    return { target, plan, checking, error, ready, missingClient, workspaceId, retry: check.refetch };
  });
}

export type Preview = ReturnType<typeof useProjectFilings>[number];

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

export function filingRow(filing: Filing, preview: Preview, places: Places, key: string) {
  const location = filingLocation(filing, preview);
  if (!location) return;
  if ("localPath" in location) return { ...projectFolderRow(computerFolder(location.localPath), places), key };
  const path = folderCrumbs(location.path);
  const drive = places.drives.find(root => root.id === location.storageId);
  const kind: PickedFolder["kind"] = drive ? "local" : location.storageId === LEGAL_STORAGE ? "legal-storage" : "cloud";
  return {
    key, kind, name: path.at(-1)?.name ?? location.path, pending: filing.mode === "create" && preview.plan?.status === "new",
    location: pathLabel(places, { ...location, path: path.at(-2)?.path ?? "" }),
    drive, readOnly: false, provider: places.sources.find(source => source.connectionId === location.storageId)?.provider,
  };
}

export function ProjectFolderRow({ item, main, onMain, onRemove, onEdit }: {
  item: ReturnType<typeof projectFolderRow>; main: boolean; onMain?: () => void; onRemove: () => void; onEdit?: () => void;
}) {
  return <li className="flex min-h-10 min-w-0 items-center gap-2 py-1">
    <FolderKindIcon kind={item.kind} drive={item.drive} provider={item.provider} className="size-5" />
    <span className="min-w-0 flex-1">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-sm" title={item.name}>{item.name}</span>
        {main && <Badge variant="secondary">{t("project_folders.main")}</Badge>}
        {item.pending && <Badge variant="secondary">{t("projects.new.to_create")}</Badge>}
        {item.readOnly && <Badge variant="secondary"><Eye aria-hidden />{t("project_folders.read_only")}</Badge>}
      </span>
      <span className="block truncate text-xs text-muted-foreground" title={item.location}>{item.location}</span>
    </span>
    <div className="flex shrink-0 items-center text-muted-foreground">
      {onMain && <Button type="button" variant="ghost" size="icon-xs" title={t("filing.make_main")} aria-label={t("filing.make_main")} onClick={onMain}><ArrowUp /></Button>}
      {onEdit && <Button type="button" variant="ghost" size="icon-xs" aria-label={t("projects.new.edit_path")} onClick={onEdit}><Pencil /></Button>}
      <Button type="button" variant="ghost" size="icon-xs" aria-label={t("project_folders.remove_named", { name: item.name })} onClick={onRemove}><X /></Button>
    </div>
  </li>;
}
