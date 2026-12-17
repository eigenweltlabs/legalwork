import { useId, useRef, useState, type ReactNode } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Folder, Loader2, Undo2 } from "lucide-react";
import { folderFields } from "@legalwork/types/back-office";
import type { FolderLink } from "@legalwork/types/file-storage";
import type { FirstProjectDetails, ProjectField, ProjectFolderInput, ProjectRecordReference } from "@legalwork/types/workspace";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { currentLocale, t } from "@/i18n";
import { cn } from "@/lib/utils";
import { ObjectIcon } from "../back-office/object-icon";
import { creatableRecordObject } from "../back-office/record-creation-values";
import { ProjectFolderInputRow } from "./project-creation-folder-input";
import { queryRecords, useRecordsById } from "../back-office/record-pages";
import { BackOfficeTheme } from "../back-office/twenty-controls";
import { folderError } from "../files/folder-plan";
import { rememberMatter } from "./matter-picker-options";
import { RequiredFields, draftRecord, recordName, type RecordChoice } from "./project-creation-record-picker";
import { ProjectRecordInput, ProjectSearchInput, useProjectSuggestions, type SearchField } from "./project-creation-suggestions";
import {
  clientIds, destinationOf, filingLocation, filingRow, folderKey, matchesFiling, pickedFolder, projectFolderRow, useProjectFilings,
  type Filing, type ProjectFolderChoice, type ProjectMatter,
} from "./project-creation-folders";
import { fileMatterFolder, makeProjectFolder, saveProjectRecords } from "./project-creation-save";
import { useFolderPlaces, type PickedFolder, type PlannedProjectFolder } from "./project-folder-picker";
import { useProjectBackOffice } from "./project-record-field";

export type CreateProjectInput = {
  name: string;
  templateId?: string | null;
  firstProjectRecords?: Pick<FirstProjectDetails, "client" | "matter">;
  templateLanguage: "en" | "de";
  matters?: ProjectRecordReference;
  projectFields?: ProjectField[];
  useMatterProject?: boolean;
  folders?: ProjectFolderInput[];
  folderMode?: "default";
};

type Props = {
  open: boolean;
  client: LegalworkServerClient | null;
  workspaceId?: string | null;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (input: CreateProjectInput) => Promise<void>;
};

export function CreateProjectModal(props: Props) {
  return props.open ? <ProjectForm {...props} /> : null;
}

function ProjectProperty({ icon, label, inputId, children }: {
  icon: ReactNode; label: string; inputId?: string; children: ReactNode;
}) {
  return <div className="group/property grid min-w-0 items-start rounded-lg px-2 transition-colors hover:bg-foreground/[0.03] focus-within:bg-foreground/[0.045] @min-[360px]:grid-cols-[7rem_minmax(0,1fr)]">
    <label htmlFor={inputId} className={cn(
      "flex h-7 items-center gap-2 text-sm text-muted-foreground group-focus-within/property:text-foreground @min-[360px]:h-9",
      inputId && "cursor-text",
    )}>{icon}{label}</label>
    <div className="min-w-0 space-y-1.5 empty:hidden">{children}</div>
  </div>;
}

function ProjectForm(props: Props) {
  const directory = useProjectBackOffice(props.client);
  const state = directory.data;
  const scope = JSON.stringify([props.client?.baseUrl, state?.directoryId, state?.permissions.userId,
    state?.permissions.principalKey, state?.permissions.replicaId]);
  // Keep what was typed before the first directory response, reset when the account changes.
  const [initial, setInitial] = useState<string>();
  if (state && !initial) setInitial(scope);
  return <ProjectFormFields key={!initial || scope === initial ? "initial" : scope} {...props} directory={directory} scope={scope} />;
}

