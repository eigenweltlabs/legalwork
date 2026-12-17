import { Fragment, useId, useRef, useState, type ReactNode } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Folder, FolderPlus, Loader2, Pencil, Undo2 } from "lucide-react";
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
import { RecordFolderPicker } from "../back-office/record-folder-picker";
import { queryRecords, useRecordsById } from "../back-office/record-pages";
import { BackOfficeTheme } from "../back-office/twenty-controls";
import { folderError } from "../files/folder-plan";
import { rememberMatter } from "./matter-picker-options";
import { RequiredFields, draftRecord, recordName, type RecordChoice } from "./project-creation-record-picker";
import { ProjectRecordInput, ProjectSearchInput, useProjectSuggestions, type SearchField } from "./project-creation-suggestions";
import {
  clientIds, filingLocation, filingRow, folderKey, matchesFiling, pathLabel, pickedFolder, ProjectFolderRow, projectFolderRow, useProjectFilings,
  type ProjectFolderChoice, type ProjectMatter,
} from "./project-creation-folders";
import { fileMatterFolder, makeProjectFolder, saveProjectRecords } from "./project-creation-save";
import { folderNameFrom, FolderPickerDialog, useFolderPicker, type PickedFolder, type PlannedProjectFolder } from "./project-folder-picker";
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
  const [search, setSearch] = useState({ matters: "", clients: "", folders: "" });
  const [linked, setLinked] = useState<ProjectMatter[]>([]);
  const [clients, setClients] = useState<RecordChoice[]>([]);
  const [excludedClients, setExcludedClients] = useState<string[]>([]);
  const [editPath, setEditPath] = useState<string>();
  const [customName, setCustomName] = useState<string>();
  const [extras, setExtras] = useState<ProjectFolderChoice[]>([]);
  const [skipFolders, setSkipFolders] = useState(false);
  const [omitted, setOmitted] = useState<string[]>([]);
  const [main, setMain] = useState("");
  // Older models mark a matter directly on a new LegalStorage or drive folder.
  const [legacyPicker, setLegacyPicker] = useState<string>();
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
    updateMatter(id, { filing: { mode: "none" } });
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
  const addFolder = (item: ProjectFolderChoice) => {
    setSearch(prev => ({ ...prev, folders: "" }));
    const key = folderKey(item);
    if (filings.some(filing => matchesFiling(item, filing.location)) || rows.some(row => row.key === key)) { setError(t("filing.duplicate")); return; }
    if (inherited.some(folder => folderKey(folder) === key)) setOmitted(omitted.filter(id => id !== key));
    else setExtras([...extras, item]);
    setError("");
  };
  const picker = useFolderPicker({
    client, workspaceId: workspaceId ?? null, onPick: addFolder, onPlan: addFolder,
    linked: (location, id, path) => chosen.some(folder => {
      if ("destination" in folder) return folder.destination.storageId === location.storageId && folder.destination.path === location.path;
      const input = folder.input;
      return input.kind === "legal-storage" ? location.storageId === "firm" && input.folderId === id
        : input.kind === "cloud" ? input.connectionId === location.storageId && input.path === location.path : input.kind === "local" && input.path === path;
    }),
  });
  const { places } = picker;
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
  const canFile = Boolean(field && places.workspaceId && picker.available);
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
    // A suggested folder remains optional until explicitly accepted.
    const candidate: ProjectMatter = { ...matter, client: assigned, filing: offer && canFile ? { mode: "create" } : matter.filing };
    return { id, key: `filing:${id}`, matter, ids, candidate, pending, offer };
  });
  const previews = useProjectFilings(client, state, field, places, plans.map(item => item.candidate), projectName);
  const filings = plans.map((item, index) => {
    const preview = previews[index];
    const location = filingLocation(item.matter.filing, preview);
    const row = item.pending && filingRow(item.matter.filing, preview, places, item.key);
    return { ...item, preview, location, row };
  });
  const editing = filings.find(item => item.id === editPath);
  const legacy = linked.find(item => item.record.id === legacyPicker);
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
      setExtras(extras.filter(folder => folderKey(folder) !== key));
    }
    if (key === main) setMain("");
    setError("");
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
  const results = useProjectSuggestions({
    active, source, scope, client, places, term, matterIds, clientIds: projectClients, folderKeys: keys,
    roots: [field, settings("clients")].flatMap(item => item?.root ? [item] : []),
    onMatter: record => chooseMatter({ record, fresh: false, filing: { mode: "none" } }),
    onClient: record => addClient({ record, fresh: false }), onFolder: addFolder,
    create: active === "matters" && matterObject && !linked.some(matchesName) ? createMatter
      : active === "clients" && clientObject && !selectedClients.some(matchesName) ? createClient : undefined,
  });
  const searchProps = { active, onActive: setActive, results };
  const updateQuery = (key: "matters" | "clients" | "folders", value: string) => {
    setSearch(prev => ({ ...prev, [key]: value })); setError("");
  };
  const disabled = busy || !client || !projectName || directory.isLoading || (requireMatter && !first) ||
    (!!lookup && customName === undefined && projects.isLoading) || waiting || folderLoadFailed ||
    filings.some(item => item.pending && !item.preview.ready) || rows.length > 30 || loadingClients || clientLoadFailed;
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
          const folder = await fileMatterFolder(client, cache, saved[index], item.preview);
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
      for (const item of filings) if (item.pending && item.matter.filing.mode === "create") void item.preview.retry();
    } finally { lock.current = false; setSaving(false); }
  };

  const id = useId();
  const matterInput = `${id}-matter`;
  const clientInput = `${id}-client`;
  const folderInput = picker.available && rows.length < 30 ? `${id}-folders` : undefined;
  const connectionError = !directory.isLoading && !source;
  return <>
    <Dialog open onOpenChange={open => { if (!open && !busy) props.onClose(); }}>
      <DialogContent className="max-h-[calc(100dvh-3rem)] max-w-xl grid-rows-1 gap-0 px-5 pt-3.5 pb-5 sm:max-w-xl sm:px-6 sm:pb-6" showCloseButton={!busy}>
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
              {rows.length > 0 && <ul className="divide-y divide-border/60">
                {rows.map((row, index) => {
                  const filing = filings.find(item => item.row === row);
                  return <ProjectFolderRow key={row.key} item={row} main={!index && rows.length > 1}
                    onEdit={filing ? () => setEditPath(filing.id) : undefined}
                    onMain={index ? () => setMain(row.key) : undefined} onRemove={() => remove(row.key)} />;
                })}
              </ul>}
              {folderInput && <div className="flex items-center gap-2">
                <ProjectSearchInput {...searchProps} field="folders" id={folderInput} label={t("project_folders.title")}
                  value={search.folders} placeholder={t(rows.length ? "project_folders.add_another" : "projects.new.find_folder")}
                  onChange={value => updateQuery("folders", value)} />
                <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => {
                  setActive(undefined); void picker.choose().catch(cause => setError(folderError(cause)));
                }}>{t("projects.browse")}</Button>
              </div>}
              {(skipFolders || !!omitted.length) && <Button type="button" size="xs" variant="ghost"
                onClick={() => { setSkipFolders(false); setOmitted([]); }}><Undo2 />{t("projects.new.restore")}</Button>}
              {waiting || folderLoadFailed ? <div className="flex flex-wrap items-center gap-2 text-sm">
                {waiting ? <Loader2 className="mr-auto size-4 animate-spin text-muted-foreground" /> : <>
                  <p role="alert" className="mr-auto text-destructive">{t("projects.new.load_folders")}</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => folders.forEach(result => { if (result.isError) void result.refetch(); })}>{t("back_office.history.retry")}</Button>
                </>}
                <Button type="button" size="sm" variant="ghost" onClick={() => setSkipFolders(true)}>{t("projects.new.skip_folders")}</Button>
              </div> : null}
              {filings.map(({ id, matter, ids, offer, pending, preview }) => {
                const { plan } = preview;
                const path = plan && pathLabel(places, plan.location);
                return <Fragment key={id}>
                  {offer && canFileLegacy && <Button type="button" size="sm" variant="outline" onClick={() => setLegacyPicker(id)}>
                    <FolderPlus />{t("projects.new.create_matter_folder")}
                  </Button>}
                  {offer && canFile && ids.length > 1 && <select className="w-full rounded-lg border border-border bg-background px-2 py-1.5 text-sm"
                    aria-label={t("filing.choose_client")} value={matter.filingClientId ?? ""} onChange={event => updateMatter(id, { filingClientId: event.target.value })}>
                    <option value="">{t("filing.choose_client")}</option>
                    {relatedClients.filter(record => ids.includes(record.id)).map(record => <option key={record.id} value={record.id}>{recordName(record)}</option>)}
                  </select>}
                  {offer && canFile && plan && (preview.ready || plan.status === "folder") && path && <div className="flex items-center gap-2 rounded-lg bg-muted/60 px-2 py-1.5">
                    <FolderPlus className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <div className="text-xs text-muted-foreground">{linked.length > 1 ? recordName(matter.record) : t("projects.new.matter_folder")}</div>
                      <div className="text-sm break-words" title={path}>{path}</div>
                    </div>
                    <Button type="button" size="icon-xs" variant="ghost" aria-label={t("projects.new.edit_path")} onClick={() => setEditPath(id)}><Pencil /></Button>
                    <Button type="button" size="xs" variant="outline" onClick={() => {
                      if (!preview.workspaceId) return;
                      updateMatter(id, { filing: plan.status === "folder"
                        ? { mode: "existing", existing: { selection: plan.location, workspaceId: preview.workspaceId, private: plan.privateParent } }
                        : { mode: "create", destination: plan.location, workspaceId: preview.workspaceId } });
                    }}>{t(plan.status === "folder" ? "folders.connect_found" : "files.create")}</Button>
                  </div>}
                  {pending && !preview.ready && <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                    <span className="mr-auto" role="status">{preview.checking ? t("filing.checking") : preview.error || t("filing.path_changed")}</span>
                    <Button type="button" variant="ghost" size="sm" onClick={() => clearFiling(id)}>{t("common.remove")}</Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => setEditPath(id)}>{t("filing.review")}</Button>
                  </div>}
                  {offer && canFile && preview.error && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span className="mr-auto">{preview.error}</span>
                    <Button type="button" variant="ghost" size="sm" onClick={() => setEditPath(id)}>{t("projects.new.edit_path")}</Button>
                    <Button type="button" variant="ghost" size="sm" onClick={() => void preview.retry()}>{t("back_office.history.retry")}</Button>
                  </div>}
                </Fragment>;
              })}
              {rows.length < 30 && [...suggestedFolders.values()].slice(0,4).map(folder =>
                <div key={folderKey(folder)} className="flex items-center gap-2 rounded-lg bg-muted/60 px-2 py-1.5">
                  <Folder className="size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs text-muted-foreground">{t("projects.new.client_folder")}</div>
                    <div className="truncate text-sm" title={folder.location}>{folder.name}</div>
                  </div>
                  <Button type="button" size="xs" variant="outline" onClick={() => addFolder(folder)}>{t("folders.connect_found")}</Button>
                </div>)}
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
    {editing && client && editing.preview.target && <RecordFolderPicker client={client} places={places} target={editing.preview.target}
      draft={{ destination: editing.matter.filing.destination }} busy={false} error="" clearError={() => setError("")}
      onClose={() => setEditPath(undefined)} onSave={(request, id) => {
        updateMatter(editing.id, { filing: request.action === "attach"
          ? { mode: "existing", existing: { selection: request.selection, workspaceId: id, private: request.visibility === "private" } }
          : { mode: "create", workspaceId: id, destination: request.destination } });
        setEditPath(undefined);
      }} />}
    {picker.dialog}
    {legacy && client && <FolderPickerDialog client={client} newFolder={folderNameFrom(recordName(legacy.record))}
      places={{ ...places, computer: false, sources: [], legalStorage: legacyStorage }}
      onClose={() => setLegacyPicker(undefined)}
      onPick={folder => { setLegacyPicker(undefined); addFolder(folder); }}
      onPlan={folder => {
        setLegacyPicker(undefined);
        if (rows.some(row => row.key === folderKey(folder))) setError(t("filing.duplicate"));
        else updateMatter(legacy.record.id, { legacyFolder: folder });
      }} />}
  </>;
}
