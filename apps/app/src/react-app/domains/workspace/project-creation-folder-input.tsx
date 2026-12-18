import { Fragment, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Popover } from "@base-ui/react/popover";
import { ArrowUp, Check, ChevronRight, Eye, Folder, FolderPlus, Info, Laptop, Loader2, Lock, Plus, X } from "lucide-react";
import { pickDirectory } from "@/app/lib/desktop";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { useFolderNameCheck } from "../files/folder-browser";
import { folderCrumbs, folderError } from "../files/folder-plan";
import { useStorageFolder } from "../files/storage-folder-picker";
import {
  destinationOf, folderKey, pathLabel, type Filing, type FolderChip, type Preview, type ProjectFolderChoice,
} from "./project-creation-folders";
import { entryFolder, foldFolder, folderSource, useInlineFolderSearch, type FolderSource } from "./project-creation-folder-search";
import { fieldActive, fieldPopup, fieldSurface, focusField } from "./project-creation-suggestions";
import {
  computerFolder, folderNameFrom, folderPlaces, FolderKindIcon, pickedAt, plannedAt, type PickedFolder, type useFolderPlaces,
} from "./project-folder-picker";

/** `made` counts the new folders at the end of `path`. They are created with the project. */
type Editor = { key?: string; source?: FolderSource; path: string; name: string | null; made?: number };
type Action = {
  label: string; detail?: string; icon: ReactNode; kind?: "folder";
  select: () => void; browse?: () => void; group?: string;
};
/** A matter without a folder: the folder its settings suggest, or why there is none. */
type Offer = { key: string; name: string; preview?: Preview; hint?: string };
type Props = {
  client: LegalworkServerClient; scope: string; places: ReturnType<typeof useFolderPlaces>; inputId?: string;
  roots: { storageId: string; root: string }[]; rows: FolderChip[]; offers: Offer[]; suggestions: PickedFolder[];
  legacyStorage: boolean; onOpen: () => void; onMain: (key: string) => void; onRemove: (key: string) => void;
  onChoose: (choice: ProjectFolderChoice | Filing, replace?: string) => boolean;
};

function FolderRow({ row, main, editing, edit, remove }: {
  row: FolderChip; main: boolean; editing: boolean; edit: () => void; remove: () => void;
}) {
  const full = [row.location, row.name].filter(Boolean).join(" / ");
  return <div className={cn("flex h-7 min-w-0 cursor-default items-center gap-1.5 rounded-md ps-2 pe-0.5 text-sm hover:bg-foreground/[0.04]",
    editing && "bg-foreground/[0.05]")}>
    <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:underline" title={full}
      aria-haspopup="listbox" aria-expanded={editing} onClick={edit}>
      <Folder className="size-4 shrink-0 text-muted-foreground" />
      {/* A long location shortens before the folder name. */}
      <span className="flex min-w-0">
        {row.location && <span className="truncate text-muted-foreground">{row.location}</span>}
        <span className="max-w-[75%] shrink-0 overflow-hidden text-ellipsis whitespace-pre">
          {row.location && <span className="text-muted-foreground"> / </span>}{row.name}
        </span>
      </span>
    </button>
    {row.pending && <span className="shrink-0 text-xs text-muted-foreground">{t("review.column_new")}</span>}
    {row.readOnly && <Eye className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("project_folders.read_only")} />}
    {main && <span className="shrink-0 text-xs text-muted-foreground" title={t("project_folders.main_hint")}>{row.pending && "· "}{t("project_folders.main")}</span>}
    <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label={t("projects.new.remove_folder", { name: row.name })} onClick={remove}><X /></Button>
  </div>;
}

function FolderDropdown({ anchor, popup, children }: {
  anchor: RefObject<HTMLDivElement | null>; popup: RefObject<HTMLDivElement | null>; children: ReactNode;
}) {
  return <Popover.Root open>
    <Popover.Portal>
      <Popover.Positioner anchor={anchor} align="start" sideOffset={6} className="z-50">
        <Popover.Popup ref={popup} role="group" aria-label={t("project_folders.title")} data-project-folder-picker=""
          initialFocus={false} finalFocus={false}
          className={cn(fieldPopup, "flex max-h-(--available-height) flex-col overflow-y-auto overscroll-contain p-1 text-sm text-popover-foreground outline-none")}>
          {children}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}

