import { toast } from "@/components/ui/sonner";
import type { BackOfficeRecord } from "@legalwork/types/back-office";
import type { BackOfficeDirectory } from "./api";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { queryOptions, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Folder, FolderPlus, Link2, Lock, MoreHorizontal, Plus, Star, Unlink } from "lucide-react";
import { Dropdown } from "twenty-ui/components/navigation";
import { Button } from "twenty-ui/primitives/input";
import { DirectoryDialog, DirectoryMenu } from "./twenty-controls";
import { CellEditor } from "./cell-editor";
import { folderError, offerClientFolder, type CheckedFolder } from "../files/folder-plan";
import { needsFilingClient, RecordFolderPicker } from "./record-folder-picker";
import { LinkedProperty } from "./linked-property";
import { folderFields, type BackOfficeObject, type FolderField } from "@legalwork/types/back-office";
import type { FolderFieldRequest, FolderFieldEntry, FolderLocation, StorageRoot } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { openDesktopPath } from "@/app/lib/desktop";
import { t } from "@/i18n";
import { displayBackOfficeField, folderFieldLabel } from "./labels";
import { FolderPickerDialog, useFolderPicker, type PickedFolder } from "../workspace/project-folder-picker";

function folderPath(location: FolderLocation, roots: StorageRoot[]) {
  const root = roots.find(item => item.id === location.storageId);
  const path = location.path.replace(/(^|\/)~lw~[A-Za-z0-9_-]+~/g, "$1");
  if (root?.localPath) {
    const separator = root.localPath.includes("\\") ? "\\" : "/";
    return [root.localPath.replace(/[\\/]$/, ""), ...path.split("/")].join(separator);
  }
  const storage = root?.name ?? (location.storageId === "firm" ? t("files.legalwork_storage") : location.storageId);
  return [storage, path].filter(Boolean).join(" / ");
}

