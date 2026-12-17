import { useId, useRef, useState, type ReactNode } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Folder, FolderPlus, Loader2, Pencil, Undo2 } from "lucide-react";
import { folderFields } from "@legalwork/types/back-office";
import type { FolderLink } from "@legalwork/types/file-storage";
import type { FirstProjectDetails, ProjectField, ProjectFolderInput, ProjectRecordReference } from "@legalwork/types/workspace";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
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
import { ConnectedRecord, ProjectSearchInput, useProjectSuggestions, type SearchField } from "./project-creation-suggestions";
import {
  clientIds, filingLocation, filingRow, folderKey, matchesFiling, pathLabel, pickedFolder, ProjectFolderRow, projectFolderRow, useProjectFiling,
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
  const [linked, setLinked] = useState<ProjectMatter>();
  const [clients, setClients] = useState<RecordChoice[]>([]);
  const [filingClientId, setFilingClientId] = useState("");
  const [editPath, setEditPath] = useState(false);
  const [customName, setCustomName] = useState<string>();
  const [extras, setExtras] = useState<ProjectFolderChoice[]>([]);
  const [skipFolders, setSkipFolders] = useState(false);
  const [omitted, setOmitted] = useState<string[]>([]);
  const [main, setMain] = useState("");
  const [filed, setFiled] = useState<PickedFolder>();
  // Before folder fields, a matter can be marked on a new LegalStorage or drive folder.
  const [legacyPicker, setLegacyPicker] = useState(false);
  const [legacyFolder, setLegacyFolder] = useState<PlannedProjectFolder>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const created = useRef(new Set<PlannedProjectFolder>());
  const busy = saving || props.submitting;
  const chooseMatter = (next?: ProjectMatter) => {
    if (next && (active === "title" || !customName?.trim())) setCustomName(undefined);
    if (!next) setCustomName(name);
    setLinked(next);
    setSearch(prev => ({ ...prev, matters: "" }));
    setFilingClientId("");
    setOmitted([]); setSkipFolders(false); setFiled(undefined); setLegacyFolder(undefined);
    if (!extras.some(folder => folderKey(folder) === main)) setMain("");
    setError("");
  };
  const clearFiling = () => {
    if (linked) setLinked({ ...linked, filing: { mode: "none" } });
    if (main === "filing") setMain("");
    setError("");
  };
  const related = linked ? clientIds(linked) : [];
  const relatedRecords = useRecordsById(source, "clients", related);
  const loadingClients = related.length > 0 && (relatedRecords.isLoading || relatedRecords.isPlaceholderData);
  const clientLoadFailed = related.length > 0 && relatedRecords.isError;
  const inheritedClients = related.flatMap(id => {
    const record = relatedRecords.data?.records.find(item => item.id === id);
    return record ? [record] : [];
  });
  const direct = clients.filter(choice => !related.includes(choice.record.id));
  const projectClients = [...inheritedClients.map(record => record.id), ...direct.map(choice => choice.record.id)];
  const filingClient = inheritedClients.find(record => record.id === filingClientId);
  const addClient = (choice: RecordChoice) => {
    if (!related.length && !direct.length) clearFiling();
    setClients([...clients, choice]);
    setSearch(prev => ({ ...prev, clients: "" }));
    setError("");
  };
  const addFolder = (item: ProjectFolderChoice) => {
    setSearch(prev => ({ ...prev, folders: "" }));
    const key = folderKey(item);
    if (matchesFiling(item, proposedLocation) || rows.some(row => row.key === key)) { setError(t("filing.duplicate")); return; }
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
  const lookup = linked && !linked.fresh ? linked.record.id : undefined;
  const projects = useQuery({
    queryKey: ["back-office", client?.baseUrl, "projects-for-matter", scope, lookup],
    enabled: Boolean(source && lookup), gcTime: 0, retry: false,
    queryFn: () => queryRecords(source!, { objectId: "projects", limit: 1,
      filterCriteria: { mode: "all", conditions: [{ fieldId: "matters", operator: "is", values: [lookup!] }] } }),
  });
  const ref: FolderLink | undefined = lookup && directoryId ? { directoryId, recordId: lookup, objectId: "matters" } : undefined;
  const folders = useQuery({
    queryKey: ["record-folders", client?.baseUrl, places.workspaceId, state?.permissions.userId, ref],
    enabled: Boolean(client && ref && places.workspaceId && !skipFolders), retry: false, gcTime: 0,
    queryFn: () => client!.recordFolders(places.workspaceId!, ref!),
  });
  const waiting = !skipFolders && Boolean(lookup && (folders.isLoading || !places.workspaceId && places.loading));
  const folderLoadFailed = !skipFolders && folders.isError;
  const inherited = skipFolders ? [] : (folders.data?.folders ?? []).map(pickedFolder);
  if (filed && !inherited.some(item => folderKey(item) === folderKey(filed))) inherited.unshift(filed);
  const includes = inherited.filter(item => !omitted.includes(folderKey(item)));
  const suffix = projects.data?.total && !linked?.fresh
    ? t("projects.new.project_number", { number: String(projects.data.total + 1) }) : "";
  const suggested = linked ? recordName(linked.record).slice(0, 120 - suffix.length) + suffix : "";
  const name = customName ?? suggested;
  const projectName = name.trim();
  const canFile = Boolean(field && places.workspaceId && picker.available);
  const legacyStorage = places.legalStorage && state?.scope !== "local";
  const canFileLegacy = Boolean(model && model.templateVersion < 14 && places.workspaceId && (legacyStorage || places.drives.length));
  const pending = linked && linked.filing.mode !== "none" && !filed;
  const offer = linked && !skipFolders && !waiting && !folderLoadFailed && !inherited.length && !pending && !legacyFolder;
  const matter = linked && { ...linked, client: !related.length ? direct[0]
    : filingClient ? { record: filingClient, fresh: false } : undefined };
  // Preview is advisory until the user accepts a path. Filing must never block a plain project.
  const candidate: ProjectMatter | undefined = matter && offer && canFile ? { ...matter, filing: { mode: "create" } } : matter;
  const preview = useProjectFiling(client, state, field, places, candidate, projectName);
  const proposed = pending ? filingRow(linked.filing, preview, places) : undefined;
  const proposedLocation = pending ? filingLocation(linked.filing, preview) : undefined;
  const chosen = [...includes, ...(legacyFolder ? [legacyFolder] : []), ...extras.filter(item =>
    !matchesFiling(item, proposedLocation) && !includes.some(folder => folderKey(folder) === folderKey(item)))];
  const rows = [...proposed ? [proposed] : [], ...chosen.map(folder => projectFolderRow(folder, places))];
  const primary = rows.findIndex(item => item.key === main);
  if (primary > 0) rows.unshift(...rows.splice(primary, 1));
  const remove = (key: string) => {
    if (key === "filing") clearFiling();
    else {
      if (legacyFolder && folderKey(legacyFolder) === key) setLegacyFolder(undefined);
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
  const term = active === "title" ? projectName : active === "matters" ? search.matters || projectName : active ? search[active] : "";
  const results = useProjectSuggestions({
    active, source, scope, client, places, term, hasMatter: !!linked, clientIds: projectClients, folderKeys: keys,
    roots: [field, settings("clients")].flatMap(item => item?.root ? [item] : []),
    onMatter: record => chooseMatter({ record, fresh: false, filing: { mode: "none" } }),
    onClient: record => addClient({ record, fresh: false }), onFolder: addFolder,
    create: active === "matters" && matterObject ? createMatter : active === "clients" && clientObject &&
      ![...inheritedClients, ...direct.map(item => item.record)].some(item => recordName(item).toLocaleLowerCase() === term.trim().toLocaleLowerCase())
      ? createClient : undefined,
  });
  const searchProps = { active, onActive: setActive, results };
  const updateQuery = (key: "matters" | "clients" | "folders", value: string) => {
    setSearch(prev => ({ ...prev, [key]: value })); setError("");
  };
  const disabled = busy || !client || !projectName || directory.isLoading || (requireMatter && !linked) ||
    (!!lookup && customName === undefined && projects.isLoading) || waiting || folderLoadFailed ||
    (pending && !preview.ready) || rows.length > 30 || loadingClients || clientLoadFailed;
  const submit = async () => {
    if (!client || disabled || lock.current) return;
    lock.current = true; setSaving(true); setError(""); setActive(undefined);
    try {
      const prepared = new Map<string, PickedFolder>();
      if (matter || direct.length) {
        if (!directoryId || !state) throw new Error(t("back_office.write.account_unavailable"));
        const saved = await saveProjectRecords(client, cache, state, matter, direct, (row, savedClients) => {
          setCustomName(projectName); setLinked(row); setClients(savedClients);
        });
        if (pending && saved) {
          const folder = await fileMatterFolder(client, cache, saved, preview);
          prepared.set("filing", folder);
          setFiled(folder);
          setLinked({ ...saved, filing: { mode: "none" } });
          if (main === "filing") setMain(folderKey(folder));
        }
      }
      for (const item of chosen) {
        const folder = "input" in item ? item : await makeProjectFolder(client, cache, item, created.current);
        prepared.set(folderKey(item), folder);
        if ("destination" in item) {
          if (item === legacyFolder && linked && directoryId) {
            await client.setStorageFolderLink(item.workspaceId, item.destination.storageId, item.destination.path,
              { directoryId, recordId: linked.record.id, objectId: "matters" });
            setFiled(folder);
            setLegacyFolder(undefined);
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
        ...(linked && directoryId && { matters: { directoryId, recordIds: [linked.record.id] } }),
        ...(projectClients.length && directoryId ? { projectFields: [{
          id: "client", label: t("back_office.clients.singular"), labelSource: "suggested", type: "backoffice",
          objectId: "clients", multiple: true, value: { directoryId, recordIds: projectClients },
        }] } : {}),
        ...(linked?.useMatterProject && { useMatterProject: true }),
        ...(inputs.size ? { folders: [...inputs.values()] } : { folderMode: "default" }),
      });
      if (linked) rememberMatter(scope, linked.record.id);
    } catch (cause) {
      setError(folderError(cause));
      if (pending && linked.filing.mode === "create") void preview.retry();
    } finally { lock.current = false; setSaving(false); }
  };

  const { plan } = preview;
  const path = plan && pathLabel(places, plan.location);
  const id = useId();
  const matterInput = `${id}-matter`;
  const clientInput = `${id}-client`;
  const folderInput = picker.available && rows.length < 30 ? `${id}-folders` : undefined;
  const connectionError = !directory.isLoading && !source;
  return <>
    <Dialog open onOpenChange={open => { if (!open && !busy) props.onClose(); }}>
      <DialogContent className="max-h-[calc(100dvh-3rem)] max-w-xl grid-rows-[auto_minmax(0,1fr)] gap-3 p-5 sm:max-w-xl sm:p-6" showCloseButton={!busy}>
        <DialogHeader className="pe-8">
          <DialogTitle className="flex items-center gap-2 text-sm font-medium tracking-normal text-muted-foreground">
            <ObjectIcon id="projects" size={16} />{t("projects.new.title")}
          </DialogTitle>
          <DialogDescription className="sr-only">{t("project_folders.create_description")}</DialogDescription>
        </DialogHeader>
        <form className="flex min-h-0 min-w-0 flex-col" aria-busy={busy} onSubmit={event => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          void submit();
        }}>
          <div className="@container -mx-2 min-w-0 space-y-1 overflow-y-auto pb-5" inert={busy}>
            <div className="px-2 pb-3">
              <ProjectSearchInput {...searchProps} field="title" label={t("projects.name")} placeholder={t("projects.name")}
                value={name} onChange={value => { setCustomName(value); setError(""); }} />
            </div>
            {connectionError ? <div className="flex items-center justify-between gap-2 px-2 text-sm text-muted-foreground">
              <p role="status">{t("projects.matters.unavailable")}</p>
              <Button type="button" variant="outline" size="sm" onClick={() => void directory.refetch()}>{t("back_office.history.retry")}</Button>
            </div> : <BackOfficeTheme>
              <div className="space-y-1">
                <ProjectProperty icon={<ObjectIcon id="matters" />} inputId={linked ? undefined : matterInput}
                  label={t("back_office.matters.singular") + (requireMatter ? " *" : "")}>
                  {linked ? <>
                    <div className="flex min-h-9 items-center">
                      <ConnectedRecord record={linked.record} fresh={linked.fresh} onRemove={() => chooseMatter()} />
                    </div>
                    {linked.fresh && source && matterObject && <RequiredFields object={matterObject} source={source} record={linked.record}
                      onChange={record => { setLinked({ ...linked, record }); setError(""); }} />}
                  </> : <ProjectSearchInput {...searchProps} field="matters" id={matterInput} label={t("projects.new.matter_name")} value={search.matters}
                    placeholder={projectName && matterObject ? t("projects.new.suggest_matter", { name: projectName }) : t("projects.new.find_matter")}
                    onChange={value => updateQuery("matters", value)} />}
                  {requireMatter && !linked && <p className="pb-1.5 text-xs text-muted-foreground">{t("filing.matter_missing")}</p>}
                </ProjectProperty>
                <ProjectProperty icon={<ObjectIcon id="clients" />} label={t("back_office.clients.singular")} inputId={clientInput}>
                  <div className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1">
                    {loadingClients && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
                    {inheritedClients.map(record => <ConnectedRecord key={record.id} record={record} />)}
                    {direct.map(choice => <ConnectedRecord key={choice.record.id} record={choice.record} fresh={choice.fresh}
                      onRemove={() => {
                        if (!related.length && direct[0] === choice) clearFiling();
                        setClients(items => items.filter(item => item !== choice));
                      }} />)}
                    <div className="min-w-0 flex-[1_1_10rem]">
                      <ProjectSearchInput {...searchProps} field="clients" id={clientInput} label={t("projects.new.client_name")}
                        placeholder={t(projectClients.length ? "projects.new.add_client" : "projects.new.find_client")} value={search.clients}
                        onChange={value => updateQuery("clients", value)} />
                    </div>
                  </div>
                  {clientLoadFailed && <div role="alert" className="flex items-center gap-2 text-sm text-muted-foreground">
                    {t("projects.connections.unavailable")}
                    <Button type="button" size="sm" variant="outline" onClick={() => void relatedRecords.refetch()}>{t("back_office.history.retry")}</Button>
                  </div>}
                  {direct.map(choice => choice.fresh && clientObject && source &&
                    <RequiredFields key={choice.record.id} object={clientObject} record={choice.record} source={source}
                      onChange={record => { setClients(items => items.map(item => item === choice ? { ...item, record } : item)); setError(""); }} />)}
                  {linked && !linked.fresh && !related.length && direct[0] &&
                    <p className="break-words pb-1.5 text-xs text-muted-foreground">{t("projects.new.link_client", { name: recordName(direct[0].record) })}</p>}
                </ProjectProperty>
              </div>
            </BackOfficeTheme>}
            <ProjectProperty icon={<Folder size={15} aria-hidden />} label={t("project_folders.title")} inputId={folderInput}>
              {rows.length > 0 && <ul className="divide-y divide-border/60">
                {rows.map((row, index) => <ProjectFolderRow key={row.key} item={row} main={!index && rows.length > 1}
                  onEdit={row.key === "filing" ? () => setEditPath(true) : undefined}
                  onMain={index ? () => setMain(row.key) : undefined} onRemove={() => remove(row.key)} />)}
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
                  <Button type="button" size="sm" variant="outline" onClick={() => void folders.refetch()}>{t("back_office.history.retry")}</Button>
                </>}
                <Button type="button" size="sm" variant="ghost" onClick={() => setSkipFolders(true)}>{t("projects.new.skip_folders")}</Button>
              </div> : null}
              {offer && canFileLegacy && <Button type="button" size="sm" variant="outline" onClick={() => setLegacyPicker(true)}>
                <FolderPlus />{t("projects.new.create_matter_folder")}
              </Button>}
              {offer && canFile && related.length > 1 && <select className="w-full rounded-lg border border-border bg-background px-2 py-1.5 text-sm"
                aria-label={t("filing.choose_client")} value={filingClientId} onChange={event => setFilingClientId(event.target.value)}>
                <option value="">{t("filing.choose_client")}</option>
                {inheritedClients.map(record => <option key={record.id} value={record.id}>{recordName(record)}</option>)}
              </select>}
              {offer && canFile && plan && (preview.ready || plan.status === "folder") && path && <div className="flex items-center gap-2 rounded-lg bg-muted/60 px-2 py-1.5">
                <FolderPlus className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs text-muted-foreground">{t("projects.new.matter_folder")}</div>
                  <div className="text-sm break-words" title={path}>{path}</div>
                </div>
                <Button type="button" size="icon-xs" variant="ghost" aria-label={t("projects.new.edit_path")} onClick={() => setEditPath(true)}><Pencil /></Button>
                <Button type="button" size="xs" variant="outline" onClick={() => {
                  if (!linked || !preview.workspaceId) return;
                  setLinked({ ...linked, filing: plan.status === "folder"
                    ? { mode: "existing", existing: { selection: plan.location, workspaceId: preview.workspaceId, private: plan.privateParent } }
                    : { mode: "create", destination: plan.location, workspaceId: preview.workspaceId } });
                  setError("");
                }}>{t(plan.status === "folder" ? "folders.connect_found" : "files.create")}</Button>
              </div>}
              {pending && !preview.ready && <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                <span className="mr-auto" role="status">{preview.checking ? t("filing.checking") : preview.error || t("filing.path_changed")}</span>
                <Button type="button" variant="ghost" size="sm" onClick={clearFiling}>{t("common.remove")}</Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setEditPath(true)}>{t("filing.review")}</Button>
              </div>}
              {offer && canFile && preview.error && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span className="mr-auto">{preview.error}</span>
                <Button type="button" variant="ghost" size="sm" onClick={() => setEditPath(true)}>{t("projects.new.edit_path")}</Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => void preview.retry()}>{t("back_office.history.retry")}</Button>
              </div>}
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
    {editPath && linked && client && preview.target && <RecordFolderPicker client={client} places={places} target={preview.target}
      draft={{ destination: linked.filing.destination }} busy={false} error="" clearError={() => setError("")}
      onClose={() => setEditPath(false)} onSave={(request, id) => {
        setLinked({ ...linked, filing: request.action === "attach"
          ? { mode: "existing", existing: { selection: request.selection, workspaceId: id, private: request.visibility === "private" } }
          : { mode: "create", workspaceId: id, destination: request.destination } });
        setEditPath(false);
      }} />}
    {picker.dialog}
    {legacyPicker && linked && client && <FolderPickerDialog client={client} newFolder={folderNameFrom(recordName(linked.record))}
      places={{ ...places, computer: false, sources: [], legalStorage: legacyStorage }}
      onClose={() => setLegacyPicker(false)}
      onPick={folder => { setLegacyPicker(false); addFolder(folder); }}
      onPlan={folder => {
        setLegacyPicker(false);
        if (rows.some(row => row.key === folderKey(folder))) setError(t("filing.duplicate"));
        else { setError(""); setLegacyFolder(folder); }
      }} />}
  </>;
}
