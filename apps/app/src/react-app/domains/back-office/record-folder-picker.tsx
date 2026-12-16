import { useId, useState, type ReactNode } from "react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { FolderPlus, Info, Loader2 } from "lucide-react";
import type { FolderCreationPlan, FolderFieldRequest, FolderLocation } from "@legalwork/types/file-storage";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { useDebounced } from "./record-pages";
import { StorageFolderPicker, useStorageFolder, type FolderCrumb } from "../files/storage-folder-picker";
import {
  FolderNameInput, FolderPickerDialog, validFolderName,
  type FolderBrowserPlace, type useFolderPlaces,
} from "../workspace/project-folder-picker";

export function needsFilingClient(cause: unknown) {
  return cause instanceof LegalworkServerError && cause.code === "folder_client_required";
}

export function folderError(cause: unknown) {
  if (cause instanceof LegalworkServerError && cause.code === "folder_plan_changed") return t("filing.path_changed");
  return cause instanceof Error && cause.message ? cause.message : t("storage.failed");
}

type Target = Omit<Extract<FolderFieldRequest, { action: "preview" }>, "action" | "destination">;
type Props = {
  client: LegalworkServerClient;
  clientStep?: { required: boolean; dialog: ReactNode };
  places: ReturnType<typeof useFolderPlaces>;
  target: Target;
  busy: boolean;
  error: string;
  clearError: () => void;
  onClose: () => void;
  onSave: (request: FolderFieldRequest, workspaceId?: string) => void;
};
type Checked = FolderCreationPlan & { location: FolderLocation };

function checkLocation({ client, target }: Props, workspaceId: string, destination?: FolderLocation) {
  return queryOptions({
    queryKey: ["record-folder-preview", client.baseUrl, workspaceId, target, destination],
    retry: false, gcTime: 0, staleTime: Infinity, networkMode: "always",
    queryFn: async (): Promise<Checked> => {
      const { preview } = await client.folderFields(workspaceId, { ...target, action: "preview", destination });
      if (!preview?.status) throw new Error(t("storage.failed"));
      const location = preview.locations[preview.targetIndex];
      if (!location) throw new Error(t("filing.already_linked"));
      return { ...preview, location };
    },
  });
}

export function RecordFolderPicker(props: Props) {
  const { client, places, target, onClose } = props;
  const initial = useQuery({ ...checkLocation(props, places.workspaceId ?? ""), enabled: Boolean(places.workspaceId) && !props.clientStep?.required });
  const plan = initial.data;
  const [useDefault, setUseDefault] = useState(true);
  const [editedName, setEditedName] = useState<string>();
  if (props.clientStep && (props.clientStep.required || needsFilingClient(initial.error))) return props.clientStep.dialog;
  return <FolderPickerDialog client={client} places={places} initialStorageId={plan?.location.storageId} onClose={onClose} chooserError={props.error}
    onPick={folder => {
      if (folder.input.kind === "local") props.onSave({ ...target, action: "attach", selection: { localPath: folder.input.path } });
    }}
    content={initial.isPending ? <div role="status" className="flex justify-center p-6"><Loader2 className="size-5 animate-spin" /></div>
      : initial.error ? <>
        <p role="alert" className="text-sm text-destructive">{folderError(initial.error)}</p>
        <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
          <Button type="button" variant="ghost" onClick={onClose}>{t("common.close")}</Button>
          <Button type="button" onClick={() => void initial.refetch()}>{t("back_office.history.retry")}</Button>
        </DialogFooter>
      </> : undefined}
    browser={(place, leave) => plan && <FilingBrowser key={JSON.stringify([place.storageId, place.workspaceId, plan.location])} {...props} place={place}
      editedName={editedName} onName={setEditedName}
      initial={plan} useDefault={useDefault} retryDefault={() => void initial.refetch()} refreshing={initial.isFetching}
      leave={() => { props.clearError(); setUseDefault(false); leave(); }} />} />;
}

function crumbs(path: string) {
  const parts = path.split("/");
  return parts.map((part, index) => ({ name: part.replace(/^~lw~[A-Za-z0-9_-]+~/, ""), path: parts.slice(0, index + 1).join("/") }));
}

