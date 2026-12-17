import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Briefcase, Check, FolderPlus, Loader2, Plus, Undo2 } from "lucide-react";
import { folderFields, validateBackOfficeValues, type BackOfficeRecord } from "@legalwork/types/back-office";
import type { FolderLink } from "@legalwork/types/file-storage";
import type { FirstProjectDetails, ProjectFolderInput, ProjectRecordReference } from "@legalwork/types/workspace";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { currentLocale, t } from "@/i18n";
import { ObjectIcon } from "../back-office/object-icon";
import { creatableRecordObject } from "../back-office/record-creation-values";
import { queryRecords, useDebounced, useRecordPages } from "../back-office/record-pages";
import { folderError } from "../files/folder-plan";
import { rememberMatter } from "./matter-picker-options";
import { ClientPicker, DraftFields, MatterSearch, draftRecord, recordName } from "./project-creation-record-picker";
import {
  clientIds, filingLocation, filingRow, folderKey, matchesFiling, MatterFolderFields, pickedFolder, ProjectFolderRow, projectFolderRow, useProjectFiling,
  type ProjectFolderChoice, type ProjectMatter,
} from "./project-creation-folders";
import { fileMatterFolder, makeProjectFolder, saveProjectRecords, withClient } from "./project-creation-save";
import { folderNameFrom, FolderPickerDialog, useFolderPicker, type PickedFolder, type PlannedProjectFolder } from "./project-folder-picker";
import { useProjectBackOffice } from "./project-record-field";