/** The project form owns the selections. Navigation and unconfirmed edits stay here until a choice is made. */
export function ProjectFolderInputRow(props: Props) {
  const { client, places, rows, offers } = props;
  const [editor, setEditor] = useState<Editor>();
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(-1);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLDivElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const listId = useId();
  const editing = rows.find(row => row.key === editor?.key);
  const offer = offers.find(item => item.key === editor?.key);
  const preview = editing?.preview ?? offer?.preview;
  const legacy = Boolean(offer && !offer.preview);
  const sources = folderPlaces(places).filter(place => !legacy || place.kind === "drive" || (place.kind === "legal-storage" && props.legacyStorage))
    .map(place => folderSource(place, places));
  const source = editor?.source;
  const parent = editor?.path ?? "";
  const trail = folderCrumbs(parent);
  const made = editor?.made ?? 0;
  const text = query.trim();
  const name = !text && source ? editor?.name ?? null : null;
  // Inside a new folder, the check covers that folder, so it can be used like a typed name.
  const inNew = made > 0 && name === null && !text;
  const fresh = inNew ? made - 1 : made;
  const workspaceId = source?.workspaceId ?? "";
  const storageId = source?.storageId ?? "";
  const check = useFolderNameCheck(client, workspaceId, storageId, inNew ? trail.at(-2)?.path ?? "" : parent,
    inNew ? trail.at(-1)?.name ?? null : name, preview?.target && {
      initial: preview.plan, workspaceId: preview.workspaceId ?? "", target: preview.target, refreshing: preview.checking,
    }, fresh > 0);
  const newHere = made > 0 || check.pendingParent;
  const listing = useStorageFolder(client, workspaceId, storageId, parent, Boolean(source && !newHere));
  const here = listing.data?.pages[0]?.folder;
  const writable = places.roots.find(root => root.id === storageId)?.writable !== false &&
    (newHere || (listing.data && !here?.limited && here?.permission !== "limited" && here?.permission !== "viewer"));
  const filter = foldFolder(text);
  const matches = (value: string) => foldFolder(value).includes(filter);
  const locations = sources.filter(item => matches(item.name) || (item.place.kind === "drive" && item.place.root.service && matches(item.place.root.service)));
  const byLocation = text && locations.some(place => foldFolder(place.name) === filter);
  const search = useInlineFolderSearch(client, props.scope, !editor || newHere || byLocation ? [] : source ? [source] : sources, text, parent, props.roots);

  const close = () => {
    setEditor(undefined); setQuery(""); setHighlight(-1); setError("");
  };
  const focus = () => input.current?.focus({ preventScroll: true });
  const open = (row?: FolderChip | Offer) => {
    const destination = row && "destination" in row ? row.destination : row?.preview?.plan?.location;
    const source = sources.find(item => item.storageId === destination?.storageId);
    const path = source && destination ? destination.path.split("/").slice(0, -1).join("/") : "";
    const naming = row && ("pending" in row ? row.pending : row.preview?.plan?.status !== "folder");
    const name = naming ? (destination ? folderCrumbs(destination.path).at(-1)?.name : folderNameFrom(row.name)) : null;
    props.onOpen();
    setEditor({ source, path, key: row?.key, name: name ?? null, made: row && "pending" in row && path ? row.fresh : undefined });
    setQuery(""); setError(""); setHighlight(-1);
  };
  const go = (next?: FolderSource, path = "", key = editor?.key, made = 0) => {
    setEditor({ key, source: next, path, name: legacy ? editor?.name ?? null : null, made });
    setQuery(""); setError(""); setHighlight(-1); focus();
  };
  useEffect(() => {
    if (!editor) return;
    if (editor.name === null || !editor.source) input.current?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      const path = event.composedPath();
      if (area.current && !path.includes(area.current) && !(popup.current && path.includes(popup.current))) close();
    };
    const tabAway = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Tab") document.addEventListener("focusin", outside, { once: true });
    };
    document.addEventListener("click", outside);
    document.addEventListener("keydown", tabAway);
    return () => {
      document.removeEventListener("click", outside);
      document.removeEventListener("keydown", tabAway);
      document.removeEventListener("focusin", outside);
    };
  }, [editor]);
  useEffect(() => {
    if (highlight >= 0) document.getElementById(`${listId}-${highlight}`)?.scrollIntoView?.({ block: "nearest" });
  }, [highlight, listId]);

  function accept(choice: ProjectFolderChoice | Filing, key = editor?.key) {
    if (props.onChoose(choice, key)) close();
  }
  function connect(folder: PickedFolder) {
    if (!preview) { accept(folder); return; }
    const selection = folder.selection ?? (folder.input.kind === "local" ? { localPath: folder.input.path } : undefined);
    if (!preview.target || !selection) { setError(t("filing.unavailable")); return; }
    const origin = preview.plan?.location;
    const base = origin?.path.split("/").slice(0, -1).join("/");
    const underPrivate = preview.plan?.privateParent && "storageId" in selection && selection.storageId === origin?.storageId &&
      (!base || selection.path === base || selection.path.startsWith(base + "/"));
    const workspaceId = "storageId" in selection ? sources.find(item => item.storageId === selection.storageId)?.workspaceId : places.workspaceId;
    if (!workspaceId) { setError(t("filing.unavailable")); return; }
    accept({ mode: "existing", existing: { selection, workspaceId, private: Boolean(folder.input.private || underPrivate) } });
  }
  async function computer() {
    try {
      const picked = await pickDirectory({ title: t("folders.choose_on_computer") });
      if (typeof picked === "string" && picked) connect(computerFolder(picked));
    } catch (cause) { setError(folderError(cause)); }
  }
  const problem = check.validation ? (name ? check.validation : "") : check.checking ? ""
    : check.lookup.error ? folderError(check.lookup.error)
    : check.status === "file" ? t("filing.file_exists") : check.status === "limited" ? t("filing.folder_limited")
    : check.status === "unavailable" ? check.plan?.error || t("filing.unavailable")
    : check.naming && check.status === "new" && !writable && listing.data ? t("project_folders.copy_not_here") : "";
  const ready = source && check.naming && !check.checking && !check.validation && !problem &&
    (check.status === "folder" || (writable && (!preview || check.plan?.token)));
  const enterable = name && source && !check.checking && !check.validation && !problem &&
    (check.status === "folder" || (check.status === "new" && writable));
  /** Go into the folder being named. A new one is created with the project, along with any folder in it. */
  function enterName() {
    if (!enterable || !source || !editor) return;
    const found = check.status === "folder" && (check.plan?.location.path ?? check.entry?.path);
    if (found) go(source, found);
    else {
      setEditor({ ...editor, path: check.path, name: null, made: made + 1 });
      setQuery(""); setError(""); setHighlight(-1); focus();
    }
  }
  function applyName() {
    if (!ready || !source) return;
    if (preview && check.plan) {
      accept(check.status === "folder" ? { mode: "existing", existing: {
        selection: check.plan.location, workspaceId, private: check.plan.privateParent,
      } } : { mode: "create", workspaceId, destination: check.destination });
    } else if (check.entry) {
      const folder = entryFolder(source, check.entry);
      if (folder) connect(folder);
      else setError(t("filing.unavailable"));
    } else accept(plannedAt(source.place, source, check.leaf, check.path, fresh));
  }

  const actions: Action[] = [];
  const seen = new Set(rows.filter(row => row.key !== editor?.key).map(row => row.key));
  const folderAction = (folder: PickedFolder, group?: string) => {
    const key = folderKey(folder);
    const location = destinationOf(folder, places);
    const place = sources.find(item => item.storageId === location?.storageId);
    if (seen.has(key) || rows.some(row => row.key !== editor?.key && location &&
      row.destination?.storageId === location.storageId && row.destination.path === location.path)) return;
    seen.add(key);
    actions.push({ group, label: folder.name, detail: !source || text ? folder.location : undefined,
      icon: <Folder />, kind: "folder", select: () => connect(folder),
      browse: place && location ? () => go(place, location.path) : undefined });
  };
  if (editor && (!source || text)) {
    for (const item of locations) {
      actions.push({ group: t("projects.new.locations"), label: item.name, select: () => go(item),
        icon: <FolderKindIcon kind={item.place.kind === "drive" ? "local" : item.place.kind}
          drive={item.place.kind === "drive" ? item.place.root : undefined}
          provider={item.place.kind === "cloud" ? item.place.source.provider : undefined} className="size-4" /> });
    }
    if (places.computer && !legacy && matches(t("folders.location_local"))) {
      actions.push({ group: t("projects.new.locations"), label: t("folders.location_local"), icon: <Laptop />, select: () => void computer() });
    }
    if (!legacy && !source) for (const folder of props.suggestions) {
      if (matches(folder.name)) folderAction(folder, t("projects.new.client_folder"));
    }
    if (text) for (const folder of search.folders) folderAction(folder, t("projects.new.folder_results"));
  } else if (source && !newHere) {
    for (const page of listing.data?.pages ?? []) for (const entry of page.entries) {
      if (entry.kind !== "folder") continue;
      const folder = entryFolder(source, entry);
      if (folder && !seen.has(folderKey(folder))) folderAction(folder);
      else actions.push({ label: entry.name, icon: folder ? <Folder /> : <Lock />, select: () => go(source, entry.path) });
    }
  }
  const loading = places.loading || (text ? search.loading : source && listing.isLoading);
  const more = text ? search.more : source && listing.hasNextPage ? () => void listing.fetchNextPage() : undefined;
  const activeIndex = actions[highlight] ? highlight : !loading && actions.length ? 0 : -1;
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    const { key } = event;
    if (key === "ArrowUp" || key === "ArrowDown") {
      event.preventDefault();
      if (!editor) open();
      if (actions.length) setHighlight(key === "ArrowDown" ? (activeIndex + 1) % actions.length
        : (activeIndex <= 0 ? actions.length : activeIndex) - 1);
    } else if (key === "Enter") {
      event.preventDefault();
      if (!editor) open();
      else actions[activeIndex]?.select();
    } else if (key === "ArrowRight" && actions[activeIndex]?.browse && (!query || highlight >= 0)) {
      event.preventDefault(); actions[activeIndex].browse?.();
    } else if ((key === "ArrowLeft" || key === "Backspace") && !query && source) {
      event.preventDefault(); go(trail.length ? source : undefined, trail.at(-2)?.path, editor?.key, Math.max(0, made - 1));
    }
  };
  const full = rows.length >= 30 && !editing;
  /** A matter's suggested folder, inside the field before the input: the New button plans it. */
  const offerRow = (item: Offer) => {
    const { preview } = item;
    const plan = preview?.plan;
    const found = plan?.status === "folder";
    const line = "flex min-h-7 min-w-0 cursor-default items-center gap-2 ps-2 pe-0.5 text-sm text-muted-foreground [&>svg]:size-4 [&>svg]:shrink-0";
    if (preview?.checking) return <p key={item.key} role="status" className={line}><Loader2 className="animate-spin" />{t("filing.checking")}</p>;
    if (item.hint || preview && !preview.error && !plan) return <p key={item.key} role="status" className={cn(line, "py-1")}>
      <Info />{item.hint ?? t("projects.new.no_folder_suggestion", { name: item.name })}</p>;
    if (preview?.error || !plan) return <div key={item.key} className={line}>
      {preview ? <Info /> : <FolderPlus />}
      <span role="status" className="min-w-0 flex-1 break-words py-1">{preview?.error || t("filing.create_for", { name: item.name })}</span>
      <Button type="button" size="xs" variant="ghost" onClick={() => open(item)}>{t("projects.new.choose_location")}</Button>
      {preview?.target && <Button type="button" size="xs" variant="ghost" onClick={() => void preview.retry()}>{t("back_office.history.retry")}</Button>}
    </div>;
    const path = pathLabel(places, plan.location);
    const leaf = folderCrumbs(plan.location.path).at(-1)?.name ?? "";
    const end = leaf ? path.length - leaf.length - 3 : path.length;
    // A long path shortens before the folder name, so the name stays readable.
    return <div key={item.key} className={cn(line, "rounded-md hover:bg-foreground/[0.04]")}>
      {found ? <Folder /> : <FolderPlus />}
      <button type="button" className="flex min-w-0 flex-1 text-left outline-none hover:text-foreground focus-visible:underline" title={path}
        aria-label={t("projects.new.edit_path")} onClick={() => open(item)}>
        <span className="truncate">{t(found ? "projects.new.suggested_existing" : "projects.new.suggested_new")} · {path.slice(0, end)}</span>
        <span className="max-w-[75%] shrink-0 overflow-hidden text-ellipsis whitespace-pre">{path.slice(end)}</span>
      </button>
      <Button type="button" size="xs" variant="outline" className="h-6 bg-background" aria-label={t("projects.new.add_folder", { name: leaf || item.name })}
        onClick={() => accept(found ? { mode: "existing", existing: { selection: plan.location, workspaceId: preview.workspaceId ?? "", private: plan.privateParent } }
          : { mode: "create" }, item.key)}>
        {t(found ? "projects.new.add" : "projects.new.new")}
      </Button>
    </div>;
  };
  return <div ref={area} onKeyDownCapture={event => {
    if (event.key === "Escape" && editor && !event.nativeEvent.isComposing) {
      event.preventDefault(); event.stopPropagation(); focus(); close();
    }
  }}>
    {(rows.length > 0 || offers.length > 0 || (props.inputId && !full)) && <div ref={field} data-project-field="" onClick={focusField}
      className={cn(fieldSurface, "min-w-0 cursor-text p-1", editor && fieldActive)}>
      {rows.map((row, i) => <FolderRow key={row.key} row={row} main={!i && rows.length > 1} editing={editing === row}
        edit={() => open(row)} remove={() => { close(); props.onRemove(row.key); }} />)}
      {offers.map(offerRow)}
      {props.inputId && !full && <div className="flex h-7 min-w-0 items-center gap-2 px-2">
        {rows.length + offers.length > 0 && <Plus className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
        <input ref={input} id={props.inputId} role="combobox" aria-expanded={!!editor} aria-autocomplete="list"
          aria-controls={editor ? listId : undefined} aria-activedescendant={actions[activeIndex] ? `${listId}-${activeIndex}` : undefined}
          className="h-7 min-w-0 flex-1 truncate bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          aria-label={t("project_folders.title")} value={query} autoComplete="off" maxLength={512}
          placeholder={t(rows.length ? "project_folders.add_another" : "projects.new.find_folder")}
          onKeyDown={onKey} onFocus={() => { if (!editor) open(); }} onClick={() => { if (!editor) open(); }}
          onChange={event => { if (!editor) open(); setError(""); setQuery(event.target.value); setHighlight(-1); }} />
      </div>}
    </div>}
    {editor && <FolderDropdown anchor={field} popup={popup}>
      {source && !text && <div className="flex flex-wrap items-center border-b border-border/70 pb-1 text-xs text-muted-foreground">
        <button type="button" className="rounded px-1.5 py-1 hover:bg-muted" onClick={() => go()}>{t("projects.new.locations")}</button>
        {[{ name: source.name, path: "" }, ...trail].map((crumb, index) => <Fragment key={crumb.path}>
          <ChevronRight className="size-3 shrink-0" />
          <button type="button" className="max-w-full truncate rounded px-1.5 py-1 last:text-foreground hover:bg-muted"
            onClick={() => go(source, crumb.path, editor.key, Math.max(0, made - trail.length + index))}>
            {crumb.name}
            {index > trail.length - made && <span className="ms-1 text-muted-foreground">{t("review.column_new")}</span>}
          </button>
        </Fragment>)}
      </div>}
      <div id={listId} role="listbox" aria-label={t("project_folders.title")} className="max-h-64 overflow-y-auto overscroll-contain">
        {actions.map((action, index) => <Fragment key={`${index}-${action.group}-${action.label}`}>
          {action.group && actions[index - 1]?.group !== action.group &&
            <div className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground first:pt-1">{action.group}</div>}
          <div role="option" aria-selected={activeIndex === index} id={`${listId}-${index}`}
            className={cn("flex min-w-0 items-center rounded-md pe-1 hover:bg-muted", activeIndex === index && "bg-muted")}>
            <button type="button" className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left"
              aria-label={action.browse ? t("folders.open_named", { name: action.label }) : undefined}
              onClick={action.browse ?? action.select}>
              <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4">{action.icon}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate">{action.label}</span>
                {action.detail && <span className="block truncate text-xs text-muted-foreground" title={action.detail}>{action.detail}</span>}
              </span>
              {(!action.kind || action.browse) && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
            </button>
            {action.kind === "folder" && <Button type="button" size="icon-xs" variant="outline"
              className="shrink-0 text-muted-foreground hover:text-foreground"
              title={t("project_folders.add")} aria-label={t("projects.new.add_folder", { name: action.label })}
              onClick={action.select}><Check /></Button>}
          </div>
        </Fragment>)}
        {loading && <Loader2 role="status" className="mx-auto my-2 size-4 animate-spin text-muted-foreground" />}
        {newHere && !text && <div className="p-2 text-xs text-muted-foreground">{t(inNew ? "projects.new.new_folder_here" : "filing.pending_parent")}</div>}
        {!actions.length && !loading && !newHere && !listing.isError && !search.partial &&
          <div className="p-2 text-xs text-muted-foreground">{t(text ? "projects.new.no_folders" : "folders.place_empty")}</div>}
        {more && <Button type="button" variant="ghost" size="xs" className="w-full" disabled={!!loading || listing.isFetchingNextPage} onClick={more}>{t("files.load_more")}</Button>}
      </div>
      {(text ? search.partial : listing.isError) && <div className="flex items-center justify-between gap-2 p-1 text-xs text-muted-foreground">
        <span role="alert">{text ? t("projects.new.partial_search") : folderError(listing.error)}</span>
        <Button type="button" variant="ghost" size="xs" onClick={() => text ? search.retry() : void listing.refetch()}>{t("back_office.history.retry")}</Button>
      </div>}
      {source && !text && <div className="flex flex-wrap items-center gap-1 border-t border-border/70 px-1 pt-1.5 pb-0.5">
        {name !== null ? <>
          <Input autoFocus value={name} onChange={event => { setEditor({ ...editor, name: event.target.value }); setError(""); }}
            aria-label={t("folders.new_folder_name")} placeholder={t("folders.new_folder_name")} maxLength={120}
            className="h-8 min-w-0 flex-[1_1_8rem] text-sm" onKeyDown={event => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); applyName(); }
            }} />
          {(made > 0 || !check.pendingParent) && <Button type="button" size="icon-xs" variant="ghost" aria-label={t("filing.stop_naming")}
            onClick={() => { setEditor({ ...editor, name: null }); focus(); }}><X /></Button>}
          <Button type="button" variant="ghost" size="xs" disabled={!enterable} onClick={enterName}
            aria-label={t("folders.open_named", { name: check.leaf || name })}>{t("projects.new.open_folder")}<ChevronRight /></Button>
          <Button type="button" variant="outline" size="xs" disabled={!ready} onClick={applyName}>
            {check.checking && <Loader2 className="animate-spin" />}{t(check.status === "folder" ? "folders.choose_folder" : "projects.new.use_path")}
          </Button>
        </> : <>
          {writable && <Button type="button" size="xs" variant="ghost" onClick={() => setEditor({ ...editor, name: "" })}><FolderPlus />{t("files.new_folder")}</Button>}
          {inNew && <Button type="button" size="xs" variant="outline" className="ms-auto" disabled={!ready} onClick={applyName}>
            {check.checking && <Loader2 className="animate-spin" />}{t("folders.use_folder")}
          </Button>}
          {parent && listing.data && !here?.limited && here?.permission !== "limited" && !newHere &&
            <Button type="button" size="xs" variant="outline" className="ms-auto" onClick={() => {
              const crumb = trail.at(-1);
              if (!crumb || (source.place.kind === "legal-storage" && !here?.folderId)) { setError(t("filing.unavailable")); return; }
              connect(pickedAt(source.place, source, { folder: { ...crumb, id: here?.folderId }, info: here }));
            }}>{t("folders.use_folder")}</Button>}
        </>}
      </div>}
      {editing && rows[0] !== editing && <Button type="button" variant="ghost" size="xs"
        onClick={() => { props.onMain(editing.key); close(); }}><ArrowUp />{t("filing.make_main")}</Button>}
      {(error || problem) ? <p role="alert" className="p-1.5 text-xs break-words text-destructive">{error || problem}</p>
        : name && check.status === "folder" && !check.checking && <p role="status" className="p-1.5 text-xs text-muted-foreground">{t("filing.folder_exists")}</p>}
    </FolderDropdown>}
  </div>;
}