function FilingBrowser(props: Props & {
  place: FolderBrowserPlace; leave: () => void; initial: Checked; useDefault: boolean;
  editedName?: string; onName: (name: string) => void;
  retryDefault: () => void; refreshing: boolean;
}) {
  const { client, initial, target, busy, place, onSave, clearError } = props;
  const { storageId, workspaceId } = place;
  const suggestion = crumbs(initial.location.path);
  const [trail, setTrail] = useState<FolderCrumb[]>(() => props.useDefault ? suggestion.slice(0, -1) : []);
  const name = props.editedName ?? suggestion.at(-1)?.name ?? "";
  const [selected, setSelected] = useState<FolderCrumb | null>(null);
  const hint = useId();
  const parent = trail.at(-1)?.path ?? "";
  const leaf = name.trim().normalize("NFC");
  const path = [parent, leaf].filter(Boolean).join("/");
  const valid = validFolderName(leaf);
  // The suggested connection may belong to another workspace. Verify it there before using its preview.
  const unchanged = workspaceId === props.places.workspaceId && initial.location.storageId === storageId && path === initial.location.path;
  const settled = useDebounced(path, 200);
  const destination = { storageId, path };
  const lookup = useQuery({
    ...checkLocation(props, workspaceId, destination),
    enabled: !unchanged && !selected && valid && path === settled,
  });
  const checked = unchanged ? initial : lookup.data;
  const pendingParent = initial.location.storageId === storageId && (checked ?? initial).pendingParents.includes(parent);
  const listing = useStorageFolder(client, workspaceId, storageId, parent, !pendingParent);
  const here = listing.data?.pages[0]?.folder;
  const readOnly = props.places.roots.find(root => root.id === storageId)?.writable === false ||
    (!pendingParent && (here?.limited || here?.permission === "viewer"));
  const checking = !selected && valid && (props.refreshing || (!unchanged && (path !== settled || lookup.isFetching || lookup.isPending)));
  const existing = Boolean(selected) || checked?.status === "folder";
  const failure = props.error || (!selected && (!valid ? (name ? t("storage.invalid_name") : "")
    : !unchanged && lookup.error ? folderError(lookup.error)
    : checked?.status === "file" ? t("filing.file_exists")
    : checked?.status === "limited" ? t("filing.folder_limited")
    : checked?.status === "new" && readOnly ? t("project_folders.copy_not_here") : checked?.error));
  const ready = !busy && !checking && !failure && (existing || (valid && checked?.status === "new" && (pendingParent || listing.isSuccess)));
  const confirm = () => {
    if (!ready) return;
    if (selected || checked?.status === "folder") {
      const selection = selected ? { storageId, path: selected.path } : checked?.location;
      if (!selection) return;
      // A folder can be selected while the edited name is still being checked.
      const parentPath = suggestion.at(-2)?.path;
      const privateParent = checked?.privateParent || (initial.privateParent && initial.location.storageId === storageId &&
        parentPath && selection.path.startsWith(parentPath + "/"));
      onSave({ ...target, action: "attach", selection, ...(privateParent && { visibility: "private" }) }, workspaceId);
    } else if (checked) {
      onSave({ ...target, action: "provision", expectedPlan: checked.token, destination: unchanged ? undefined : destination }, workspaceId);
    }
  };
  return <>
    <StorageFolderPicker client={client} workspaceId={workspaceId} storageId={storageId} name={place.name}
      trail={trail} pendingParent={pendingParent} onLeave={busy ? undefined : props.leave}
      onChange={next => {
        if (busy) return;
        clearError(); setSelected(null);
        setTrail(pendingParent ? next.filter(crumb => !initial.pendingParents.includes(crumb.path)) : next);
      }}
      selected={selected?.path ?? (checked?.status === "folder" ? checked.location.path : undefined)}
      onSelect={folder => {
        if (busy) return;
        clearError(); setSelected(selected?.path === folder.path ? null : folder);
      }}
      action={selected && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { clearError(); setSelected(null); }}>
        <FolderPlus />{t("files.new_folder")}
      </Button>}>
      {!selected && <div className="sticky top-0 z-10 bg-background">
        <FolderNameInput value={name} busy={busy} invalid={!valid && Boolean(name)} hint={hint} onSubmit={confirm}
          onName={value => { clearError(); props.onName(value); }} />
      </div>}
    </StorageFolderPicker>
    {failure ? <p role="alert" id={hint} className="break-words text-sm text-destructive">{failure}</p>
      : existing && !checking ? <p role="status" className="flex items-center gap-2 rounded-xl bg-muted px-4 py-3 text-sm">
        <Info aria-hidden className="size-4 shrink-0" />{t("filing.folder_exists")}
      </p> : null}
    <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
      <Button type="button" variant="ghost" disabled={busy} onClick={props.onClose}>{t("common.cancel")}</Button>
      {failure && (props.error || lookup.error || checked?.status === "unavailable") ?
        <Button type="button" disabled={busy || checking} onClick={() => {
          clearError();
          if (unchanged) props.retryDefault();
          else void lookup.refetch();
        }}>{t("back_office.history.retry")}</Button> :
        <Button type="button" disabled={!ready} onClick={confirm} aria-busy={checking || busy}>
          {(checking || busy) && <Loader2 className="animate-spin" />}
          {t(checking ? "filing.checking" : existing ? "folders.choose_folder" : "filing.create")}
        </Button>}
    </DialogFooter>
  </>;
}
