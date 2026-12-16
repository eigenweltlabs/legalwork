import { toast } from "@/components/ui/sonner";
import type { BackOfficeRecord } from "@legalwork/types/back-office";
import type { BackOfficeDirectory } from "./api";
import { useState } from "react";
import { Link } from "react-router-dom";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Folder, FolderPlus, Link2, Lock, MoreHorizontal, Plus, Star, Unlink } from "lucide-react";
import { Dropdown } from "twenty-ui/components/navigation";
import { Button } from "twenty-ui/primitives/input";
import { DirectoryDialog, DirectoryMenu } from "./twenty-controls";
import { LinkedProperty } from "./linked-property";
import { folderFields, type BackOfficeObject, type FolderField } from "@legalwork/types/back-office";
import type { FolderFieldRequest, FolderFieldEntry, FolderLocation, StorageRoot } from "@legalwork/types/file-storage";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { openDesktopPath } from "@/app/lib/desktop";
import { t } from "@/i18n";
import { folderFieldLabel } from "./labels";
import { useFolderPicker, type PickedFolder } from "../workspace/project-folder-picker";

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

function folderError(cause: unknown) {
  if (cause instanceof LegalworkServerError) {
    if (cause.code === "folder_client_required") return t("filing.client_required");
    if (cause.code === "folder_plan_changed") return t("filing.path_changed");
  }
  return cause instanceof Error && cause.message ? cause.message : t("storage.failed");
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
  recordId: string;
  object: BackOfficeObject;
  clientChoices: { id: string; name: string }[];
  editable: boolean;
  localCopy?: boolean;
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
        <Field key={JSON.stringify([props.directoryId, props.userId, props.recordId, field.id])} {...props} field={field} />
      ))}
    </>
  );
}
function Field({ client, field, directoryId, userId, recordId, editable: recordEditable, clientChoices, localCopy }: Props & { field: FolderField }) {
  const cache = useQueryClient();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const target = { directoryId, expectedUserId: userId, recordId, fieldId: field.id, ...(localCopy && { localCopy }) };
  const picker = useFolderPicker({
    client,
    workspaceId: null,
    onPick: (folder) => {
      const selection = selectionOf(folder);
      if (selection) void save({ ...target, action: "attach", selection });
    },
  });
  const workspaceId = picker.places.workspaceId;
  const options = folderFieldQuery(client, workspaceId, target);
  const query = useQuery({ ...options, refetchInterval: 30_000 });
  const editable = recordEditable && query.data?.canShare === true;
  // Only an explicit click requests a preview. Background refreshes must not change the path being confirmed.
  const review = useMutation({
    retry: false, networkMode: "always", gcTime: 0,
    mutationFn: async (clientId?: string) => {
      if (!workspaceId) throw new Error(t("storage.failed"));
      const { preview } = await client.folderFields(workspaceId, { ...target, action: "preview", clientId });
      if (!preview) throw new Error(t("storage.failed"));
      // Older servers only return the paths in creation order. The matter comes first in Matter / Client.
      const location = preview.locations[preview.targetIndex ?? (field.layout === "matter-client" ? 0 : preview.locations.length - 1)];
      if (!location) throw new Error(t("filing.already_linked"));
      return { location, token: preview.token };
    },
  });
  const preview = (clientId?: string) => {
    setError("");
    review.mutate(clientId);
  };
  const closeReview = () => {
    if (busy) return;
    review.reset();
    setError("");
  };
  const save = async (input: FolderFieldRequest) => {
    if (!workspaceId || busy) return;
    setBusy(true);
    setError("");
    try {
      cache.setQueryData(options.queryKey, await client.folderFields(workspaceId, input));
      if (input.action === "provision") review.reset();
      for (const key of ["storage-children", "record-folders"]) void cache.invalidateQueries({ queryKey: [key] });
    } catch (cause) {
      setError(folderError(cause));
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
  const plan = review.data;
  const reviewError = error || (review.error && folderError(review.error));
  const missingClient = review.error instanceof LegalworkServerError && review.error.code === "folder_client_required";
  const addFolder = allowLink && (
    <DirectoryMenu align="start" trigger={
      <Button size="sm" variant="ghost" disabled={busy || !workspaceId || query.isLoading}
        aria-label={existing ? t("filing.link") : t("filing.link_or_create")} startIcon={<Plus size={14} />}>
        {!existing && <span className="bo-muted">{t("filing.link_or_create")}</span>}
      </Button>
    }>
      <Dropdown.ActionItem disabled={!picker.available} startIcon={<Link2 size={14} />} onClick={() => void picker.choose()}>
        {t("filing.link")}
      </Dropdown.ActionItem>
      {!existing && (clientChoices.length > 1 ? clientChoices.map(client => (
        <Dropdown.ActionItem key={client.id} startIcon={<FolderPlus size={14} />}
          onClick={() => preview(client.id)}>
          {t("filing.create_for", { name: client.name })}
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
            ) : <span className="bo-muted" title={title}>{t("filing.unavailable")}</span>}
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
      {!review.isIdle && (
        <DirectoryDialog title={t("filing.create")} onClose={closeReview}>
          {review.isPending && <p role="status" className="bo-muted">{t("common.loading")}</p>}
          {plan && <div className="bo-folder-plan">
            <span className="bo-muted">{t("filing.path")}</span>
            <div><FolderPlus size={15} aria-hidden /><span>{folderPath(plan.location, picker.places.roots)}</span></div>
          </div>}
          {reviewError && <p className="bo-error bo-folder-error" role="alert">{reviewError}</p>}
          <div className="bo-modal-footer bo-folder-footer">
            <Button size="sm" variant="ghost" disabled={busy} onClick={closeReview}>
              {t(reviewError ? "common.close" : "common.cancel")}
            </Button>
            {reviewError ? !missingClient && (
              <Button size="sm" onClick={() => preview(review.variables)}>{t("back_office.history.retry")}</Button>
            ) : plan && (
              <Button size="sm" variant="solid" color="accent" disabled={busy} onClick={() => void save({
                ...target, action: "provision", clientId: review.variables, expectedPlan: plan.token,
              })}>{t(busy ? "filing.creating" : "filing.create")}</Button>
            )}
          </div>
        </DirectoryDialog>
      )}
      {review.isIdle && (error || query.error) && (
        <p className="bo-error" role="alert">
          {error || query.error?.message}
        </p>
      )}
      {picker.dialog}
    </LinkedProperty>
  );
}

/** A failed folder operation must never turn a successful record save into another create attempt. */
export async function provisionAfterCreate(client: LegalworkServerClient, state: BackOfficeDirectory, record: BackOfficeRecord) {
  const object = state.model.objects.find((o) => o.id === record.objectId);
  if (!object || state.model.templateVersion < 14 || !state.directoryId || record.archivedAt) return true;
  const fields = folderFields(object).filter((field) => field.automatic);
  if (!fields.length) return true;
  if (
    record.objectId === "matters" &&
    fields.some((field) => field.requireClient) &&
    (!Array.isArray(record.values.clients) || !record.values.clients.length)
  )
    return false;
  try {
    const workspace = (await client.listWorkspaces()).items.find((w) => w.workspaceType === "local");
    if (!workspace) return true;
    const { roots } = await client.storageRoots(workspace.id);
    for (const field of fields) {
      if (!roots.some((root) => root.writable && root.id === field.storageId)) continue;
      await client.folderFields(workspace.id, {
        action: "provision",
        directoryId: state.directoryId,
        expectedUserId: state.permissions.userId,
        recordId: record.id,
        fieldId: field.id,
      });
    }
  } catch (error) {
    toast.error(error instanceof Error ? error.message : t("filing.no_access"));
  }
  return true;
}
