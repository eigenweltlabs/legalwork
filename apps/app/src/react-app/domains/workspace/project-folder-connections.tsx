import { useId, useState, type ReactNode, type SyntheticEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, AlertTriangle, Cloud, CloudOff, Eye, FolderPlus, Info, Loader2, Plug, Trash2, X } from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { StorageRoot } from "@legalwork/types/file-storage";
import { SHARED_FOLDER_CONNECTION, type ProjectFolderStatus } from "@legalwork/types/workspace";
import { pickDirectory } from "@/app/lib/desktop";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/sonner";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { ConfirmModal } from "@/react-app/design-system/modals/confirm-modal";
import { workspaceSettingsRoute } from "@/react-app/shell/workspace-routes";
import { t } from "@/i18n";
import { StorageFolderPicker, useStorageFolder, type FolderCrumb } from "../files/storage-folder-picker";
import { projectErrorMessage } from "./project-errors";
import { canAddTo, LEGAL_STORAGE, validFolderName } from "./project-folder-picker";

/**
 * A project's folder connections (layout 2), shared by its folders panel,
 * its Share dialog and the sidebar. Polled while a folder syncs or copies.
 */
export const connectionsKey = (client: LegalworkServerClient | null | undefined, workspaceId: string | null | undefined) => ["project-folder-connections", client?.baseUrl, workspaceId];

export function useProjectFolderConnections(client: LegalworkServerClient | null | undefined, workspaceId: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: connectionsKey(client, workspaceId),
    queryFn: () => client!.projectFolderConnections(workspaceId!),
    enabled: Boolean(enabled && client && workspaceId),
    retry: false,
    // Quickly while a folder syncs or copies; slowly while one has a sync problem, which takes a while to clear;
    // else once a minute, as sync rounds run, so a folder moved, renamed or found shows while the page is open.
    refetchInterval: (query) => {
      const folders = query.state.data?.folders ?? [];
      if (folders.some((folder) => (folder.state === "syncing" || folder.state === "copying") && !syncError(folder))) return 2_000;
      return folders.some((folder) => syncError(folder)) ? 30_000 : 60_000;
    },
  });
}

/** Why a folder's last sync failed (newer servers). */
export const syncError = (folder: ProjectFolderStatus) => "error" in folder && typeof folder.error === "string" && folder.error ? folder.error : undefined;

/** Files deleted here that sync keeps in the Legal storage folder until the user allows deleting them there (newer servers). */
export const heldDeletions = (folder: ProjectFolderStatus) => "heldDeletions" in folder && typeof folder.heldDeletions === "number" ? folder.heldDeletions : 0;

