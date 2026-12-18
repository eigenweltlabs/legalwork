import { useMemo, useRef, type MouseEvent, type ReactNode } from "react";
import { useQueries, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { Folder, Loader2, Plus, TextCursorInput, Users, X } from "lucide-react";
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
import { browserPlace, folderPlaces, pickedAt, type PickedFolder, type useFolderPlaces } from "./project-folder-picker";

export type SearchField = "title" | "matters" | "clients";
type Places = ReturnType<typeof useFolderPlaces>;
type Option = { id: string; label: string; detail?: string; icon: ReactNode; iconLabel: string; action?: string; pick: () => void };
const norm = (value: string) => value.trim().normalize("NFC").toLocaleLowerCase();
const byName = (query: string, name: string) => norm(name) === norm(query) ? 0 : norm(name).startsWith(norm(query)) ? 1 : 2;

/** A field of the project form: a soft surface at rest, white with a hairline ring while in use. Its list opens right below it. */
/** A chosen record or folder inside a field. */
export const fieldChip = "inline-flex h-7 min-w-0 max-w-full cursor-default items-center gap-1.5 rounded-md bg-background ps-1.5 pe-0.5 text-sm shadow-[0_0_0_1px_var(--lw-border),0_1px_1px_rgb(0_0_0/0.03)]";
/**
 * Once a field holds something, its empty input is only a plus: a small box to click, which then
 * opens for typing without the plus. The input's box (group/plus) is w-7 until it has the focus.
 */
export const fieldPlusBox = "group/plus w-7 flex-none focus-within:w-full";
export const fieldPlusInput = "cursor-pointer rounded-md px-0 hover:bg-foreground/5 focus:cursor-text focus:px-2 focus:hover:bg-transparent";
export const fieldPlus = "pointer-events-none absolute start-1.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground group-focus-within/plus:hidden";
export const fieldSurface = "rounded-[var(--lw-radius-lg)] bg-foreground/[0.03] transition-[background-color,box-shadow] duration-150 hover:bg-foreground/[0.05] focus-within:bg-background focus-within:shadow-[0_0_0_1px_var(--lw-border-strong),0_1px_2px_rgb(0_0_0/0.04)] focus-within:hover:bg-background";
export const fieldActive = "bg-background shadow-[0_0_0_1px_var(--lw-border-strong),0_1px_2px_rgb(0_0_0/0.04)] hover:bg-background";
export const fieldPopup = "w-(--anchor-width) max-w-(--available-width) rounded-[var(--lw-radius-lg)] border border-border bg-popover shadow-[0_6px_20px_rgb(16_24_40/0.08)]";
const fieldOf = (input: HTMLElement | null) => input?.closest<HTMLElement>("[data-project-field]") ?? null;

// Index the configured roots and folders already browsed. A new search term never starts a drive walk.
function useFolderMatches(client: LegalworkServerClient | null, scope: string, places: Places, query: string, roots: { storageId: string; root: string }[]) {
  const cache = useQueryClient();
  const sources = client && query.length >= 2 ? folderPlaces(places) : [];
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
  const folders = useFolderMatches(props.client, scope, props.places, global ? query : "", props.roots);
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
        action: t("folders.connect_found"), pick: () => props.onMatter(record) });
    }
  }
  if (clientSource && !clients.placeholder) {
    const rows = clients.rows.filter(record => !record.archivedAt && !props.clientIds.includes(record.id)
      && words.every(word => norm(recordName(record)).includes(word)));
    rows.sort((a, b) => byName(query, recordName(a)) - byName(query, recordName(b)));
    for (const record of rows.slice(0, limit)) {
      options.push({ id: record.id, label: recordName(record), iconLabel: t("back_office.clients.singular"), icon: <Users />,
        action: t("folders.connect_found"), pick: () => props.onClient(record) });
    }
  }
  for (const folder of folders.matches.filter(item => !props.folderKeys.includes(folderKey(item))).slice(0, limit)) {
    options.push({ id: folderKey(folder), label: folder.name, detail: folder.location, icon: <Folder />,
      iconLabel: t("back_office.field_type.folder"), action: t("folders.connect_found"), pick: () => props.onFolder(folder) });
  }
  const loading = Boolean(active && (!ready || matterSource && (matters.pending || matters.placeholder) || clientSource && (clients.pending || clients.placeholder) || folders.loading));
  const failed = Boolean(matterSource && matters.error || clientSource && clients.error);
  const exact = options.findIndex(item => norm(item.label) === norm(query));
  if (create && query && !loading && !failed && exact < 0) {
    options.unshift({ id: "create", icon: <Plus />, label: query, action: t("files.create"),
      iconLabel: t(active === "matters" ? "projects.new.matter" : "projects.new.client"), pick: () => create(query) });
  } else if (global && options.length) {
    // The name as typed comes first, unless a suggestion has exactly that name.
    if (exact < 0) options.unshift({ id: "typed", icon: <TextCursorInput />, label: query, iconLabel: t("projects.name"), pick: () => undefined });
    else options.unshift(...options.splice(exact, 1));
  }
  return { options, loading, failed };
}