export type CreateProjectInput = {
  name: string;
  templateId?: string | null;
  firstProjectRecords?: Pick<FirstProjectDetails, "client" | "matter">;
  templateLanguage: "en" | "de";
  matters?: ProjectRecordReference;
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

type Step = "connect" | "matter" | "filing" | "client" | "project";
type Editor = { draft: ProjectMatter; from: "project" | "connect" };

export function CreateProjectModal(props: Props) {
  return props.open ? <ProjectForm {...props} /> : null;
}

function ProjectForm(props: Props) {
  const directory = useProjectBackOffice(props.client);
  const state = directory.data;
  const scope = JSON.stringify([props.client?.baseUrl, state?.directoryId, state?.permissions.userId,
    state?.permissions.principalKey, state?.permissions.replicaId]);
  return <ProjectSteps key={scope} {...props} directory={directory} scope={scope} />;
}

function ProjectSteps({ client, workspaceId, directory, scope, ...props }: Props & {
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
  const available = Boolean(directoryId && model?.objects.some(object => object.id === "matters" && !object.archived));
  const [step, setStep] = useState<Step>("connect");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<BackOfficeRecord>();
  const [linked, setLinked] = useState<ProjectMatter>();
  const [editor, setEditor] = useState<Editor>();
  const [newClient, setNewClient] = useState<BackOfficeRecord>();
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
  const [confirmClose, setConfirmClose] = useState(false);
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const created = useRef(new Set<PlannedProjectFolder>());
  const busy = saving || props.submitting;
  const edit = editor?.draft;
  const go = (next: Step) => { setError(""); setStep(next); };
  const update = (patch: Partial<ProjectMatter>) => {
    if (editor) setEditor({ ...editor, draft: { ...editor.draft, ...patch } });
    setError("");
  };
  const link = (next?: ProjectMatter) => {
    if (next?.record.id !== linked?.record.id) {
      setSkipFolders(false); setOmitted([]); setFiled(undefined); setLegacyFolder(undefined);
      if (!extras.some(folder => folderKey(folder) === main)) setMain("");
      if (!customName?.trim()) setCustomName(undefined);
    }
    setSearch("");
    setEditor(undefined);
    setNewClient(undefined);
    setLinked(next);
    setSelected(next?.record);
    go("project");
  };
  const connect = () => {
    if (!selected) return;
    if (linked?.record.id === selected.id) link(linked);
    else link({ record: selected, fresh: false, filing: { mode: "none" } });
  };
  const close = () => {
    if (busy) return;
    if (confirmClose) { setConfirmClose(false); return; }
    if (step === "client") { setNewClient(undefined); back(); return; }
    if (step === "matter" || step === "filing") { setEditor(undefined); setNewClient(undefined); back(); return; }
    if (linked || selected || customName?.trim() || extras.length || edit && recordName(edit.record) || newClient && recordName(newClient))
      setConfirmClose(true);
    else props.onClose();
  };

  const addFolder = (item: ProjectFolderChoice) => {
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
  const suggested = linked && (linked.fresh || projects.data?.total === 0) ? recordName(linked.record).slice(0, 120) : "";
  const name = customName ?? suggested;
  const projectName = name.trim();
  const editing = step === "matter" || step === "filing" || step === "client";
  const active = editing ? edit : step === "project" ? linked : undefined;
  const preview = useProjectFiling(client, state, field, places, active,
    editing && active?.fresh ? customName?.trim() || recordName(active.record) : projectName);
  const pending = linked && linked.filing.mode !== "none" && !filed;
  const proposed = pending ? filingRow(linked.filing, preview, places) : undefined;
  const proposedLocation = pending ? filingLocation(linked.filing, preview) : undefined;
  const chosen = [...includes, ...(legacyFolder ? [legacyFolder] : []), ...extras.filter(item =>
    !matchesFiling(item, proposedLocation) && !includes.some(folder => folderKey(folder) === folderKey(item)))];
  const rows = [...proposed ? [proposed] : [], ...chosen.map(folder => projectFolderRow(folder, places))];
  const primary = rows.findIndex(item => item.key === main);
  if (primary > 0) rows.unshift(...rows.splice(primary, 1));
  const clientName = newClient ? recordName(newClient) : "";
  const term = useDebounced(clientName, 180);
  const matches = useRecordPages(source, { objectId: "clients", query: term, limit: 50 }, step === "client" && Boolean(term));
  const duplicate = matches.rows.find(item => recordName(item).toLocaleLowerCase() === clientName.toLocaleLowerCase());
  const canFile = Boolean(field && places.workspaceId && picker.available);
  const legacyStorage = places.legalStorage && state?.scope !== "local";
  const canFileLegacy = Boolean(model && model.templateVersion < 14 && places.workspaceId && (legacyStorage || places.drives.length));
  const createMatter = () => {
    if (!matterObject || !state) return;
    if (editor?.from === "connect" && edit?.fresh && edit.record.id !== linked?.record.id) {
      go("matter");
      return;
    }
    setNewClient(undefined);
    const automatic = field?.automatic && (places.loading || canFile && places.roots.some(root => root.id === field.storageId && root.writable));
    setEditor({ from: "connect", draft: { record: draftRecord(state, matterObject, search.trim() || customName?.trim() || ""), fresh: true,
      useMatterProject: matterObject.createProjects, filing: { mode: automatic ? "create" : "none" } } });
    go("matter");
  };
  const review = (start = false) => {
    if (!linked) return;
    setNewClient(undefined);
    setEditor({ from: "project", draft: start ? { ...linked, filing: { ...linked.filing, mode: "create" } } : linked });
    go(linked.fresh ? "matter" : "filing");
  };
  const remove = (key: string) => {
    if (key === "filing" && linked) setLinked({ ...linked, client: linked.fresh ? linked.client : undefined, filing: { mode: "none" } });
    else {
      if (legacyFolder && folderKey(legacyFolder) === key) setLegacyFolder(undefined);
      if (inherited.some(folder => folderKey(folder) === key)) setOmitted([...omitted, key]);
      setExtras(extras.filter(folder => folderKey(folder) !== key));
    }
    if (key === main) setMain("");
    setError("");
  };
  const back = () => {
    if (step === "client") go(edit?.fresh ? "matter" : "filing");
    else if (editing) go(editor?.from ?? "connect");
    else go("connect");
  };

  const submit = async () => {
    if (!client || busy || lock.current || !projectName || (requireMatter && !linked) || !preview.ready || waiting || folderLoadFailed || rows.length > 30) return;
    lock.current = true; setSaving(true); setError("");
    try {
      const prepared = new Map<string, PickedFolder>();
      if (linked) {
        if (!directoryId || !state) throw new Error(t("back_office.write.account_unavailable"));
        const saved = await saveProjectRecords(client, cache, state, linked, row => {
          setCustomName(projectName); setLinked(row); setSelected(row.record); setEditor(undefined);
        });
        if (pending) {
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
        ...(linked?.useMatterProject && { useMatterProject: true }),
        ...(inputs.size ? { folders: [...inputs.values()] } : { folderMode: "default" }),
      });
      if (linked) rememberMatter(scope, linked.record.id);
    } catch (cause) {
      setError(folderError(cause));
      if (pending && linked.filing.mode === "create") void preview.retry();
    } finally { lock.current = false; setSaving(false); }
  };
  const disabled = busy || !client || directory.isLoading || (step === "connect" ? !selected :
    step === "client" ? !clientName || term !== clientName || matches.fetching :
    editing ? !edit || !recordName(edit.record) || !preview.ready :
    !projectName || waiting || folderLoadFailed || !preview.ready || (requireMatter && !linked) || rows.length > 30);
  const advance = () => {
    if (disabled) return;
    setError("");
    try {
      if (step === "connect") connect();
      else if (step === "client" && newClient && clientObject) {
        const record = { ...newClient, values: { ...newClient.values, name: clientName } };
        if (!duplicate) validateBackOfficeValues(clientObject, record.values);
        update({ client: { record: duplicate ?? record, fresh: !duplicate }, filing: { mode: edit?.filing.mode ?? "none", existing: edit?.filing.existing } });
        setNewClient(undefined);
        back();
      } else if (editing && edit) {
        if (edit.fresh && matterObject) validateBackOfficeValues(matterObject, withClient(edit).values);
        link(!edit.fresh && edit.filing.mode === "none" ? { ...edit, client: undefined } : edit);
      } else if (step === "project") void submit();
    } catch (cause) { setError(folderError(cause)); }
  };

  const canAdd = picker.available && rows.length < 30;
  const canCreateMatterFolder = linked && !waiting && !folderLoadFailed && !skipFolders && !inherited.length &&
    !pending && !legacyFolder && (canFile || canFileLegacy);
  const title = step === "client" ? t("projects.new.client")
    : step === "matter" ? t(editor?.from === "project" ? "projects.new.edit_matter" : "projects.new.matter")
    : step === "filing" ? t("projects.new.matter_folder") : t("projects.new.title");
  const ids = edit && !edit.fresh ? clientIds(edit) : [];
  return <>
    <Dialog key={step} open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent className="max-h-[calc(100dvh-3rem)] gap-6 overflow-y-auto rounded-3xl p-7 sm:max-w-xl sm:p-8" showCloseButton={!busy}>
        {confirmClose ? <>
          <DialogHeader>
            <DialogTitle>{t("projects.new.discard_title")}</DialogTitle>
            <DialogDescription>{t("projects.new.discard_hint")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirmClose(false)}>{t("projects.new.keep")}</Button>
            <Button type="button" variant="destructive" onClick={props.onClose}>{t("projects.new.discard")}</Button>
          </DialogFooter>
        </> : <>
          <DialogHeader className="gap-5 pr-7">
            {(step === "connect" || step === "project") && <ol className="flex items-center gap-2 text-xs font-medium">
              <li aria-current={step === "connect" ? "step" : undefined} className="flex items-center gap-2 text-muted-foreground aria-[current=step]:text-foreground">
                <span className="grid size-5 place-items-center rounded-full bg-primary text-primary-foreground">
                  {step === "project" ? <Check className="size-3.5" /> : 1}
                </span>
                {t("back_office.matters.singular")}
              </li>
              <li aria-hidden className="h-px w-6 bg-border" />
              <li aria-current={step === "project" ? "step" : undefined} className="flex items-center gap-2 text-muted-foreground aria-[current=step]:text-foreground">
                <span className="grid size-5 place-items-center rounded-full border border-border aria-[current=step]:border-primary aria-[current=step]:bg-primary aria-[current=step]:text-primary-foreground"
                  aria-current={step === "project" ? "step" : undefined}>2</span>
                {t("projects.project")}
              </li>
            </ol>}
            <DialogTitle className="text-2xl font-semibold tracking-tight">{title}</DialogTitle>
            <DialogDescription className={step === "filing" ? "" : "sr-only"}>
              {step === "filing" && edit ? recordName(edit.record) : t("projects.create")}
            </DialogDescription>
          </DialogHeader>
          <form className="min-w-0 space-y-5" aria-busy={busy} onSubmit={event => {
            if (event.target !== event.currentTarget) return;
            event.preventDefault(); advance();
          }}>
            <div className="min-w-0 space-y-5" inert={busy}>
              {step === "connect" && !requireMatter && <Button type="button" variant="outline"
                className="h-12 w-full justify-start gap-3 rounded-xl px-4" disabled={directory.isLoading || busy} onClick={() => link()}>
                <Briefcase className="size-4 text-muted-foreground" />
                {t("projects.new.skip")}
                <ArrowRight className="ml-auto size-4" />
              </Button>}
              {step === "connect" && <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-medium">{t("projects.new.connect")}</h3>
                  {matterObject && <Button type="button" size="sm" variant="outline" onClick={createMatter}><Plus />{t("projects.new.matter")}</Button>}
                </div>
                {directory.isLoading ? <Loader2 className="mx-auto my-6 size-5 animate-spin text-muted-foreground" />
                  : source && available ? <MatterSearch source={source} scope={scope} query={search} selected={selected} draft={linked?.fresh ? linked.record : undefined}
                    onQuery={value => { setSearch(value); setSelected(undefined); }} onSelect={setSelected} />
                  : <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
                    <p role="status">{t(requireMatter ? "projects.connections.unavailable" : "projects.matters.unavailable")}</p>
                    <Button type="button" variant="outline" size="sm" onClick={() => void directory.refetch()}>{t("back_office.history.retry")}</Button>
                  </div>}
                {requireMatter && <p className="text-xs text-muted-foreground">{t("filing.matter_missing")}</p>}
              </div>}
              {step === "client" && newClient && source && clientObject && <>
                <DraftFields object={clientObject} record={newClient} source={source} onChange={record => { setNewClient(record); setError(""); }} />
                {duplicate && <p role="status" className="text-sm text-muted-foreground">{t("projects.new.duplicate_client")}</p>}
              </>}
              {(step === "matter" || step === "filing") && edit && source && <>
                {edit.fresh && matterObject && <DraftFields object={matterObject} source={source} record={edit.record} onChange={record => update({ record })} />}
                {ids.length !== 1 && <ClientPicker source={source} allowed={ids} value={edit.client}
                  onChange={choice => update({ client: choice, filing: { mode: edit.filing.mode, existing: edit.filing.existing } })}
                  onNew={clientObject && state ? initial => { setNewClient(current => current ?? draftRecord(state, clientObject, initial)); go("client"); } : undefined} />}
                {field && client && (canFile || edit.filing.mode !== "none") && <MatterFolderFields client={client} field={field} places={places} preview={preview}
                  filing={edit.filing} onChange={filing => update({ filing })} />}
              </>}
              {step === "project" && <>
                <div className="space-y-2">
                  <InputGroup className="h-12 rounded-xl bg-background">
                    <InputGroupAddon className="h-full border-r border-border px-4 text-foreground"><Briefcase className="size-5" /></InputGroupAddon>
                    <InputGroupInput autoFocus required maxLength={120} aria-label={t("projects.name")} placeholder={t("projects.name")}
                      value={name} className="h-full px-4 text-base" onChange={event => { setCustomName(event.target.value); setError(""); }} />
                  </InputGroup>
                  {lookup && !projectName && !linked?.useMatterProject && Boolean(projects.data?.total) && <p className="text-xs text-muted-foreground">{t("projects.new.already_linked")}</p>}
                </div>
                {linked && <div className="space-y-2">
                  <div className="text-sm font-medium">{t("back_office.matters.singular")}</div>
                  <div className="flex min-w-0 items-center gap-2 rounded-xl border border-border py-2 pl-4 pr-2">
                    <ObjectIcon id="matters" className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate text-sm">{recordName(linked.record)}</span>
                    {linked.fresh && <Button variant="ghost" type="button" size="sm" onClick={() => review()}>{t("common.edit")}</Button>}
                    <Button type="button" variant="ghost" size="sm" onClick={() => go("connect")}>{t("projects.new.change")}</Button>
                  </div>
                </div>}
                <fieldset className="min-w-0 space-y-2">
                  <legend className="mb-2 text-sm font-medium">{t("project_folders.title")}</legend>
                  {waiting || folderLoadFailed ? <div className="flex flex-wrap items-center gap-2 text-sm">
                    {waiting ? <Loader2 className="mr-auto size-4 animate-spin text-muted-foreground" /> : <>
                      <p role="alert" className="mr-auto text-destructive">{t("projects.new.load_folders")}</p>
                      <Button type="button" size="sm" variant="outline" onClick={() => void folders.refetch()}>{t("back_office.history.retry")}</Button>
                    </>}
                    <Button type="button" size="sm" variant="ghost" onClick={() => setSkipFolders(true)}>{t("projects.new.skip_folders")}</Button>
                  </div> : null}
                  {pending && !preview.ready && <div className="flex items-center justify-between gap-3 text-sm text-muted-foreground">
                    <span role="status">{preview.checking ? t("filing.checking") : preview.error || (preview.plan?.status === "folder" ? t("filing.folder_exists") : t("filing.unavailable"))}</span>
                    <Button type="button" variant="outline" size="sm" onClick={() => review()}>{t("filing.review")}</Button>
                  </div>}
                  <div className="overflow-hidden rounded-xl border border-border">
                    {rows.length > 0 && <ul className="divide-y divide-border">
                      {rows.map((row, index) => <ProjectFolderRow key={row.key} item={row} main={!index && rows.length > 1}
                        onEdit={row.key === "filing" ? () => review() : undefined}
                        onMain={index ? () => setMain(row.key) : undefined} onRemove={() => remove(row.key)} />)}
                    </ul>}
                    {(!rows.length || canAdd || canCreateMatterFolder || skipFolders || !!omitted.length) &&
                      <div className={rows.length ? "border-t border-border p-3" : "flex min-h-36 flex-col justify-center gap-4 p-5"}>
                        {!rows.length && <p className="text-center text-sm text-muted-foreground">
                          {t(canAdd || canCreateMatterFolder ? "project_folders.add_hint" : "projects.choose_folder")}
                        </p>}
                        <div className="flex flex-wrap justify-center gap-2">
                          {canCreateMatterFolder && <Button type="button" variant="secondary" size="sm" className="rounded-full"
                            onClick={() => canFileLegacy ? setLegacyPicker(true) : review(true)}>
                            <FolderPlus />{t("projects.new.create_matter_folder")}
                          </Button>}
                          {canAdd && <Button type="button" variant="secondary" size="sm" className="rounded-full"
                            onClick={() => void picker.choose().catch(cause => setError(folderError(cause)))}>
                            <Plus />{t(rows.length ? "project_folders.add_another" : "project_folders.add_first")}
                          </Button>}
                          {(skipFolders || !!omitted.length) && <Button type="button" size="sm" variant="ghost" className="rounded-full"
                            onClick={() => { setSkipFolders(false); setOmitted([]); }}>
                            <Undo2 />{t("projects.new.restore")}
                          </Button>}
                        </div>
                      </div>}
                  </div>
                  {rows.length > 1 && <p className="text-xs text-muted-foreground">{t("project_folders.main_hint")}</p>}
                  {rows.length > 30 && <p role="alert" className="text-sm text-destructive">{t("projects.new.limit")}</p>}
                </fieldset>
              </>}
            </div>
            {(error || step === "project" && props.error) && <p role="alert" className="text-sm text-destructive">{error || props.error}</p>}
            <DialogFooter className="mx-0 mb-0 mt-7 gap-3 border-0 bg-transparent p-0">
              {step !== "connect" && <Button type="button" variant="ghost" disabled={busy} onClick={back}>{t("common.back")}</Button>}
              <Button type="submit" disabled={disabled}>
                {busy && <Loader2 className="animate-spin" />}
                {step === "project" ? t(busy ? "projects.creating" : "projects.create")
                  : step === "client" && duplicate ? t("projects.new.use_client") : t("common.continue")}
              </Button>
            </DialogFooter>
          </form>
        </>}
      </DialogContent>
    </Dialog>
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
