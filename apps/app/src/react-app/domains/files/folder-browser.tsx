import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, FolderPlus, Info, Loader2, X } from "lucide-react";
import type { FolderLocation, StorageFolder } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { t } from "@/i18n";
import { useDebounced } from "../back-office/record-pages";
import { StorageFolderPicker, useStorageFolder, type FolderCrumb } from "./storage-folder-picker";
import {
  checkFolderPlan, folderCrumbs, folderError, folderMatch, folderNameError,
  type CheckedFolder, type FilingDecision, type FolderTarget,
} from "./folder-plan";

export type FolderFiling = {
  draft?: { destination?: FolderLocation };
  initial: CheckedFolder;
  workspaceId: string;
  target: FolderTarget;
  busy: boolean;
  error: string;
  clearError: () => void;
  refreshing: boolean;
  retry: () => void;
  onSave: (request: FilingDecision, workspaceId: string, location?: FolderLocation, parent?: CheckedFolder["existingClient"]) => void;
};
export type BrowserChoice = { folder: FolderCrumb; info?: StorageFolder; made?: boolean };
export type FolderCheck = (location: FolderLocation, id?: string, localPath?: string) => boolean;

/** Both the inline project picker and the full browser check the exact same destination before accepting a name. */
export function useFolderNameCheck(client: LegalworkServerClient, workspaceId: string, storageId: string, parent: string,
  name: string | null, filing?: { initial?: CheckedFolder; target: FolderTarget; workspaceId: string; refreshing?: boolean },
  newParent = false) {
  const leaf = name?.normalize("NFC") ?? "";
  const naming = name !== null;
  const validation = naming ? folderNameError(leaf) : "";
  const path = [parent, leaf].filter(Boolean).join("/");
  const settled = useDebounced(path, 200);
  const initial = filing?.initial;
  const unchanged = initial && filing.workspaceId === workspaceId && initial.location.storageId === storageId && path === initial.location.path;
  const destination = { storageId, path };
  // Nothing exists inside a parent that is still to be created. A filing plan checks its parents itself.
  const known = newParent && !filing;
  const lookup = useQuery({
    queryKey: ["folder-match", client.baseUrl, workspaceId, storageId, path, filing?.target],
    retry: false, gcTime: 0, staleTime: Infinity, networkMode: "always",
    enabled: naming && !validation && !unchanged && !known && path === settled,
    queryFn: async () => filing
      ? { plan: await checkFolderPlan(client, workspaceId, filing.target, destination) }
      : { entry: await folderMatch(client, workspaceId, storageId, parent, leaf) },
  });
  const checking = naming && !validation && !known && (filing?.refreshing || (!unchanged && (path !== settled || lookup.isFetching || lookup.isPending)));
  const plan = unchanged ? initial : lookup.data?.plan;
  const entry = lookup.data?.entry;
  const status = plan?.status ?? (entry?.limited || entry?.permission === "limited" ? "limited" : entry?.kind ?? "new");
  const pendingParent = initial?.location.storageId === storageId && (plan ?? initial).pendingParents.includes(parent);
  return { leaf, naming, validation, path, initial, unchanged, destination, lookup, checking, plan, entry, status, pendingParent };
}