function ProjectFormFields({ client, workspaceId, directory, scope, ...props }: Props & {
  directory: ReturnType<typeof useProjectBackOffice>; scope: string;
}) {
  const cache = useQueryClient();
  const state = directory.data;
  const source = directory.source;
  const directoryId = state?.directoryId;
  const model = state?.model;
  const settings = (id: string) => {
    const object = model && model.templateVersion >= 14 && model.objects.find(item => item.id === id && !item.archived);
    return object ? folderFields(object)[0] : undefined;
  };
  const requireMatter = settings("projects")?.requireMatter;
  const field = settings("matters");
  const matterObject = creatableRecordObject(state, "matters");
  const clientObject = creatableRecordObject(state, "clients");
  const [active, setActive] = useState<SearchField>();
  const [search, setSearch] = useState({ matters: "", clients: "" });
  const [linked, setLinked] = useState<ProjectMatter[]>([]);
  const [clients, setClients] = useState<RecordChoice[]>([]);
  const [excludedClients, setExcludedClients] = useState<string[]>([]);
  const [customName, setCustomName] = useState<string>();
  const [extras, setExtras] = useState<ProjectFolderChoice[]>([]);
  const [skipFolders, setSkipFolders] = useState(false);
  const [omitted, setOmitted] = useState<string[]>([]);
  const [main, setMain] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const created = useRef(new Set<PlannedProjectFolder>());
  const busy = saving || props.submitting;
  const first = linked[0];
  const matterIds = linked.map(item => item.record.id);
  const related = [...new Set(linked.flatMap(clientIds))];
  const updateMatter = (id: string, patch: Partial<ProjectMatter>) => {
    setLinked(items => items.map(item => item.record.id === id ? { ...item, ...patch } : item));
    setError("");
  };
  const chooseMatter = (next: ProjectMatter) => {
    if (matterIds.includes(next.record.id)) return;
    if (!first && (active === "title" || !customName?.trim())) setCustomName(undefined);
    setLinked([...linked, next]);
    setSearch(prev => ({ ...prev, matters: "" }));
    setSkipFolders(false);
    setError("");
  };
  const removeMatter = (id: string) => {
    const remaining = linked.filter(item => item.record.id !== id);
    if (!remaining.length) {
      setCustomName(name);
      setOmitted([]);
      setSkipFolders(false);
    }
    const stillRelated = new Set(remaining.flatMap(clientIds));
    setExcludedClients(ids => ids.filter(id => stillRelated.has(id)));
    setLinked(remaining);
    setError("");
  };
  const clearFiling = (id: string) => {
    updateMatter(id, { filing: { mode: "none" }, omitFiling: true });
    if (main === `filing:${id}`) setMain("");
  };
  const vacant = linked.filter(item => !clientIds(item).length);
  const existingVacant = vacant.filter(item => !item.fresh);
  const relatedRecords = useRecordsById(source, "clients", related);
  const loadingClients = related.length > 0 && (relatedRecords.isLoading || relatedRecords.isPlaceholderData);
  const clientLoadFailed = related.length > 0 && relatedRecords.isError;
  const relatedClients = related.flatMap(id => {
    const record = relatedRecords.data?.records.find(item => item.id === id);
    return record ? [record] : [];
  });
  // Excluding an inherited client changes only the project's own links. The matter
  // still needs its original clients for folder planning.
  const inheritedClients = relatedClients.filter(record => !excludedClients.includes(record.id));
  const direct = clients.filter(choice => !related.includes(choice.record.id));
  const selectedClients = [...inheritedClients.map(record => ({ record, fresh: false })), ...direct];
  const projectClients = selectedClients.map(choice => choice.record.id);
  const resetVacantFilings = () => {
    if (!vacant.some(item => item.filing.mode !== "none")) return;
    setLinked(items => items.map(item => clientIds(item).length ? item : { ...item, filing: { mode: "none" } }));
    if (vacant.some(item => main === `filing:${item.record.id}`)) setMain("");
  };
  const addClient = (choice: RecordChoice) => {
    const id = choice.record.id;
    if (projectClients.includes(id)) return;
    if (related.includes(id)) setExcludedClients(ids => ids.filter(other => other !== id));
    else {
      if (!clients.length) resetVacantFilings();
      setClients([...clients, choice]);
    }
    setSearch(prev => ({ ...prev, clients: "" }));
    setError("");
  };
  const removeClient = (id: string) => {
    if (clients[0]?.record.id === id) resetVacantFilings();
    if (related.includes(id)) setExcludedClients(ids => [...ids, id]);
    setClients(items => items.filter(item => item.record.id !== id));
    setError("");
  };
  const places = useFolderPlaces(client, workspaceId ?? null);
  const availablePlaces = places.legalStorage || places.drives.length > 0 || places.sources.length > 0 || places.computer;
  const lookup = first && !first.fresh ? first.record.id : undefined;
  const projects = useQuery({
    queryKey: ["back-office", client?.baseUrl, "projects-for-matter", scope, lookup],
    enabled: Boolean(source && lookup), gcTime: 0, retry: false,
    queryFn: () => queryRecords(source!, { objectId: "projects", limit: 1,
      filterCriteria: { mode: "all", conditions: [{ fieldId: "matters", operator: "is", values: [lookup!] }] } }),
  });
  const folders = useQueries({ queries: linked.map(({ record, fresh }) => {
    const ref: FolderLink = { directoryId: directoryId!, recordId: record.id, objectId: "matters" };
    return {
      queryKey: ["record-folders", client?.baseUrl, places.workspaceId, state?.permissions.userId, ref],
      enabled: Boolean(client && directoryId && !fresh && places.workspaceId && !skipFolders), retry: false, gcTime: 0,
      queryFn: () => client!.recordFolders(places.workspaceId!, ref),
    };
  }) });
  const waiting = !skipFolders && folders.some((result, index) => !linked[index].fresh &&
    (result.isLoading || !places.workspaceId && places.loading));
  const folderLoadFailed = !skipFolders && folders.some(result => result.isError);
  const suffix = projects.data?.total && !first?.fresh
    ? t("projects.new.project_number", { number: String(projects.data.total + 1) }) : "";
  const suggested = first ? recordName(first.record).slice(0, 120 - suffix.length) + suffix : "";
  const name = customName ?? suggested;
  const projectName = name.trim();
  const canFile = Boolean(field && places.workspaceId && availablePlaces);
  const legacyStorage = places.legalStorage && state?.scope !== "local";
  const canFileLegacy = Boolean(model && model.templateVersion < 14 && places.workspaceId && (legacyStorage || places.drives.length));
  const inheritedByKey = new Map<string, PickedFolder>();
  const plans = linked.map((matter, index) => {
    const id = matter.record.id;
    const ids = clientIds(matter);
    const filingClient = relatedClients.find(record => record.id === matter.filingClientId);
    const assigned = !ids.length ? clients[0] : filingClient && { record: filingClient, fresh: false };
    const result = folders[index];
    const available = skipFolders ? [] : (result.data?.folders ?? []).map(pickedFolder);
    if (matter.filed) available.push(matter.filed);
    for (const folder of available) {
      const key = folderKey(folder);
      if (!inheritedByKey.has(key) || folder.input.private) inheritedByKey.set(key, folder);
    }
    const pending = matter.filing.mode !== "none" && !matter.filed;
    const offer = !skipFolders && !result.isLoading && !result.isError && !available.length && !pending && !matter.legacyFolder;
    // The preview checks the destination without creating a folder or record.
    const candidate: ProjectMatter = { ...matter, client: assigned, filing: offer && canFile ? { mode: "create" } : matter.filing };
    return { id, key: `filing:${id}`, matter, ids, candidate, pending, offer };
  });
  const previews = useProjectFilings(client, state, field, places, plans.map(item => item.candidate), projectName);
  const filings = plans.map((item, index) => {
    const preview = previews[index];
    // A matching existing folder always needs an explicit choice, even with automatic filing.
    const automatic = item.offer && field?.automatic && !item.matter.omitFiling;
    const autoCreate = automatic && preview.ready && preview.plan?.status === "new";
    const filing = autoCreate ? item.candidate.filing : item.matter.filing;
    const pending = item.pending || Boolean(autoCreate);
    const location = filingLocation(filing, preview);
    const row = pending && filingRow(filing, preview, places, item.key);
    return { ...item, preview, filing, pending, location, row, checking: automatic && preview.checking };
  });
  const inherited = [...inheritedByKey.values()];
  const includes = inherited.filter(item => !omitted.includes(folderKey(item)));
  const legacyFolders = linked.flatMap(item => item.legacyFolder ? [item.legacyFolder] : []);
  const chosen = [...includes, ...legacyFolders, ...extras.filter(item =>
    !filings.some(filing => matchesFiling(item, filing.location)) && !includes.some(folder => folderKey(folder) === folderKey(item)))];
  const rows = [...filings.flatMap(item => item.row ? [item.row] : []), ...chosen.map(folder => projectFolderRow(folder, places))];
  const primary = rows.findIndex(item => item.key === main);
  if (primary > 0) rows.unshift(...rows.splice(primary, 1));
  const remove = (key: string) => {
    const filing = filings.find(item => item.key === key);
    if (filing) clearFiling(filing.id);
    else {
      const owner = linked.find(item => item.legacyFolder && folderKey(item.legacyFolder) === key);
      if (owner) updateMatter(owner.record.id, { legacyFolder: undefined });
      if (inherited.some(folder => folderKey(folder) === key)) setOmitted([...omitted, key]);
      setExtras(items => items.filter(folder => folderKey(folder) !== key));
    }
    if (key === main) setMain("");
    setError("");
  };

  const chooseFolder = (choice: ProjectFolderChoice | Filing, replace?: string) => {
    const owner = filings.find(item => item.key === replace);
    const location = "mode" in choice ? choice.existing?.selection ?? choice.destination : destinationOf(choice, places);
    const duplicate = rows.some(row => row.key !== replace && (
      (!("mode" in choice) && folderKey(choice) === row.key) ||
      (location && "storageId" in location && row.destination?.storageId === location.storageId && row.destination.path === location.path)
    ));
    if (duplicate) { setError(t("filing.duplicate")); return false; }
    if ("mode" in choice) {
      if (!owner) return false;
      updateMatter(owner.id, { filing: choice, omitFiling: false });
    } else {
      const key = folderKey(choice);
      const legacyId = owner?.id ?? linked.find(item => item.legacyFolder && folderKey(item.legacyFolder) === replace)?.record.id;
      if (replace && replace !== key && !owner) remove(replace);
      if (canFileLegacy && legacyId && "destination" in choice) {
        updateMatter(legacyId, { legacyFolder: choice });
      } else if (inheritedByKey.has(key)) {
        setOmitted(items => items.filter(other => other !== key));
      } else {
        setExtras(items => [...items.filter(item => folderKey(item) !== key), choice]);
      }
      if (replace && rows[0]?.key === replace) setMain(key);
    }
    setError("");
    return true;
  };

  const keys = rows.map(row => row.key);
  const clientFolders = useQueries({ queries: projectClients.filter(id => !direct.some(choice => choice.fresh && choice.record.id === id)).map(recordId => {
    const ref: FolderLink = { directoryId: directoryId!, recordId, objectId: "clients" };
    return {
      queryKey: ["record-folders", client?.baseUrl, places.workspaceId, state?.permissions.userId, ref],
      enabled: Boolean(client && directoryId && places.workspaceId), retry: false, staleTime: 30_000,
      queryFn: () => client!.recordFolders(places.workspaceId!, ref),
    };
  }) });
  const suggestedFolders = new Map<string, PickedFolder>();
  for (const result of clientFolders) {
    for (const folder of result.data?.folders ?? []) {
      const item = pickedFolder(folder);
      const key = folderKey(item);
      if (!keys.includes(key) && !omitted.includes(key)) suggestedFolders.set(key, item);
    }
  }

  const createMatter = (value: string) => {
    if (state && matterObject) chooseMatter({ record: draftRecord(state, matterObject, value), fresh: true,
      useMatterProject: matterObject.createProjects, filing: { mode: "none" } });
  };
  const createClient = (value: string) => {
    if (state && clientObject) addClient({ record: draftRecord(state, clientObject, value), fresh: true });
  };
  const term = active === "title" ? projectName : active === "matters" ? search.matters || (first ? "" : projectName) : active ? search[active] : "";
  const matchesName = (choice: RecordChoice) => recordName(choice.record).toLocaleLowerCase() === term.trim().toLocaleLowerCase();
  const roots = [field, settings("clients")].flatMap(item => item?.root ? [item] : []);
  const results = useProjectSuggestions({
    active, source, scope, client, places, term, matterIds, clientIds: projectClients, folderKeys: keys,
    roots,
    onMatter: record => chooseMatter({ record, fresh: false, filing: { mode: "none" } }),
    onClient: record => addClient({ record, fresh: false }), onFolder: folder => chooseFolder(folder),
    create: active === "matters" && matterObject && !linked.some(matchesName) ? createMatter
      : active === "clients" && clientObject && !selectedClients.some(matchesName) ? createClient : undefined,
  });
  const searchProps = { active, onActive: setActive, results };
  const updateQuery = (key: "matters" | "clients", value: string) => {
    setSearch(prev => ({ ...prev, [key]: value })); setError("");
  };
  const disabled = busy || !client || !projectName || directory.isLoading || (requireMatter && !first) ||
    (!!lookup && customName === undefined && projects.isLoading) || waiting || folderLoadFailed ||
    filings.some(item => item.checking || (item.pending && !item.preview.ready)) || rows.length > 30 || loadingClients || clientLoadFailed;
  const submit = async () => {
    if (!client || disabled || lock.current) return;
    lock.current = true; setSaving(true); setError(""); setActive(undefined);
    try {
      const prepared = new Map<string, PickedFolder>();
      if (first || clients.length) {
        if (!directoryId || !state) throw new Error(t("back_office.write.account_unavailable"));
        const saved = await saveProjectRecords(client, cache, state, linked, clients, (matters, savedClients) => {
          setCustomName(projectName); setLinked(matters); setClients(savedClients);
        });
        for (const [index, item] of filings.entries()) {
          if (!item.pending) continue;
          const folder = await fileMatterFolder(client, cache, { ...saved[index], filing: item.filing }, item.preview);
          prepared.set(item.key, folder);
          updateMatter(item.id, { filed: folder, filing: { mode: "none" } });
          if (main === item.key) setMain(folderKey(folder));
        }
      }
      for (const item of chosen) {
        const folder = "input" in item ? item : await makeProjectFolder(client, cache, item, created.current);
        prepared.set(folderKey(item), folder);
        if ("destination" in item) {
          const owner = linked.find(matter => matter.legacyFolder === item);
          if (owner && directoryId) {
            await client.setStorageFolderLink(item.workspaceId, item.destination.storageId, item.destination.path,
              { directoryId, recordId: owner.record.id, objectId: "matters" });
            updateMatter(owner.record.id, { filed: folder, legacyFolder: undefined });
            void cache.invalidateQueries({ queryKey: ["record-folders", client.baseUrl] });
          }
          setExtras(items => items.map(other => other === item ? folder : other));
          if (main === folderKey(item)) setMain(folderKey(folder));
        }
      }
      const inputs = new Map<string, ProjectFolderInput>();
      for (const row of rows) {
        const folder = prepared.get(row.key);
        if (!folder) throw new Error(t("filing.unavailable"));
        const id = folderKey(folder);
        if (!inputs.has(id) || folder.input.private) inputs.set(id, folder.input);
      }
      await props.onConfirm({
        name: projectName, templateId: null, templateLanguage: currentLocale(),
        ...(first && directoryId && { matters: { directoryId, recordIds: matterIds } }),
        ...(projectClients.length && directoryId ? { projectFields: [{
          id: "client", label: t("back_office.clients.singular"), labelSource: "suggested", type: "backoffice",
          objectId: "clients", multiple: true, value: { directoryId, recordIds: projectClients },
        }] } : {}),
        ...(linked.length === 1 && first.useMatterProject && { useMatterProject: true }),
        ...(inputs.size ? { folders: [...inputs.values()] } : { folderMode: "default" }),
      });
      for (const id of matterIds) rememberMatter(scope, id);
    } catch (cause) {
      setError(folderError(cause));
      for (const item of filings) if (item.pending && item.filing.mode === "create") void item.preview.retry();
    } finally { lock.current = false; setSaving(false); }
  };

  const id = useId();
  const matterInput = `${id}-matter`;
  const clientInput = `${id}-client`;
  const folderInput = availablePlaces ? `${id}-folders` : undefined;
  const connectionError = !directory.isLoading && !source;
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) props.onClose(); }}>
      <DialogContent className="max-h-[calc(100dvh-3rem)] max-w-xl grid-rows-1 gap-0 px-5 pt-3.5 pb-5 sm:max-w-xl sm:px-6 sm:pb-6" showCloseButton={!busy}
        onKeyDownCapture={event => {
          if (event.key !== "Enter" || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
          const target = event.target;
          if (!(target instanceof HTMLElement)) return;
          if (!event.currentTarget.contains(target) && !target.closest("[data-project-folder-picker]")) return;
          if (!event.metaKey && !event.ctrlKey) {
            // Let the picker handle Enter without the browser implicitly submitting the form.
            if (target.matches("input")) {
              event.preventDefault();
              if (event.repeat) event.stopPropagation();
              return;
            }
            if (event.shiftKey || event.altKey || target.closest("button, a, textarea, select, [contenteditable], [role=button]")) return;
          }
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) void submit();
        }}>
        <DialogTitle className="sr-only">{t("projects.new.title")}</DialogTitle>
        <DialogDescription className="sr-only">{t("project_folders.create_description")}</DialogDescription>
        <form className="flex min-h-0 min-w-0 flex-col" aria-busy={busy} onSubmit={event => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          void submit();
        }}>
          <div className="shrink-0 pe-9 pb-3" inert={busy}>
            <ProjectSearchInput {...searchProps} field="title" label={t("projects.name")} placeholder={t("projects.name")}
              value={name} onChange={value => { setCustomName(value); setError(""); }} />
          </div>
          <div className="@container -mx-2 min-w-0 space-y-1 overflow-y-auto pb-5" inert={busy}>
            {connectionError ? <div className="flex items-center justify-between gap-2 px-2 text-sm text-muted-foreground">
              <p role="status">{t("projects.matters.unavailable")}</p>
              <Button type="button" variant="outline" size="sm" onClick={() => void directory.refetch()}>{t("back_office.history.retry")}</Button>
            </div> : <BackOfficeTheme>
              <div className="space-y-1">
                <ProjectProperty icon={<ObjectIcon id="matters" />} inputId={matterInput}
                  label={t("back_office.matters.singular") + (requireMatter ? " *" : "")}>
                  <ProjectRecordInput choices={linked} onRemove={removeMatter}>
                    <ProjectSearchInput {...searchProps} field="matters" id={matterInput} label={t("projects.new.matter_name")} value={search.matters}
                      placeholder={first ? t("projects.new.add_matter") : projectName && matterObject
                        ? t("projects.new.suggest_matter", { name: projectName }) : t("projects.new.find_matter")}
                      onChange={value => updateQuery("matters", value)} />
                  </ProjectRecordInput>
                  {linked.map(item => item.fresh && source && matterObject && <RequiredFields key={item.record.id}
                    object={matterObject} source={source} record={item.record} showName={linked.length > 1}
                    onChange={record => updateMatter(record.id, { record })} />)}
                  {requireMatter && !first && <p className="pb-1.5 text-xs text-muted-foreground">{t("filing.matter_missing")}</p>}
                </ProjectProperty>
                <ProjectProperty icon={<ObjectIcon id="clients" />} label={t("back_office.clients.singular")} inputId={clientInput}>
                  <ProjectRecordInput choices={selectedClients} loading={loadingClients} onRemove={removeClient}>
                    <ProjectSearchInput {...searchProps} field="clients" id={clientInput} label={t("projects.new.client_name")}
                      placeholder={t(projectClients.length ? "projects.new.add_client" : "projects.new.find_client")} value={search.clients}
                      onChange={value => updateQuery("clients", value)} />
                  </ProjectRecordInput>
                  {clientLoadFailed && <div role="alert" className="flex items-center gap-2 text-sm text-muted-foreground">
                    {t("projects.connections.unavailable")}
                    <Button type="button" size="sm" variant="outline" onClick={() => void relatedRecords.refetch()}>{t("back_office.history.retry")}</Button>
                  </div>}
                  {direct.map(choice => choice.fresh && clientObject && source &&
                    <RequiredFields key={choice.record.id} object={clientObject} record={choice.record} source={source} showName={projectClients.length > 1}
                      onChange={record => { setClients(items => items.map(item => item === choice ? { ...item, record } : item)); setError(""); }} />)}
                  {existingVacant.length > 0 && clients[0] &&
                    <p className="break-words pb-1.5 text-xs text-muted-foreground">{linked.length === 1
                      ? t("projects.new.link_client", { name: recordName(clients[0].record) })
                      : t("projects.new.link_client_to", { name: recordName(clients[0].record),
                        matters: existingVacant.map(item => recordName(item.record)).join(", ") })}</p>}
                </ProjectProperty>
              </div>
            </BackOfficeTheme>}
            <ProjectProperty icon={<Folder size={15} aria-hidden />} label={t("project_folders.title")} inputId={folderInput}>
              {client && <ProjectFolderInputRow client={client} scope={scope} places={places} roots={roots} inputId={folderInput}
                rows={rows} onRemove={remove} onMain={setMain} onChoose={chooseFolder}
                suggestions={[...suggestedFolders.values()]} legacyStorage={legacyStorage}
                offers={filings.flatMap(item => item.offer && !item.pending && (canFileLegacy || canFile) ? [{
                  key: item.key, name: recordName(item.matter.record), preview: canFileLegacy ? undefined : item.preview,
                }] : [])}
                onOpen={() => { setActive(undefined); setError(""); }} />}
              {(skipFolders || !!omitted.length) && <Button type="button" size="xs" variant="ghost"
                onClick={() => { setSkipFolders(false); setOmitted([]); }}><Undo2 />{t("projects.new.restore")}</Button>}
              {waiting || folderLoadFailed ? <div className="flex flex-wrap items-center gap-2 text-sm">
                {waiting ? <Loader2 className="mr-auto size-4 animate-spin text-muted-foreground" /> : <>
                  <p role="alert" className="mr-auto text-destructive">{t("projects.new.load_folders")}</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => folders.forEach(result => { if (result.isError) void result.refetch(); })}>{t("back_office.history.retry")}</Button>
                </>}
                <Button type="button" size="sm" variant="ghost" onClick={() => setSkipFolders(true)}>{t("projects.new.skip_folders")}</Button>
              </div> : null}
              {filings.map(({ id, matter, ids, offer, pending, preview, checking }) => {
                if (checking) return <div key={id} role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="size-3 animate-spin" />{t("filing.checking")}
                  <Button type="button" size="xs" variant="ghost" onClick={() => clearFiling(id)}>{t("common.remove")}</Button>
                </div>;
                if (offer && canFile && ids.length > 1 && !matter.filingClientId && !matter.omitFiling) return (
                  <select key={id} className="w-full rounded-lg border border-border bg-background px-2 py-1.5 text-sm"
                    aria-label={t("filing.choose_client")} value="" onChange={event => updateMatter(id, { filingClientId: event.target.value })}>
                    <option value="">{t("filing.choose_client")} · {recordName(matter.record)}</option>
                    {relatedClients.filter(record => ids.includes(record.id)).map(record =>
                      <option key={record.id} value={record.id}>{recordName(record)}</option>)}
                  </select>);
                if (!(pending && !preview.ready) && !(offer && !matter.omitFiling && preview.error)) return null;
                return <div key={id} className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span className="mr-auto" role="status">{preview.checking ? t("filing.checking") : preview.error || t("filing.path_changed")}</span>
                  <Button type="button" variant="ghost" size="xs" onClick={() => clearFiling(id)}>{t("common.remove")}</Button>
                  {preview.target && <Button type="button" variant="ghost" size="xs" onClick={() => void preview.retry()}>{t("back_office.history.retry")}</Button>}
                </div>;
              })}
              {rows.length > 30 && <p role="alert" className="text-sm text-destructive">{t("projects.new.limit")}</p>}
            </ProjectProperty>
          </div>
          {(error || props.error) && <p role="alert" className="pb-3 text-sm break-words text-destructive">{error || props.error}</p>}
          <DialogFooter className="-mx-5 -mb-5 flex-row justify-end gap-2 bg-transparent px-5 py-4 sm:-mx-6 sm:-mb-6 sm:px-6">
            <Button type="button" variant="ghost" disabled={busy} onClick={props.onClose}>{t("common.cancel")}</Button>
            <Button type="submit" disabled={disabled}>
              {busy && <Loader2 className="animate-spin" />}{t(busy ? "projects.creating" : "projects.create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