/** Changes the project's folders and shows the result everywhere: a new main folder changes what every view of the project shows. */
export function useChangeProjectFolders(client: LegalworkServerClient | null | undefined, workspaceId: string | null | undefined) {
  const queries = useQueryClient();
  const [busy, setBusy] = useState(false);
  const change = async (operation: () => Promise<{ folders: ProjectFolderStatus[] }>, done?: string) => {
    setBusy(true);
    try {
      queries.setQueryData(connectionsKey(client, workspaceId), { layout: 2, folders: (await operation()).folders });
      void queries.invalidateQueries({ predicate: (query) => Boolean(workspaceId) && query.queryKey.includes(workspaceId) && query.queryKey[0] !== "project-folder-connections" });
      if (done) toast.success(done);
      return true;
    } catch (error) {
      toast.error(projectErrorMessage(error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { change, busy };
}

/** A server without folder connections: the project shows what it had before. Any other failure shows, with Try again. */
export const withoutConnections = (error: unknown) => error instanceof LegalworkServerError && error.status === 404;

/** Where a folder is, for people: the place its kind names (Legal storage, the cloud connection, this computer) and the folders it is in. */
export function folderPlace(folder: ProjectFolderStatus, drive?: StorageRoot): string {
  // A folder in a sync app's folder or on a network drive: from that drive, as Finder names it.
  const inDrive = folder.kind === "local" && drive?.localPath && folder.path?.startsWith(drive.localPath)
    ? folder.path.slice(drive.localPath.length).split(/[\\/]+/).filter(Boolean) : null;
  if (drive && inDrive) return [drive.name, ...inDrive.slice(0, -1)].join(" › ");
  const root = folder.kind === "legal-storage" ? t("files.legalwork_storage") : folder.kind === "cloud" ? folder.remote?.connectionName ?? t("project_folders.cloud_hint") : t("folders.on_computer");
  return [root, ...folder.location.slice(0, -1)].join(" › ");
}

/** A small ⓘ that shows a note on click. Inside a row that is a button itself, its clicks stay its own. */
export function InfoNote({ label, children, inRow = false }: { label: string; children: ReactNode; inRow?: boolean }) {
  const stop = (event: SyntheticEvent) => event.stopPropagation();
  return <Popover>
    <PopoverTrigger aria-label={label} onClick={stop} onKeyDown={inRow ? stop : undefined}
      {...(inRow ? { nativeButton: false, render: <span role="button" tabIndex={-1} /> } : {})}
      className="inline-flex shrink-0 cursor-pointer rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
      <Info aria-hidden className="size-3.5" />
    </PopoverTrigger>
    <PopoverContent side="top" className="w-64 p-3 text-xs leading-relaxed" onClick={stop}>{children}</PopoverContent>
  </Popover>;
}

/** Where File storage settings shows the service a folder is in: a Google or Microsoft account, a team connection; else the list. */
export const serviceSetting = (connectionId: string) => {
  const native = /^connector:([^:]+):/.exec(connectionId)?.[1];
  return native ? `native:${native}` : connectionId.startsWith("team:") ? `saved-storage:${connectionId}` : undefined;
};

/**
 * Under a folder in connected storage that this computer has no connection
 * for: which service it is in, and Connect, which opens that service in File
 * storage settings.
 */
export function NotConnectedFolder(props: { workspaceId: string; folder: ProjectFolderStatus; className?: string }) {
  const navigate = useNavigate();
  const { folder } = props;
  if (!folder.notConnected || !folder.remote) return null;
  const name = folder.remote.connectionName;
  const other = folder.notConnected === "account";
  const setting = serviceSetting(folder.remote.connectionId);
  const open = () => navigate(`${workspaceSettingsRoute(props.workspaceId, "extensions/storage")}${setting ? `?connection=${encodeURIComponent(setting)}` : ""}`);
  return <div className={cn("flex min-w-0 flex-wrap items-center gap-2 text-[11px] text-muted-foreground", props.className)}>
    <span className="min-w-0 flex-1">{t(other ? "project_folders.other_account" : "project_folders.not_connected", { name })}</span>
    <Button variant="outline" size="xs" className="shrink-0" onClick={open}><Plug />{t(other ? "project_folders.open_service" : "project_folders.connect_service", { name })}</Button>
  </div>;
}

/**
 * Under a colleague's folder on a network drive or in a sync app that this
 * computer doesn't have where they do: Use this folder for one found elsewhere
 * here that may be it, or Choose folder… The choice stays on this computer.
 * Under a folder of this computer's own that was moved or renamed: Choose
 * folder… to say where it is now.
 */
export function MissingDriveFolder(props: { client: LegalworkServerClient; workspaceId: string; folder: ProjectFolderStatus; className?: string }) {
  const { change, busy } = useChangeProjectFolders(props.client, props.workspaceId);
  const { folder } = props;
  if (folder.state !== "missing" || !(folder.kind === "local" || (folder.kind === "cloud" && folder.remote?.connectionId === SHARED_FOLDER_CONNECTION))) return null;
  const use = (path: string) => void change(() => props.client.chooseProjectFolderHere(props.workspaceId, folder.id, path), t("project_folders.here_connected", { name: folder.name }));
  const choose = async () => {
    const picked = await pickDirectory({ title: t("project_folders.here_choose_title", { name: folder.name }) });
    if (typeof picked === "string" && picked) use(picked);
  };
  return <div className={cn("flex min-w-0 flex-wrap items-center gap-2 text-[11px] text-muted-foreground", props.className)}>
    <span className="min-w-0 flex-1 truncate" title={folder.found}>{folder.found ? t("project_folders.here_found", { path: folder.found }) : folder.kind === "local" ? t("project_folders.here_moved") : t("project_folders.here_missing")}</span>
    {folder.found ? <Button variant="outline" size="xs" className="shrink-0" disabled={busy} onClick={() => use(folder.found ?? "")}>{t("folders.use_folder")}</Button> : null}
    {isDesktopRuntime() ? <Button variant={folder.found ? "ghost" : "outline"} size="xs" className="shrink-0" disabled={busy} onClick={() => void choose()}>{t("project_folders.here_choose")}</Button> : null}
  </div>;
}

/** On a folder whose access LegalWork can't see (on a drive or in connected storage, not LegalStorage): to make sure the project's people can open it. */
export function UncheckedAccessNote({ inRow = false }: { inRow?: boolean }) {
  return <InfoNote label={t("project_folders.access_unchecked_label")} inRow={inRow}>{t("project_folders.access_unchecked")}</InfoNote>;
}

const STATE_LABELS: Partial<Record<ProjectFolderStatus["state"], () => string>> = {
  online: () => t("project_folders.state_online"),
  syncing: () => t("project_folders.state_syncing"),
  copying: () => t("project_folders.state_copying"),
  "no-access": () => t("project_folders.state_no_access"),
  missing: () => t("project_folders.state_missing"),
  offline: () => t("project_folders.state_offline"),
};

/** What is going on with a folder, when anything is: online (connected storage), syncing, copying, no access, missing, offline; or that it is view only. */
export function FolderStateChip({ folder }: { folder: ProjectFolderStatus }) {
  // No sync problem: a service to connect, said under the folder.
  if (folder.notConnected) return <Badge variant="secondary" className="h-5 shrink-0 gap-1 rounded-md px-1.5 text-[11px] font-normal text-muted-foreground">
    <Plug aria-hidden />{t(folder.notConnected === "account" ? "project_folders.state_other_account" : "project_folders.state_not_connected")}
  </Badge>;
  const error = syncError(folder);
  if (error) return <Badge variant="destructive" title={error} className="h-5 shrink-0 gap-1 rounded-md px-1.5 text-[11px] font-normal">
    <AlertTriangle aria-hidden />{t("project_sync.state_error")}
  </Badge>;
  const label = STATE_LABELS[folder.state]?.() ?? (folder.readOnly ? t("project_folders.read_only") : null);
  if (!label) return null;
  const working = folder.state === "syncing" || folder.state === "copying";
  const problem = folder.state === "no-access" || folder.state === "missing";
  const Icon = working ? Loader2 : folder.state === "offline" ? CloudOff : folder.state === "online" ? Cloud : problem ? AlertCircle : Eye;
  return <Badge variant={problem ? "destructive" : "secondary"} title={folder.state === "online" ? t("project_folders.state_online_hint") : undefined} className="h-5 shrink-0 gap-1 rounded-md px-1.5 text-[11px] font-normal">
    <Icon aria-hidden className={working ? "animate-spin" : undefined} />{label}
  </Badge>;
}

/**
 * Copies a folder on this computer, or a folder of connected storage
 * (through its connection), into a new folder of Legal storage, where it can be shared; the
 * project then works with the copy. The copy runs on
 * after the dialog closes: the folder shows Copying until it is done.
 */
export function CopyToLegalStorageDialog(props: { client: LegalworkServerClient; workspaceId: string; folder: ProjectFolderStatus; onClose: () => void }) {
  const { client, workspaceId, folder } = props;
  const queries = useQueryClient();
  const [trail, setTrail] = useState<FolderCrumb[]>([]);
  const [name, setName] = useState(folder.name);
  const hint = useId();
  const open = trail.at(-1);
  const listing = useStorageFolder(client, workspaceId, LEGAL_STORAGE, open?.path ?? "");
  const here = listing.data?.pages[0]?.folder;
  // The top of Legal storage takes anyone's folders; a folder only when the user may add to it.
  const allowed = Boolean(listing.data && !here?.limited && (!open || (open.id && canAddTo(here?.permission))));
  const invalid = Boolean(name) && !validFolderName(name);
  // New folder, where the user may add folders, as in the project's folder picker: the copy then goes into it.
  const [naming, setNaming] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const namingHint = useId();
  const namingInvalid = Boolean(naming) && naming !== null && !validFolderName(naming);
  const usable = allowed && naming === null && validFolderName(name);
  const go = (next: FolderCrumb[]) => { setTrail(next); setNaming(null); setFailed(null); };
  const create = async () => {
    const made = naming?.trim().normalize("NFC") ?? "";
    if (creating || !validFolderName(made)) return;
    setCreating(true);
    setFailed(null);
    try {
      await client.createStorageFolder(workspaceId, LEGAL_STORAGE, open ? `${open.path}/${made}` : made);
      const entry = ((await listing.refetch()).data?.pages ?? []).flatMap((page) => page.entries).find((item) => item.kind === "folder" && item.name.normalize("NFC") === made);
      setNaming(null);
      if (entry) setTrail([...trail, { path: entry.path, name: entry.name, id: entry.id }]);
    } catch (error) {
      setFailed(error instanceof Error ? error.message : t("storage.failed"));
    } finally {
      setCreating(false);
    }
  };
  const start = () => {
    if (!usable) return;
    const key = connectionsKey(client, workspaceId);
    // Copying shows at once, and the folder offers no second copy meanwhile.
    queries.setQueryData(key, (current: { layout: 2 | "legacy"; folders: ProjectFolderStatus[] } | undefined) =>
      current && { ...current, folders: current.folders.map((item) => item.id === folder.id ? { ...item, state: "copying" as const } : item) });
    const copying = client.copyProjectFolderToLegalStorage(workspaceId, folder.id, { parentId: open?.id ?? null, name: name.trim() });
    props.onClose();
    void copying.then((result) => {
      queries.setQueryData(key, { layout: 2, folders: result.folders });
      void queries.invalidateQueries({ predicate: (query) => query.queryKey.includes(workspaceId) && query.queryKey[0] !== "project-folder-connections" });
      toast.success(t("project_folders.copied", { name: name.trim() }));
    }, (cause: unknown) => {
      void queries.invalidateQueries({ queryKey: key });
      toast.error(projectErrorMessage(cause));
    });
  };
  return <Dialog open onOpenChange={(next) => { if (!next) props.onClose(); }}>
    <DialogContent className="gap-6 rounded-3xl p-7 sm:max-w-lg sm:p-8">
      <DialogHeader>
        <DialogTitle className="text-2xl font-semibold tracking-tight">{t("project_folders.copy_title", { name: folder.name })}</DialogTitle>
        <DialogDescription>{t("project_folders.copy_description")}</DialogDescription>
      </DialogHeader>
      <section className="min-w-0 space-y-2">
        <h3 className="text-sm font-medium">{t("project_folders.copy_where")}</h3>
        <StorageFolderPicker client={client} workspaceId={workspaceId} storageId={LEGAL_STORAGE} name={t("files.legalwork_storage")} trail={trail} onChange={go}
          action={allowed && naming === null ? <Button type="button" variant="ghost" size="sm" className="shrink-0 text-muted-foreground" onClick={() => { setNaming(""); setFailed(null); }}>
            <FolderPlus />{t("files.new_folder")}
          </Button> : null}>
          {naming !== null && <form className="mb-1 flex items-center gap-2 rounded-lg bg-muted px-3 py-1.5" onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); void create(); }}>
            <FolderPlus className="size-5 shrink-0 text-muted-foreground" />
            <Input autoFocus value={naming} maxLength={120} disabled={creating} aria-label={t("folders.new_folder_name")} placeholder={t("folders.new_folder_name")}
              aria-invalid={namingInvalid} aria-describedby={namingInvalid ? namingHint : undefined} className="h-8 bg-background" onChange={(event) => { setNaming(event.target.value); setFailed(null); }} />
            <Button type="submit" size="sm" disabled={creating || !validFolderName(naming)} aria-busy={creating}>{creating ? <Loader2 className="animate-spin" /> : null}{t("files.create")}</Button>
            <Button type="button" variant="ghost" size="icon-sm" aria-label={t("common.cancel")} disabled={creating} onClick={() => { setNaming(null); setFailed(null); }}><X /></Button>
          </form>}
        </StorageFolderPicker>
        {namingInvalid ? <p id={namingHint} role="alert" className="text-xs text-destructive">{t("storage.invalid_name")}</p>
          : failed ? <p role="alert" className="text-xs text-destructive">{failed}</p>
          : listing.data && !here?.limited && !allowed && <p className="text-xs text-muted-foreground">{t("project_folders.copy_not_here")}</p>}
      </section>
      <section className="space-y-2">
        <label htmlFor="copy-folder-name" className="text-sm font-medium">{t("folders.new_folder_name")}</label>
        <Input id="copy-folder-name" value={name} maxLength={120} aria-invalid={invalid} aria-describedby={hint} onChange={(event) => setName(event.target.value)} />
        <p id={hint} className={invalid ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{invalid ? t("storage.invalid_name") : t("project_folders.copy_hint")}</p>
      </section>
      <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
        <Button variant="ghost" onClick={props.onClose}>{t("common.cancel")}</Button>
        <Button disabled={!usable} onClick={start}>{t("project_folders.copy_start")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/**
 * Files deleted on this computer that the Legal storage folder still has:
 * sync holds such deletions back until the user allows them, then they go to
 * the folder's Trash there.
 */
export function HeldDeletions(props: { client: LegalworkServerClient; workspaceId: string; folder: ProjectFolderStatus; className?: string }) {
  const { change, busy } = useChangeProjectFolders(props.client, props.workspaceId);
  const [asking, setAsking] = useState(false);
  const count = heldDeletions(props.folder);
  if (!count) return null;
  return <div className={cn("flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground", props.className)}>
    <Trash2 aria-hidden className="size-3 shrink-0" />
    <span className="min-w-0 flex-1 truncate">{t("project_folders.held_deletions", { count })}</span>
    <Button variant="outline" size="xs" className="shrink-0" disabled={busy} onClick={() => setAsking(true)}>{t("project_folders.allow_deletions")}</Button>
    <ConfirmModal open={asking} variant="danger" pending={busy}
      title={t("project_folders.allow_deletions_title", { count, name: props.folder.name })} message={t("project_folders.allow_deletions_body")}
      confirmLabel={t("project_folders.allow_deletions_confirm")} cancelLabel={t("common.cancel")} onCancel={() => setAsking(false)}
      onConfirm={() => void change(() => props.client.allowProjectFolderDeletions(props.workspaceId, props.folder.id), t("project_folders.deletions_allowed")).then(() => setAsking(false))} />
  </div>;
}
