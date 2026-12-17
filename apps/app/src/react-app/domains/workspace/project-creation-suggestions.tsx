import { useMemo, type ReactNode } from "react";
import { useQueries, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { Folder, Loader2, Plus, Users, X } from "lucide-react";
import type { BackOfficeRecord } from "@legalwork/types/back-office";
import type { StoragePage } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Autocomplete, AutocompleteInput, AutocompleteItem, AutocompleteList, AutocompletePopup } from "@/components/ui/autocomplete";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { RecordAvatar } from "../back-office/record-colors";
import { ObjectIcon } from "../back-office/object-icon";
import { useDebounced, useSearchedRecords, type RecordSource } from "../back-office/record-pages";
import { matterPickerOptions, recentMatterIds } from "./matter-picker-options";
import { folderKey } from "./project-creation-folders";
import { recordName, type RecordChoice } from "./project-creation-record-picker";
import { browserPlace, pickedAt, type PickedFolder, type Place, type useFolderPlaces } from "./project-folder-picker";

export type SearchField = "title" | "matters" | "clients" | "folders";
type Places = ReturnType<typeof useFolderPlaces>;
type Option = { id: string; label: string; detail?: string; icon: ReactNode; iconLabel: string; create?: boolean; pick: () => void };
const norm = (value: string) => value.trim().normalize("NFC").toLocaleLowerCase();
const byName = (query: string, name: string) => norm(name) === norm(query) ? 0 : norm(name).startsWith(norm(query)) ? 1 : 2;

// Index the configured roots and folders already browsed. A new search term never starts a drive walk.
function useFolderMatches(client: LegalworkServerClient | null, scope: string, places: Places, query: string, roots: { storageId: string; root: string }[]) {
  const cache = useQueryClient();
  const sources: Place[] = [];
  if (client && query.length >= 2) {
    if (places.legalStorage) sources.push({ kind: "legal-storage" });
    for (const root of places.drives) sources.push({ kind: "drive", root });
    for (const source of places.sources) sources.push({ kind: "cloud", source });
  }
  const indexes = useQueries({ queries: sources.map(place => {
    const location = browserPlace(place, places.workspaceId);
    const { workspaceId, storageId } = location;
    const paths = [...new Set(["", ...roots.filter(item => item.storageId === storageId).map(item => item.root)])];
    return {
      queryKey: ["project-folder-suggestions", scope, workspaceId, storageId, paths],
      enabled: !!workspaceId, staleTime: 30_000, gcTime: 30_000, retry: false,
      queryFn: async () => {
        const pages = new Map<string, StoragePage[]>();
        for (const [key, list] of cache.getQueriesData<InfiniteData<StoragePage>>({
          queryKey: ["storage-children", workspaceId, storageId], predicate: query => !query.state.isInvalidated,
        })) {
          if (typeof key[3] === "string" && list) pages.set(key[3], list.pages);
        }
        // Keep the browser's paginated queries intact, including their next-page cursors.
        await Promise.all(paths.map(async path => {
          if (pages.has(path)) return;
          try { pages.set(path, [await client!.storageChildren(workspaceId, storageId, path)]); }
          catch { /* An unavailable root must not hide matches from the other locations. */ }
        }));
        const folders = new Map<string, { name: string; folder: PickedFolder }>();
        for (const list of pages.values()) {
          for (const page of list) {
            for (const entry of page.entries) {
              if (entry.kind !== "folder" || entry.limited || entry.permission === "limited" || (place.kind === "legal-storage" && !entry.id)) continue;
              const folder = pickedAt(place, location, { folder: entry, info: entry });
              folders.set(folderKey(folder), { name: norm(folder.name), folder });
            }
          }
        }
        return [...folders.values()];
      },
    };
  }) });
  const words = norm(query).split(/\s+/);
  const matches = indexes.flatMap(index => (index.data ?? []).filter(item => words.every(word => item.name.includes(word))).map(item => item.folder));
  matches.sort((a, b) => byName(query, a.name) - byName(query, b.name));
  return { matches, loading: indexes.some(index => index.isFetching) };
}