/** One selection model for an existing folder, the open folder and a proposed child. */
export function FolderBrowser(props: {
  client: LegalworkServerClient;
  workspaceId: string;
  storageId: string;
  rootName: string;
  writable?: boolean;
  startPath?: string;
  name: string | null;
  onName: (name: string | null) => void;
  filing?: FolderFiling;
  onReset?: () => void;
  onLeave?: () => void;
  onClose: () => void;
  onPick: (choice: BrowserChoice) => void;
  onPlan?: (name: string, path: string) => void;
  linked?: FolderCheck;
  onBusy: (busy: boolean) => void;
}) {
  const { client, workspaceId, storageId, filing, name, onName } = props;
  const [trail, setTrail] = useState<FolderCrumb[]>(() => folderCrumbs(props.startPath ?? ""));
  const [selected, setSelected] = useState<FolderCrumb>();
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState("");
  const busy = creating || filing?.busy;
  const hint = useId();
  const cache = useQueryClient();
  const parent = trail.at(-1)?.path ?? "";
  const { leaf, naming, validation, path, initial, unchanged, destination, lookup, checking, plan, entry, status, pendingParent } =
    useFolderNameCheck(client, workspaceId, storageId, parent, selected ? null : name, filing);
  const listing = useStorageFolder(client, workspaceId, storageId, parent, !pendingParent);
  const here = listing.data?.pages[0]?.folder;
  const writable = props.writable !== false && (pendingParent || (listing.data && !here?.limited && here?.permission !== "viewer"));
  const match = naming && !checking && status === "folder";
  const chosen = naming ? (match ? { path: plan?.location.path ?? entry!.path, name: entry?.name ?? leaf, id: entry?.id } : undefined)
    : selected ?? trail.at(-1);
  const contents = useStorageFolder(client, workspaceId, storageId, chosen?.path ?? "", Boolean(chosen && !filing && !pendingParent));
  const info = contents.data?.pages[0]?.folder;
  const selection = chosen && { storageId, path: chosen.path };
  const duplicate = selection && props.linked?.(selection, chosen?.id ?? info?.folderId, info?.localPath);
  const problem = filing?.error || failure || (duplicate ? t("filing.duplicate")
    : naming && validation ? (name ? validation : "")
    : naming && !checking && !unchanged && lookup.error ? folderError(lookup.error)
    : naming && !checking && status === "file" ? t("filing.file_exists")
    : (naming && !checking && status === "limited") || (chosen && (info?.limited || (!selected && here?.limited))) ? t("filing.folder_limited")
    : naming && !checking && status === "unavailable" ? plan?.error ?? t("filing.unavailable")
    : naming && !checking && !match && !pendingParent && listing.data && !writable ? t("project_folders.copy_not_here")
    : chosen && !filing && contents.error ? folderError(contents.error) : "");
  const ready = !busy && !checking && !problem && !validation && (chosen
    ? Boolean(filing || contents.data)
    : naming && writable && (!filing || Boolean(plan?.token)));
  const clear = () => { setFailure(""); filing?.clearError(); };
  const refresh = () => cache.invalidateQueries({ queryKey: ["storage-children", workspaceId, storageId, parent] });
  const go = (next: FolderCrumb[]) => {
    if (busy) return;
    clear();
    setSelected(undefined);
    const opened = next.length > trail.length ? next.at(-1) : undefined;
    // Inspecting a matching folder must never silently propose a same-named child.
    if (opened && (opened.path === chosen?.path || opened.name.normalize("NFC").toLowerCase() === leaf.toLowerCase())) onName(null);
    setTrail(pendingParent ? next.filter(crumb => !initial?.pendingParents.includes(crumb.path)) : next);
  };
  const confirm = async (openAfterCreation = false) => {
    if (!ready) return;
    clear();
    if (chosen && selection) {
      if (filing) {
        const base = filing.initial.location.path.split("/").slice(0, -1).join("/");
        const privateParent = (naming && plan?.privateParent) || (filing.initial.privateParent &&
          storageId === filing.initial.location.storageId && (selection.path === base || selection.path.startsWith(base + "/")));
        filing.onSave({ ...filing.target, action: "attach", selection, ...(privateParent && { visibility: "private" }) }, workspaceId, selection, match ? plan?.existingClient : undefined);
      } else props.onPick({ folder: { ...chosen, id: chosen.id ?? info?.folderId }, info });
      return;
    }
    if (filing && plan) {
      filing.onSave({ ...filing.target, action: "provision", expectedPlan: plan.token, destination: unchanged ? undefined : destination }, workspaceId, plan.location, plan.existingClient);
      return;
    }
    if (props.onPlan) {
      props.onPlan(leaf, path);
      return;
    }
    setCreating(true);
    props.onBusy(true);
    try {
      await client.createStorageFolder(workspaceId, storageId, path);
      await refresh();
      const made = await folderMatch(client, workspaceId, storageId, parent, leaf);
      if (made?.kind !== "folder") throw new Error(t("filing.refresh_created"));
      if (openAfterCreation) {
        setTrail([...trail, made]);
        onName(null);
      } else props.onPick({ folder: made, made: true });
    } catch (error) {
      setFailure(folderError(error));
      void refresh();
      void lookup.refetch();
    } finally { setCreating(false); props.onBusy(false); }
  };
  const newFolder = () => { clear(); setSelected(undefined); onName(""); };
  const retry = () => {
    clear();
    if (!pendingParent) void refresh();
    if (unchanged) filing?.retry();
    else if (naming) void lookup.refetch();
    else if (!filing) void contents.refetch();
  };
  const displayPath = chosen?.path ?? (naming && leaf ? path : "");
  const showReset = props.onReset && (!unchanged || selected || !naming);
  const canUseCurrent = naming && !pendingParent && Boolean(parent && listing.data && !here?.limited);
  return <>
    <StorageFolderPicker client={client} workspaceId={workspaceId} storageId={storageId} name={props.rootName} trail={trail}
      pendingParent={pendingParent} onLeave={busy ? undefined : props.onLeave} onChange={go}
      selected={selected?.path ?? (match ? chosen?.path : undefined)}
      onSelect={folder => {
        if (busy) return;
        clear();
        setSelected(selected?.path === folder.path ? undefined : folder);
      }}
      action={!naming && writable && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={newFolder}>
        <FolderPlus />{t("files.new_folder")}
      </Button>}>
      {naming && name !== null && <form className="sticky top-0 z-10 mb-1 flex items-center gap-2 rounded-lg bg-muted px-3 py-1.5"
        onSubmit={event => { event.preventDefault(); event.stopPropagation(); void confirm(); }}>
        <FolderPlus className="size-5 shrink-0 text-muted-foreground" />
        <Input autoFocus value={name} maxLength={120} disabled={busy} aria-label={t("folders.new_folder_name")} placeholder={t("folders.new_folder_name")}
          aria-invalid={Boolean(problem)} aria-describedby={problem ? hint : undefined} className="h-8 bg-background"
          onChange={event => { clear(); onName(event.target.value); }} />
        {!pendingParent && <Button type="button" variant="ghost" size="icon-sm" disabled={busy} aria-label={t("filing.stop_naming")}
          onClick={() => { clear(); onName(null); }}><X /></Button>}
      </form>}
    </StorageFolderPicker>
    <div className="min-w-0 space-y-2 text-sm text-muted-foreground" aria-live="polite">
      {displayPath && <p className="break-words font-medium text-foreground">{[props.rootName, ...folderCrumbs(displayPath).map(c => c.name)].join(" / ")}</p>}
      {problem ? <p id={hint} role="alert" className="break-words text-destructive">{problem}</p>
        : match ? <p role="status" className="flex items-center gap-2"><Info aria-hidden className="size-4 shrink-0" />{t("filing.folder_exists")}</p>
        : info?.permission === "viewer" && chosen ? <p className="flex items-center gap-2"><Eye className="size-4" />{t("project_folders.view_only_hint")}</p>
        : !filing && !props.onPlan && naming && <p>{t("filing.immediate")}</p>}
      {(showReset || canUseCurrent) && <div className="flex flex-wrap gap-3">
        {showReset && <button type="button" disabled={busy} className="text-xs underline" onClick={props.onReset}>{t("filing.reset")}</button>}
        {canUseCurrent && <button type="button" disabled={busy} className="text-xs underline" onClick={() => { clear(); onName(null); }}>{t("filing.select_current")}</button>}
      </div>}
    </div>
    <DialogFooter className="mx-0 mb-0 flex-wrap gap-3 border-0 bg-transparent p-0">
      <Button type="button" variant="ghost" disabled={busy} onClick={props.onClose}>{t("common.cancel")}</Button>
      {!filing && !props.onPlan && naming && !match && <Button type="button" variant="outline" disabled={!ready} onClick={() => void confirm(true)}>{t("filing.create_open")}</Button>}
      {problem && (filing?.error || failure || (naming && (lookup.error || status === "unavailable")) || (chosen && contents.error)) ?
        <Button type="button" disabled={busy || checking} onClick={retry}>{t("back_office.history.retry")}</Button> :
        <Button type="button" disabled={!ready} onClick={() => void confirm()} aria-busy={checking || busy} className="max-w-64">
          {(checking || busy) && <Loader2 className="animate-spin" />}
          <span className="truncate">{checking ? t("filing.checking") : match ? t("folders.choose_folder") : naming ? t(props.onPlan || filing?.draft ? "projects.new.use_path" : "filing.create")
            : selected ? t("folders.use_named", { name: selected.name }) : t("folders.use_folder")}</span>
        </Button>}
    </DialogFooter>
  </>;
}