export function ProjectSearchInput({ id, field, label, value, placeholder, plus, onChange, active, onActive, results }: {
  field: SearchField; label: string; value: string; placeholder: string; onChange: (value: string) => void;
  active?: SearchField; onActive: (field?: SearchField) => void; results: ReturnType<typeof useProjectSuggestions>;
  id?: string;
  /** Show only a plus instead of the placeholder, once the field holds something. */
  plus?: boolean;
}) {
  const title = field === "title";
  const input = useRef<HTMLInputElement>(null);
  const { options, loading, failed } = results;
  const show = active === field && (options.length > 0 || !title && (loading || failed || !!value.trim()));
  const collapsed = plus && !value;
  return <div data-plus={collapsed || undefined} className={cn("relative min-w-0 flex-1", collapsed && fieldPlusBox)}>
    <Autocomplete items={options.map(item => item.id)} filter={null} value={value} open={show} autoHighlight="always"
      onOpenChange={open => { if (open) onActive(field); else if (active === field) onActive(); }}
      onValueChange={(next, details) => {
        if (details.reason === "item-press") return;
        onChange(next); onActive(field);
      }}>
      <AutocompleteInput ref={input} id={id} autoFocus={title} aria-label={label} placeholder={plus ? "" : placeholder} autoComplete="off"
        // Focus coming back from the list after a choice keeps it closed.
        onFocus={event => { if (!(event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-slot=autocomplete-popup]"))) onActive(field); }}
        onClick={() => onActive(field)} onBlur={() => { if (active === field) onActive(); }}
        maxLength={120}
        className={cn(
          "w-full truncate rounded-none border-0 bg-transparent px-2 shadow-none hover:enabled:border-transparent focus-visible:ring-0 placeholder:text-muted-foreground",
          title ? "h-10 text-lg font-semibold tracking-tight md:text-lg" : "h-7 text-sm",
          collapsed && fieldPlusInput,
        )} />
      {collapsed && <Plus className={fieldPlus} aria-hidden />}
      <AutocompletePopup anchor={() => fieldOf(input.current)} sideOffset={6} className={fieldPopup}>
        <AutocompleteList className="max-h-64 overflow-y-auto">
          {options.map(item => <AutocompleteItem key={item.id} value={item.id} className="min-w-0 cursor-pointer gap-2.5 rounded-md px-2 py-1.5"
            onClick={() => { onActive(); item.pick(); }}>
            <span role="img" aria-label={item.iconLabel} className="grid size-5 shrink-0 place-items-center text-muted-foreground [&_svg]:size-4">{item.icon}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate">{item.label}</span>
              {item.detail && <span className="block truncate text-xs text-muted-foreground">{item.detail}</span>}
            </span>
            {item.action && <span className="shrink-0 text-xs text-muted-foreground">{item.action}</span>}
          </AutocompleteItem>)}
          {loading && <div role="status" className="flex justify-center p-2"><Loader2 className="size-4 animate-spin text-muted-foreground" /></div>}
          {!options.length && !loading && <div className="px-2 py-1.5 text-sm text-muted-foreground">
            {t(failed ? "projects.connections.unavailable" : "back_office.no_matches")}
          </div>}
        </AutocompleteList>
      </AutocompletePopup>
    </Autocomplete>
  </div>;
}

/** Clicking the field's free space types into it, as in any text field. */
export function focusField(event: MouseEvent<HTMLElement>) {
  if (event.target === event.currentTarget) event.currentTarget.querySelector("input")?.focus();
}

export function ProjectRecordInput({ choices, loading, onRemove, children }: {
  choices: RecordChoice[]; loading?: boolean; onRemove: (id: string) => void; children: ReactNode;
}) {
  return <div data-project-field="" onClick={focusField}
    className={cn(fieldSurface, "flex min-h-9 min-w-0 cursor-text flex-wrap items-center gap-1 p-1")}>
    {loading && <Loader2 className="mx-1.5 size-4 animate-spin text-muted-foreground" />}
    {choices.map(({ record, fresh }) => <ConnectedRecord key={record.id} record={record} fresh={fresh}
      onRemove={() => onRemove(record.id)} />)}
    <div className={cn("min-w-0", choices.length ? "flex-[1_1_6rem] [&:has([data-plus]):not(:focus-within)]:flex-none" : "flex-[1_1_10rem]")}>{children}</div>
  </div>;
}

function ConnectedRecord({ record, fresh, onRemove }: { record: BackOfficeRecord; fresh?: boolean; onRemove: () => void }) {
  const name = recordName(record);
  return <span className={fieldChip}>
    <RecordAvatar size="xs" shape="square" name={name} colorSeed={record.id} />
    <span className="truncate" title={name}>{name}</span>
    {fresh && <span className="text-xs text-muted-foreground">{t("review.column_new")}</span>}
    <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label={t("project_folders.remove_named", { name })} onClick={onRemove}><X /></Button>
  </span>;
}