export function useProjectSuggestions(props: {
  active?: SearchField; term: string; source?: RecordSource; scope: string; client: LegalworkServerClient | null;
  places: Places; roots: { storageId: string; root: string }[]; matterIds: string[]; clientIds: string[]; folderKeys: string[];
  onMatter: (record: BackOfficeRecord) => void; onClient: (record: BackOfficeRecord) => void; onFolder: (folder: PickedFolder) => void;
  create?: (name: string) => void;
}) {
  const { active, source, scope, create } = props;
  const text = props.term.trim();
  const settled = useDebounced(text, 180);
  const ready = text === settled;
  const global = active === "title" && Boolean(text);
  const query = ready ? text : "";
  const matterSource = (active === "matters" || global) && ready ? source : undefined;
  const clientSource = (active === "clients" || global) && ready ? source : undefined;
  const matters = useSearchedRecords(matterSource, { objectId: "matters", query, limit: 25 });
  const clients = useSearchedRecords(clientSource, { objectId: "clients", query, limit: 25 });
  const folders = useFolderMatches(props.client, scope, props.places, global || active === "folders" ? query : "", props.roots);
  const recent = useMemo(() => recentMatterIds(scope), [scope]);
  const options: Option[] = [];
  const words = norm(query).split(/\s+/);
  const limit = global ? 3 : 12;
  if (matterSource && !matters.placeholder) {
    const rows = matterPickerOptions(matters.rows, query, recent, matters.linked)
      .filter(({ record }) => !props.matterIds.includes(record.id));
    rows.sort((a, b) => byName(query, recordName(a.record)) - byName(query, recordName(b.record)));
    for (const { record, clientNames, reference } of rows.slice(0, limit)) {
      options.push({ id: record.id, label: recordName(record), icon: <ObjectIcon id="matters" />,
        iconLabel: t("back_office.matters.singular"), detail: [...clientNames, reference].filter(Boolean).join(" · "),
        pick: () => props.onMatter(record) });
    }
  }
  if (clientSource && !clients.placeholder) {
    const rows = clients.rows.filter(record => !record.archivedAt && !props.clientIds.includes(record.id)
      && words.every(word => norm(recordName(record)).includes(word)));
    rows.sort((a, b) => byName(query, recordName(a)) - byName(query, recordName(b)));
    for (const record of rows.slice(0, limit)) {
      options.push({ id: record.id, label: recordName(record), iconLabel: t("back_office.clients.singular"), icon: <Users />,
        pick: () => props.onClient(record) });
    }
  }
  for (const folder of folders.matches.filter(item => !props.folderKeys.includes(folderKey(item))).slice(0, limit)) {
    options.push({ id: folderKey(folder), label: folder.name, detail: folder.location, icon: <Folder />,
      iconLabel: t("back_office.field_type.folder"), pick: () => props.onFolder(folder) });
  }
  const loading = Boolean(active && (!ready || matterSource && (matters.pending || matters.placeholder) || clientSource && (clients.pending || clients.placeholder) || folders.loading));
  const failed = Boolean(matterSource && matters.error || clientSource && clients.error);
  if (create && query && !loading && !failed && !options.some(item => norm(item.label) === norm(query))) {
    options.unshift({ id: "create", icon: <Plus />, label: query, create: true,
      iconLabel: t(active === "matters" ? "projects.new.matter" : "projects.new.client"), pick: () => create(query) });
  }
  return { options, loading, failed };
}

export function ProjectSearchInput({ id, field, label, value, placeholder, onChange, active, onActive, results }: {
  field: SearchField; label: string; value: string; placeholder: string; onChange: (value: string) => void;
  active?: SearchField; onActive: (field?: SearchField) => void; results: ReturnType<typeof useProjectSuggestions>;
  id?: string;
}) {
  const title = field === "title";
  const { options, loading, failed } = results;
  const show = active === field && (options.length > 0 || !title && (loading || failed || !!value.trim()));
  return <div className="min-w-0 flex-1">
    <Autocomplete filter={null} value={value} open={show}
      onOpenChange={open => { if (open) onActive(field); else if (active === field) onActive(); }}
      onValueChange={(next, details) => {
        if (details.reason === "item-press") return;
        onChange(next); onActive(field);
      }}>
      <AutocompleteInput id={id} autoFocus={title} aria-label={label} placeholder={placeholder} autoComplete="off"
        onFocus={() => onActive(field)} onClick={() => onActive(field)}
        onBlur={() => { if (active === field) onActive(); }}
        maxLength={field === "folders" ? 512 : 120}
        className={cn(
          "w-full truncate rounded-md border-0 bg-transparent px-0 shadow-none focus-visible:ring-0",
          title
            ? "h-11 text-2xl font-semibold tracking-tight placeholder:text-muted-foreground/65 md:text-2xl"
            : "h-9 text-sm placeholder:text-muted-foreground/80 focus:placeholder:text-muted-foreground/60",
        )} />
      <AutocompletePopup className="w-[max(var(--anchor-width),20rem)] overflow-hidden rounded-xl border-border shadow-lg">
        <AutocompleteList className="max-h-64 overflow-y-auto">
          {options.map(item => <AutocompleteItem key={item.id} value={item.id} className="min-w-0 cursor-pointer gap-2.5 rounded-lg px-2.5 py-1.5"
            onClick={() => { onActive(); item.pick(); }}>
            <span role="img" aria-label={item.iconLabel} className="grid size-6 shrink-0 place-items-center text-muted-foreground [&_svg]:size-4">{item.icon}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{item.label}</span>
              {item.detail && <span className="block truncate text-xs text-muted-foreground">{item.detail}</span>}
            </span>
            <span className="shrink-0 text-xs font-medium text-muted-foreground">{t(item.create ? "files.create" : "folders.connect_found")}</span>
          </AutocompleteItem>)}
          {loading && <div role="status" className="flex justify-center p-2"><Loader2 className="size-4 animate-spin text-muted-foreground" /></div>}
          {!options.length && !loading && <div className="p-3 text-sm text-muted-foreground">
            {t(failed ? "projects.connections.unavailable" : field === "folders" ? "projects.new.no_folders" : "back_office.no_matches")}
          </div>}
        </AutocompleteList>
      </AutocompletePopup>
    </Autocomplete>
  </div>;
}

export function ProjectRecordInput({ choices, loading, onRemove, children }: {
  choices: RecordChoice[]; loading?: boolean; onRemove: (id: string) => void; children: ReactNode;
}) {
  return <div className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1">
    {loading && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
    {choices.map(({ record, fresh }) => <ConnectedRecord key={record.id} record={record} fresh={fresh}
      onRemove={() => onRemove(record.id)} />)}
    <div className="min-w-0 flex-[1_1_10rem]">{children}</div>
  </div>;
}

function ConnectedRecord({ record, fresh, onRemove }: { record: BackOfficeRecord; fresh?: boolean; onRemove: () => void }) {
  const name = recordName(record);
  return <span className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md bg-foreground/5 ps-1.5 pe-0.5 text-sm">
    <RecordAvatar size="xs" shape="square" name={name} colorSeed={record.id} />
    <span className="truncate" title={name}>{name}</span>
    {fresh && <span className="text-xs text-muted-foreground">{t("review.column_new")}</span>}
    <Button type="button" variant="ghost" size="icon-xs" aria-label={t("project_folders.remove_named", { name })} onClick={onRemove}><X /></Button>
  </span>;
}
