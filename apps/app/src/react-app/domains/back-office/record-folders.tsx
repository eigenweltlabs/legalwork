import { toast } from "@/components/ui/sonner";
import type { BackOfficeRecord } from "@legalwork/types/back-office";
import type { BackOfficeDirectory } from "./api";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Folder, Lock, Star, Unlink } from "lucide-react";
import { folderFields, type BackOfficeObject, type FolderField } from "@legalwork/types/back-office";
import type { FolderFieldRequest, FolderFieldEntry } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { openDesktopPath } from "@/app/lib/desktop";
import { t } from "@/i18n";
import { folderFieldLabel } from "./labels";
import { useFolderPicker, type PickedFolder } from "../workspace/project-folder-picker";

export function selectionOf(folder: PickedFolder) {
  if (folder.selection) return folder.selection;
  if (folder.input.kind === "local") return { localPath: folder.input.path };
  if (folder.input.kind === "cloud") return { storageId: folder.input.connectionId, path: folder.input.path };
  if (folder.storagePath) return { storageId: "firm", path: folder.storagePath };
}
export function Visibility({
  value,
  onChange,
  disabled,
}: {
  value: FolderField["visibility"];
  onChange: (next: FolderField["visibility"]) => void;
  disabled?: boolean;
}) {
  return (
    <select
      className="max-w-full rounded border border-border bg-background px-2 py-1 text-xs"
      aria-label={t("filing.privacy")}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value === "private" ? "private" : "inherited")}
    >
      <option value="private">{t("filing.private")}</option>
      <option value="inherited">{t("filing.inherited")}</option>
    </select>
  );
}
type Props = {
  client: LegalworkServerClient;
  directoryId: string;
  userId: string;
  recordId: string;
  object: BackOfficeObject;
  clientChoices: { id: string; name: string }[];
  editable: boolean;
};
export function RecordFolders(props: Props) {
  return (
    <>
      {folderFields(props.object).map((field) => (
        <Field key={field.id} {...props} field={field} />
      ))}
    </>
  );
}
function Field({ client, field, directoryId, userId, recordId, editable: recordEditable, clientChoices }: Props & { field: FolderField }) {
  const cache = useQueryClient();
  const [clientId, setClientId] = useState("");
  const [requested, setVisibility] = useState(field.visibility);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const target = { directoryId, expectedUserId: userId, recordId, fieldId: field.id };
  const picker = useFolderPicker({
    client,
    workspaceId: null,
    onPick: (folder) => {
      const selection = selectionOf(folder);
      if (selection) void save({ ...target, action: "attach", visibility, selection });
    },
  });
  const workspaceId = picker.places.workspaceId;
  const queryKey = ["back-office", client.baseUrl, "folder-fields", directoryId, userId, recordId, field.id];
  const query = useQuery({
    queryKey,
    refetchInterval: 30_000,
    queryFn: () => client.folderFields(workspaceId!, { ...target, action: "list" }),
    enabled: Boolean(workspaceId),
    retry: false,
  });
  const editable = recordEditable && query.data?.canShare === true;
  const visibility = editable ? requested : "private";
  const save = async (input: FolderFieldRequest) => {
    if (!workspaceId || busy) return;
    setBusy(true);
    setError("");
    try {
      cache.setQueryData(queryKey, await client.folderFields(workspaceId, input));
      for (const key of ["storage-children", "record-folders"]) void cache.invalidateQueries({ queryKey: [key] });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("storage.failed"));
      void query.refetch();
    } finally {
      setBusy(false);
    }
  };
  const change = (item: FolderFieldEntry, change: Extract<FolderFieldRequest, { action: "change" }>["change"]) =>
    void save({ ...target, action: "change", change, linkId: item.linkId, revision: item.revision });
  const entries = query.data?.entries ?? [];
  const existing = entries.some((item) => item.visibility === visibility);
  return (
    <section className="space-y-2 py-2 text-sm">
      <h3 className="font-medium">{folderFieldLabel(field)}</h3>
      {query.data?.legacy?.map((folder) => (
        <div key={folder.kind + folder.path} className="flex items-center gap-2 text-xs">
          <Folder size={14} />
          {folder.kind === "local" ? (
            <button type="button" className="truncate hover:underline" onClick={() => void openDesktopPath(folder.path)}>
              {folder.path}
            </button>
          ) : (
            <Link
              className="truncate hover:underline"
              to={
                "/files?" + new URLSearchParams({ root: folder.kind === "legal-storage" ? "firm" : folder.connectionId, path: folder.path })
              }
            >
              {folder.path}
            </Link>
          )}
          <span className="text-muted-foreground">{t("filing.original")}</span>
        </div>
      ))}
      {entries.map((item) => {
        const { folder, location } = item;
        const path = location
          ? [
              picker.places.roots.find((r) => r.id === location.storageId)?.name ?? location.storageId,
              location.path.replace(/(^|\/)~lw~[A-Za-z0-9_-]+~/g, "$1"),
            ]
              .filter(Boolean)
              .join(" / ")
          : folder?.path;
        const local = folder?.kind === "local" && !location;
        const modify = item.visibility === "private" ? item.owned : editable;
        return (
          <div key={item.linkId} className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-2 text-xs">
            {item.visibility === "private" ? <Lock size={14} /> : <Folder size={14} />}
            {location ? (
              <Link
                className="min-w-0 flex-1 truncate hover:underline"
                title={path}
                to={"/files?" + new URLSearchParams({ root: location.storageId, path: location.path })}
              >
                {path}
              </Link>
            ) : local ? (
              <button className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => void openDesktopPath(folder.path)}>
                {path}
              </button>
            ) : (
              <span>{t("filing.unavailable")}</span>
            )}
            {item.primary && <span className="text-muted-foreground">{t("filing.main")}</span>}
            <Visibility
              value={item.visibility}
              disabled={!editable || !item.owned || busy || item.deviceOnly || local || location?.storageId.startsWith("disk:")}
              onChange={(next) => change(item, next)}
            />
            {modify && (
              <div className="flex items-center gap-2">
                {!item.primary && (
                  <>
                    <button type="button" disabled={busy} title={t("filing.make_main")} onClick={() => change(item, "primary")}>
                      <Star size={14} />
                    </button>
                    <button type="button" disabled={busy} title={t("filing.up")} onClick={() => change(item, "up")}>
                      <ArrowUp size={14} />
                    </button>
                    <button type="button" disabled={busy} title={t("filing.down")} onClick={() => change(item, "down")}>
                      <ArrowDown size={14} />
                    </button>
                  </>
                )}
                <button type="button" disabled={busy} title={t("filing.remove")} onClick={() => change(item, "remove")}>
                  <Unlink size={14} />
                </button>
              </div>
            )}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <Visibility value={visibility} onChange={setVisibility} disabled={busy || !editable} />
        <button
          type="button"
          className="hover:underline"
          disabled={busy || !workspaceId || !picker.available || (!field.multiple && existing)}
          onClick={() => void picker.choose()}
        >
          {t("filing.link")}
        </button>
        {!existing && clientChoices.length > 1 && (
          <select
            className="rounded border border-border bg-background p-1"
            aria-label={t("filing.choose_client")}
            value={clientId}
            onChange={(event) => setClientId(event.target.value)}
          >
            <option value="">{t("filing.choose_client")}</option>
            {clientChoices.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        )}
        {!existing && !query.data?.legacy?.length && (
          <button
            type="button"
            className="hover:underline"
            disabled={busy || !workspaceId || (clientChoices.length > 1 && !clientId)}
            onClick={() => void save({ ...target, action: "provision", visibility, clientId: clientId || undefined })}
          >
            {t("filing.create")}
          </button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t("filing.hint")}</p>
      {(error || query.error) && (
        <p className="bo-error" role="alert">
          {error || query.error?.message}
        </p>
      )}
      {picker.dialog}
    </section>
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
