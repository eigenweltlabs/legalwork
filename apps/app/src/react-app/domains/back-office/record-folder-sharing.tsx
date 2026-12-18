import { useState, type ReactNode } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { Folder } from "lucide-react";
import { folderFields, type BackOfficeObject } from "@legalwork/types/back-office";
import type { FolderFieldEntry, FolderFieldResult } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Switch } from "@/components/ui/switch";
import { t } from "@/i18n";
import { EmptyFolderConnections, type FolderDraft } from "../workspace/empty-folder-connections";
import { InfoNote } from "../workspace/project-folder-connections";
import { FolderKindIcon, onlyHere, useLegalStorage } from "../workspace/project-folder-picker";
import { folderFieldLabel } from "./labels";
import { folderFieldQuery, selectionOf } from "./record-folders";

type Change = Pick<FolderFieldEntry, "fieldId" | "linkId" | "revision" | "visibility">;

export function useRecordFolderSharing(props: {
  client: LegalworkServerClient;
  directoryId?: string;
  userId: string;
  recordId: string;
  localCopy?: boolean;
  object: BackOfficeObject;
  busy: boolean;
  /** A project's other content, after its folders. */
  content?: ReactNode;
}) {
  const { client, directoryId, userId, recordId, object } = props;
  const cache = useQueryClient();
  const fields = directoryId ? folderFields(object).map(field => ({
    field, target: { directoryId, expectedUserId: userId, recordId, fieldId: field.id, ...(props.localCopy && { localCopy: true }) },
  })) : [];
  const places = useLegalStorage(client, null, fields.length > 0);
  const options = fields.map(({ target }) => folderFieldQuery(client, places.workspaceId, target));
  const queries = useQueries({ queries: options });
  const [changes, setChanges] = useState<Change[]>([]);
  const [drafts, setDrafts] = useState<Record<string, FolderDraft | undefined>>({});
  const additions = fields.flatMap(({ field, target }, index) => {
    const draft = drafts[field.id];
    return draft ? [{ draft, target, index }] : [];
  });
  const rows = fields.flatMap(({ field }, index) => {
    const data = queries[index].data;
    return (data?.entries ?? []).map(entry => ({ entry, field, canShare: data?.canShare === true }));
  });

  // Withdraw links before widening the audience. Publish only after the new audience is saved.
  const save = async (savePeople: () => Promise<void>) => {
    if (!changes.length && !additions.length) return savePeople();
    if (!places.workspaceId || !directoryId) throw new Error(t("filing.load_failed"));
    const updated = new Map<string, FolderFieldResult>();
    try {
      for (const visibility of ["private", "inherited"]) {
        if (visibility === "inherited") await savePeople();
        for (const change of changes.filter(item => item.visibility === visibility)) {
          const { fieldId, linkId } = change;
          const index = fields.findIndex(({ field }) => field.id === fieldId);
          if (index < 0) throw new Error(t("filing.load_failed"));
          // Changing the main link can also advance its peers' revisions. Projects version the entire list.
          const peer = updated.get(fieldId)?.entries.find(item => item.linkId === linkId);
          const result = await client.folderFields(places.workspaceId, {
            ...fields[index].target, action: "change", change: change.visibility, linkId, revision: peer?.revision ?? change.revision,
          });
          updated.set(fieldId, result);
          cache.setQueryData(options[index].queryKey, result);
          setChanges(current => current.filter(item => item !== change));
        }
      }
      for (const { draft, target, index } of additions) {
        const selection = selectionOf(draft.folder);
        if (!selection) throw new Error(t("filing.unavailable"));
        const result = await client.folderFields(places.workspaceId, {
          ...target, action: "attach", selection, visibility: draft.shared ? "inherited" : "private",
        });
        cache.setQueryData(options[index].queryKey, result);
        setDrafts(current => ({ ...current, [target.fieldId]: undefined }));
      }
    } catch (error) {
      // Reload the actual switches after a conflict or partial save. A retry needs current revisions.
      setChanges([]);
      throw error;
    } finally {
      void cache.invalidateQueries({ queryKey: ["back-office", client.baseUrl, "folder-fields", directoryId, userId, recordId] });
      void cache.invalidateQueries({ queryKey: ["record-folders"] });
      void cache.invalidateQueries({ queryKey: ["storage-children"] });
      if (object.id === "projects") {
        void cache.invalidateQueries({ queryKey: ["project-folder-connections", client.baseUrl] });
        void cache.invalidateQueries({ queryKey: ["project-folder-access"] });
      }
    }
  };

  const pending = places.loading || queries.some(query => query.isLoading);
  const failed = queries.some(query => query.isError) || (!pending && !places.workspaceId);
  const section = fields.length || props.content ? (
    <section>
      <h3 className="mb-2 text-sm font-medium">{t("project_sync.scope_title")}</h3>
      <div className="rounded-xl border border-border">
        {fields.length > 0 && <div className="flex items-center gap-1.5 px-4 pt-3 pb-1 text-xs font-medium text-muted-foreground">
          {t("project_folders.connections_title")}
          <InfoNote label={t("project_folders.connections_about")}>{t(props.localCopy ? "filing.local_share_hint" : "filing.share_hint")}</InfoNote>
        </div>}
        {fields.length > 0 && failed && <p role="alert" className="px-4 py-2 text-sm text-destructive">{t("filing.load_failed")}</p>}
        {pending && !rows.length && <p className="px-4 py-2 text-sm text-muted-foreground">{t("projects.loading")}</p>}
        <ul className="divide-y divide-border">
          {rows.map(({ entry, field, canShare }) => {
            const { folder, location, linkId, fieldId, revision } = entry;
            const change = changes.find(item => item.fieldId === fieldId && item.linkId === linkId);
            const on = (change?.visibility ?? entry.visibility) === "inherited";
            const local = folder?.kind === "local" && !location;
            const deviceOnly = entry.deviceOnly ?? (local && onlyHere(places.drives, { ...folder, shared: entry.visibility === "inherited" }));
            const editable = entry.owned && canShare && (entry.visibility === "inherited" || (folder && !deviceOnly && !entry.personalOnly));
            const name = folder?.name ?? t("filing.unavailable");
            const root = places.roots.find(item => item.id === location?.storageId);
            const parent = location?.path.split("/").slice(0, -1).map(part => part.replace(/^~lw~[A-Za-z0-9_-]+~/, "")).join("/");
            const storage = root?.name ?? (local ? t("folders.on_computer") : folder?.kind === "legal-storage" ? t("files.legalwork_storage") : undefined);
            const label = [fields.length > 1 && folderFieldLabel(field), storage, parent].filter(Boolean).join(" · ");
            return (
              <li key={fieldId + ":" + linkId} className="flex min-h-12 items-center gap-3 px-4 py-2 text-sm">
                {folder ? <FolderKindIcon kind={folder.kind} provider={root?.provider} className="size-5" /> : <Folder className="size-5" />}
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{name}</span>
                  {label && <span className="truncate text-xs text-muted-foreground" title={label}>{label}</span>}
                </span>
                {editable ? (
                  <Switch checked={on} disabled={props.busy} aria-label={t("filing.share_named", { name })} aria-description={label}
                    onCheckedChange={checked => {
                      const visibility = checked ? "inherited" : "private";
                      setChanges(current => {
                        const next = current.filter(item => item.fieldId !== fieldId || item.linkId !== linkId);
                        if (entry.visibility !== visibility) next.push({ fieldId, linkId, revision, visibility });
                        return next;
                      });
                    }} />
                ) : <span className="shrink-0 text-xs text-muted-foreground">{t(on ? "filing.inherited" : deviceOnly ? "filing.device_only" : entry.personalOnly ? "filing.personal_only" : "filing.private")}</span>}
              </li>
            );
          })}
          {queries.flatMap(query => query.data?.legacy ?? []).map(folder => (
            <li key={folder.kind + folder.path} className="flex items-center gap-3 px-4 py-2 text-sm">
              <FolderKindIcon kind={folder.kind} className="size-5" />
              <span className="min-w-0 flex-1 truncate">{folder.name}</span>
              <span className="text-xs text-muted-foreground">{t("filing.original")}</span>
            </li>
          ))}
        </ul>
        {fields.map(({ field }, index) => {
          const { data, isError } = queries[index];
          if (!data || isError || (!drafts[field.id] && (data.entries.length || data.legacy?.length))) return null;
          return <EmptyFolderConnections key={field.id} client={client} workspaceId={places.workspaceId}
            field={fields.length > 1 ? folderFieldLabel(field) : undefined} draft={drafts[field.id]}
            disabled={props.busy} canShare={data.canShare === true}
            onChange={draft => setDrafts(current => ({ ...current, [field.id]: draft }))} />;
        })}
        {props.content}
      </div>
    </section>
  ) : null;
  return { section, dirty: changes.length > 0 || additions.length > 0, save };
}