export function selectionOf(folder: PickedFolder) {
  if (folder.selection) return folder.selection;
  if (folder.input.kind === "local") return { localPath: folder.input.path };
  if (folder.input.kind === "cloud") return { storageId: folder.input.connectionId, path: folder.input.path };
  if (folder.storagePath) return { storageId: "firm", path: folder.storagePath };
}
type Props = {
  client: LegalworkServerClient;
  directoryId: string;
  userId: string;
  record: BackOfficeRecord;
  object: BackOfficeObject;
  records: BackOfficeRecord[];
  linkClient?: (clients: string[]) => Promise<void>;
  editable: boolean;
  localCopy?: boolean;
  reviewField?: string;
  onReviewed?: () => void;
};
export function folderFieldQuery(
  client: LegalworkServerClient,
  workspaceId: string | null,
  target: { directoryId: string; expectedUserId: string; recordId: string; fieldId: string; localCopy?: boolean },
) {
  const { directoryId, expectedUserId, recordId, fieldId } = target;
  return queryOptions({
    queryKey: ["back-office", client.baseUrl, "folder-fields", directoryId, expectedUserId, recordId, fieldId, Boolean(target.localCopy)],
    queryFn: () => client.folderFields(workspaceId!, { ...target, action: "list" }),
    enabled: Boolean(workspaceId),
    retry: false,
  });
}
export function RecordFolders(props: Props) {
  return (
    <>
      {folderFields(props.object).map((field) => (
        <Field key={JSON.stringify([props.directoryId, props.userId, props.record.id, field.id])} {...props} field={field} />
      ))}
    </>
  );
}
function Field({ client, field, directoryId, userId, record, object, records, editable: recordEditable, linkClient, localCopy, reviewField, onReviewed }: Props & { field: FolderField }) {
  const recordId = record.id;
  const clientsField = object.id === "matters" && object.fields.find(item => item.id === "clients" && item.target === "clients");
  const clients = clientsField && Array.isArray(record.values.clients) ? record.values.clients.filter((id): id is string => typeof id === "string") : [];
  const cache = useQueryClient();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const target = { directoryId, expectedUserId: userId, recordId, fieldId: field.id, ...(localCopy && { localCopy }) };
  const picker = useFolderPicker({
    client,
    workspaceId: null,
    linked: (location, id, localPath) => {
      const matches = (folder?: FolderFieldEntry["folder"]) => folder && (
        folder.kind === "legal-storage" ? location.storageId === "firm" && (folder.folderId === id || folder.path === location.path)
          : folder.kind === "local" ? folder.path === localPath : folder.connectionId === location.storageId && folder.path === location.path
      );
      return entries.some(item => matches(item.folder) || (item.location?.storageId === location.storageId && item.location.path === location.path)) || legacy.some(matches);
    },
    onPick: (folder) => {
      const selection = selectionOf(folder);
      if (selection && "localPath" in selection && (entries.some(item => item.folder?.kind === "local" && item.folder.path === selection.localPath) ||
        legacy.some(item => item.kind === "local" && item.path === selection.localPath))) {
        setError(t("filing.duplicate"));
        return;
      }
      if (selection) void save({ ...target, action: "attach", selection });
    },
  });
  const workspaceId = picker.places.workspaceId;
  const options = folderFieldQuery(client, workspaceId, target);
  const query = useQuery({ ...options, refetchInterval: 30_000 });
  const editable = recordEditable && query.data?.canShare === true;
  const [reconnecting, setReconnecting] = useState<FolderFieldEntry>();
  const [creation, setCreation] = useState<{ clientId?: string; chooseClient?: boolean } | null>(null);
  const preview = (clientId?: string) => {
    setError("");
    setCreation({ clientId, chooseClient: field.requireClient && !clients.length });
  };
  useEffect(() => {
    if (reviewField !== field.id || !workspaceId) return;
    setCreation(current => current ?? {});
    onReviewed?.();
  }, [reviewField, field.id, workspaceId, onReviewed]);
  // The relation editor closes after a successful selection. Keep the next step open.
  const closeStep = () => setCreation(current => current === creation ? null : current);
  const clientStep = creation && clientsField ? {
    required: Boolean(creation.chooseClient),
    dialog: <DirectoryDialog title={t("filing.choose_client")} onClose={closeStep}>
      {editable && linkClient ? <>
        <p className="bo-muted">{t("filing.client_required")} {t("filing.client_link_notice")}</p>
        <CellEditor field={{ ...displayBackOfficeField(clientsField, object.id), required: true, multiple: false }}
          record={record} records={records} value={null} creationNotice={t("filing.client_link_notice")}
          onCancel={closeStep} onSave={async id => {
            if (typeof id !== "string") return;
            await linkClient([...new Set([...clients, id])]);
            setCreation(current => current === creation ? { clientId: id } : current);
          }} />
      </> : <>
        <p className="bo-muted">{t("filing.client_read_only")}</p>
        {picker.available && <div className="bo-modal-footer">
          <Button size="sm" onClick={() => { closeStep(); void picker.choose(); }}>{t("filing.link")}</Button>
        </div>}
      </>}
    </DirectoryDialog>,
  } : undefined;
  const save = async (input: FolderFieldRequest, workspace = workspaceId, _location?: FolderLocation, parent?: CheckedFolder["existingClient"]) => {
    if (!workspace || busy) return;
    setBusy(true);
    setError("");
    try {
      cache.setQueryData(options.queryKey, await client.folderFields(workspace, input));
      setCreation(null);
      setReconnecting(undefined);
      offerClientFolder(client, workspace, target, parent, cache);
      for (const key of ["storage-children", "record-folders"]) void cache.invalidateQueries({ queryKey: [key] });
    } catch (cause) {
      if (input.action === "provision" && clientsField && needsFilingClient(cause)) setCreation({ chooseClient: true });
      else setError(folderError(cause));
      void query.refetch();
    } finally {
      setBusy(false);
    }
  };
  const change = (item: FolderFieldEntry, change: "remove" | "primary" | "up" | "down") =>
    void save({ ...target, action: "change", change, linkId: item.linkId, revision: item.revision });
  const entries = query.data?.entries ?? [];
  const legacy = query.data?.legacy ?? [];
  const existing = entries.length > 0 || legacy.length > 0;
  const label = folderFieldLabel(field);
  const allowLink = field.multiple || !existing;
  const addFolder = existing && allowLink ? (
    <Button size="sm" variant="ghost" disabled={busy || !workspaceId || query.isLoading || !picker.available}
      aria-label={t("filing.link")} startIcon={<Plus size={14} />} onClick={() => void picker.choose()} />
  ) : allowLink && (
    <DirectoryMenu align="start" trigger={
      <Button size="sm" variant="ghost" disabled={busy || !workspaceId || query.isLoading}
        aria-label={existing ? t("filing.link") : t("filing.link_or_create")} startIcon={<Plus size={14} />}>
        {!existing && <span className="bo-muted">{t("filing.link_or_create")}</span>}
      </Button>
    }>
      <Dropdown.ActionItem disabled={!picker.available} startIcon={<Link2 size={14} />} onClick={() => void picker.choose()}>
        {t("filing.link")}
      </Dropdown.ActionItem>
      {!existing && (clients.length > 1 ? clients.map(id => (
        <Dropdown.ActionItem key={id} startIcon={<FolderPlus size={14} />}
          onClick={() => preview(id)}>
          {t("filing.create_for", { name: String(records.find(row => row.id === id)?.values.name ?? id) })}
        </Dropdown.ActionItem>
      )) : (
        <Dropdown.ActionItem startIcon={<FolderPlus size={14} />} onClick={() => preview()}>
          {t("filing.create")}
        </Dropdown.ActionItem>
      ))}
    </DirectoryMenu>
  );
  return (
    <LinkedProperty label={label} icon={<Folder size={13} aria-hidden />}>
      <div className="bo-linked-values">
        {legacy.map(folder => (
          <div key={folder.kind + folder.path} className="bo-linked-value" title={t("filing.original")}>
            {folder.kind === "local" ? (
              <button type="button" className="bo-linked-chip" title={folder.path} onClick={() => void openDesktopPath(folder.path)}>
                <Folder size={13} /><span>{folder.name}</span>
              </button>
            ) : (
              <Link className="bo-linked-chip" title={folder.path}
                to={"/files?" + new URLSearchParams({ root: folder.kind === "legal-storage" ? "firm" : folder.connectionId, path: folder.path })}>
                <Folder size={13} /><span>{folder.name}</span>
              </Link>
            )}
          </div>
        ))}
        {entries.map(item => {
          const { folder, location } = item;
          const path = location ? folderPath(location, picker.places.roots) : folder?.path;
          const modify = item.visibility === "private" ? item.owned : editable;
          const status = t(item.visibility === "inherited" ? "filing.inherited" : item.deviceOnly ? "filing.device_only" : item.personalOnly ? "filing.personal_only" : "filing.private");
          const title = [path, status, item.primary && entries.length > 1 && t("filing.main")].filter(Boolean).join(" · ");
          const value = <>
            {item.visibility === "private" ? <Lock size={12} aria-label={status} /> : <Folder size={13} aria-label={status} />}
            <span>{folder?.name ?? t("filing.unavailable")}</span>
            {item.primary && entries.length > 1 && <Star size={11} aria-label={t("filing.main")} />}
          </>;
          return <div key={item.linkId} className="bo-linked-value">
            {location ? (
              <Link className="bo-linked-chip" title={title} to={"/files?" + new URLSearchParams({ root: location.storageId, path: location.path })}>{value}</Link>
            ) : folder?.kind === "local" ? (
              <button type="button" className="bo-linked-chip" title={title} onClick={() => void openDesktopPath(folder.path)}>{value}</button>
            ) : <span className="bo-muted">{t("filing.unavailable")}</span>}
            {!folder && modify && item.deviceOnly && object.id !== "projects" && (picker.places.computer || picker.places.drives.length > 0) &&
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setError(""); setReconnecting(item); }}>
                {t("filing.reconnect")}
              </Button>}
            {modify && <DirectoryMenu trigger={
              <Button size="sm" variant="ghost" disabled={busy} startIcon={<MoreHorizontal size={13} />}
                aria-label={t("filing.options", { name: folder?.name ?? label })} />
            }>
              {!item.primary && <>
                <Dropdown.ActionItem startIcon={<Star size={14} />} onClick={() => change(item, "primary")}>{t("filing.make_main")}</Dropdown.ActionItem>
                <Dropdown.ActionItem startIcon={<ArrowUp size={14} />} onClick={() => change(item, "up")}>{t("filing.up")}</Dropdown.ActionItem>
                <Dropdown.ActionItem startIcon={<ArrowDown size={14} />} onClick={() => change(item, "down")}>{t("filing.down")}</Dropdown.ActionItem>
              </>}
              <Dropdown.ActionItem startIcon={<Unlink size={14} />} onClick={() => change(item, "remove")}>{t("filing.remove")}</Dropdown.ActionItem>
            </DirectoryMenu>}
          </div>;
        })}
        {addFolder}
      </div>
      {creation && <RecordFolderPicker client={client} places={picker.places} target={{ ...target, clientId: creation.clientId }} clientStep={clientStep}
        busy={busy} error={error} clearError={() => setError("")} onSave={save}
        onClose={() => { if (!busy) { setCreation(null); setError(""); } }} />}
      {reconnecting && <FolderPickerDialog client={client} title={t("filing.reconnect")} reconnect={{ busy, error }}
        places={{ ...picker.places, legalStorage: false, sources: [] }}
        onClose={() => { setReconnecting(undefined); setError(""); }}
        onPick={folder => {
          const selection = selectionOf(folder);
          if (selection) void save({ ...target, action: "reconnect", selection, linkId: reconnecting.linkId, revision: reconnecting.revision });
        }} />}
      {!creation && !reconnecting && (error || query.error) && (
        <p className="bo-error" role="alert">
          {error || query.error?.message}
        </p>
      )}
      {picker.dialog}
    </LinkedProperty>
  );
}

/** A failed folder operation must never turn a successful record save into another create attempt. */
export async function provisionAfterCreate(
  client: LegalworkServerClient, state: BackOfficeDirectory, record: BackOfficeRecord, review?: (fieldId: string) => void, cache?: QueryClient,
) {
  const object = state.model.objects.find((o) => o.id === record.objectId);
  if (!object || state.model.templateVersion < 14 || !state.directoryId || record.archivedAt) return true;
  const fields = folderFields(object).filter((field) => field.automatic);
  if (!fields.length) return true;
  const name = String(record.values.name ?? "").trim();
  if (!name || name === t("back_office.untitled")) return false;
  if (
    record.objectId === "matters" &&
    fields.some((field) => field.requireClient) &&
    (!Array.isArray(record.values.clients) || record.values.clients.length !== 1)
  )
    return false;
  try {
    const workspace = (await client.listWorkspaces()).items.find((w) => w.workspaceType === "local");
    if (!workspace) return true;
    const { roots } = await client.storageRoots(workspace.id);
    for (const field of fields) {
      if (!roots.some((root) => root.writable && root.id === field.storageId)) continue;
      const clients = record.objectId === "matters" && record.values.clients;
      const clientId = Array.isArray(clients) && clients.length === 1 && typeof clients[0] === "string" ? clients[0] : undefined;
      const target = { directoryId: state.directoryId, expectedUserId: state.permissions.userId, recordId: record.id, fieldId: field.id, clientId };
      const { preview } = await client.folderFields(workspace.id, { ...target, action: "preview" });
      if (!preview?.locations[preview.targetIndex]) continue;
      if (preview.status !== "new") {
        if (review && (preview.status === "file" || preview.status === "folder")) {
          review(field.id);
          continue;
        }
        toast.info(preview.status === "folder" ? t("filing.existing_prompt") : preview.status === "file" ? t("filing.file_exists") : preview.error ?? t("filing.folder_limited"));
        continue;
      }
      await client.folderFields(workspace.id, { ...target, action: "provision", expectedPlan: preview.token });
      offerClientFolder(client, workspace.id, target, preview.existingClient, cache);
    }
  } catch (error) {
    toast.error(error instanceof Error ? error.message : t("filing.no_access"));
  }
  return true;
}
