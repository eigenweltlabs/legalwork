import { RemoteFolderPicker, useRemoteFolderSources, type SelectedRemoteFolder } from "./remote-folder-picker";
import { applyProjectTemplate, localizedTemplateFields, useProjectDefaultsStore } from "./project-defaults-store";
import { useProjectTemplateCatalog } from "./project-template-catalog";
import { ProjectTemplateSelect } from "./project-template-select";
import { projectFieldsSchema, type ProjectField, type ProjectRecordReference, type RemoteFolderSelection } from "@legalwork/types/workspace";
import { ProjectCreationRecordPicker } from "./project-creation-record-picker";
import { FirmPlacePicker, firmPlaceLabel, matterClientIds, type FirmPlace } from "./firm-place-picker";
import { useProjectBackOffice } from "./project-record-field";
import { ProjectProperties } from "./project-properties";
import { ProjectMetadata } from "./project-metadata";
import { isProjectQuickAction } from "./project-connections";
import { projectErrorMessage } from "./project-errors";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { folderNameFromPath } from "@/react-app/shell/route-workspaces";
import { ChevronRight, Folder, FolderPlus, Plus, Settings2, X } from "lucide-react";
import { useQueries } from "@tanstack/react-query";
import type { ProjectFolderLocation } from "@legalwork/types/workspace";
import { ConnectFolderMenu, FolderLocationIcon, folderLocationLabel } from "./connect-folder-menu";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { FolderIcon } from "@/react-app/design-system/folder-icon";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { currentLocale, t } from "@/i18n";

export type CreateProjectInput = {
  name: string;
  templateId?: string | null;
  projectFields?: ProjectField[];
  templateLanguage: "en" | "de";
  matters?: ProjectRecordReference;
  remoteFolders?: RemoteFolderSelection[];
  /** Further folders on this computer, beside the project folder. */
  localFolders?: string[];
  initializeFromFolders?: boolean;
  folderMode: "default" | "selected";
  folderPath?: string;
};

export function CreateProjectModal(props: {
  open: boolean;
  client: LegalworkServerClient | null;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onPickFolder: () => Promise<string | null>;
  onConfirm: (input: CreateProjectInput) => Promise<void>;
}) {
  const catalog = useProjectTemplateCatalog(props.client, props.open);
  const directory = useProjectBackOffice(props.open ? props.client : null);
  const defaultTemplateId = useProjectDefaultsStore((state) => state.defaultTemplateId);
  const [selection, setTemplateId] = useState<string | null | undefined>();
  const templateId = selection === undefined ? defaultTemplateId : selection;
  const templates = useProjectDefaultsStore((state) => state.templates);
  const selectedTemplate = templates.find((template) => template.id === templateId);
  const sources = useRemoteFolderSources(props.client, props.open);
  const [remoteFolders, setRemoteFolders] = useState<SelectedRemoteFolder[]>([]);
  const [initializeFromFolders, setInitializeFromFolders] = useState(false);
  const [remotePicker, setRemotePicker] = useState(false);
  const [name, setName] = useState("");
  const [editedFields, setEditedFields] = useState<ProjectField[] | null>(null);
  const [customizing, setCustomizing] = useState(false);
  const [creatingRecord, setCreatingRecord] = useState<string | null>(null);
  const onCreatingChange = useCallback((fieldId: string, creating: boolean) => {
    setCreatingRecord(current => creating ? fieldId : current === fieldId ? null : current);
  }, []);
  const templateFields = localizedTemplateFields(selectedTemplate?.fields ?? []);
  const fields = editedFields ?? templateFields;
  const quickFields = fields.filter(isProjectQuickAction);
  const detailFields = fields.filter(field => !isProjectQuickAction(field));
  // A folder LegalWork makes is in firm storage: in its matter's folder on the Files page, or under Projects.
  const [placePicker, setPlacePicker] = useState(false);
  const [placeMatters, setPlaceMatters] = useState<ProjectRecordReference | null>(null);
  const [placeClientId, setPlaceClientId] = useState<string | undefined>();
  const hasMatterField = fields.some((field) => field.type === "backoffice" && field.objectId === "matters");
  const matterId = fields.flatMap((field) => field.type === "backoffice" && field.objectId === "matters" && field.value ? field.value.recordIds : [])[0]
    ?? (hasMatterField ? undefined : placeMatters?.recordIds[0]);
  const matter = matterId ? directory.data?.records.find((record) => record.id === matterId) : undefined;
  const place: FirmPlace = matterId
    ? { kind: "matter", matterId, ...(placeClientId && matterClientIds(matter).includes(placeClientId) ? { clientId: placeClientId } : {}) }
    : { kind: "projects" };
  const firmPlace = firmPlaceLabel(directory.data, place, name.trim());
  // The place is the project's matter: the matter field (with the matter's clients), or the matter the project is created with.
  const choosePlace = (next: FirmPlace) => {
    const data = directory.data;
    setPlacePicker(false);
    setNotSure(true);
    if (!data?.directoryId) return;
    const directoryId = data.directoryId;
    const reference = next.kind === "matter" ? { directoryId, recordIds: [next.matterId] } : null;
    const clientIds = next.kind === "matter" ? matterClientIds(data.records.find((record) => record.id === next.matterId)) : [];
    setPlaceClientId(next.kind === "matter" ? next.clientId : undefined);
    setPlaceMatters(hasMatterField ? null : reference);
    if (!hasMatterField && !clientIds.length) return;
    setEditedFields(projectFieldsSchema.parse(fields.map((field) => {
      if (field.type !== "backoffice") return field;
      if (field.objectId === "matters") {
        const others = field.multiple && field.value?.directoryId === directoryId ? field.value.recordIds.filter((id) => id !== reference?.recordIds[0]) : [];
        return { ...field, value: reference ? { directoryId, recordIds: [...reference.recordIds, ...others] } : null };
      }
      if (field.objectId === "clients" && clientIds.length) return { ...field, value: { directoryId, recordIds: field.multiple ? clientIds : clientIds.slice(0, 1) } };
      return field;
    })));
  };
  const setValue = (id: string, value: ProjectField["value"]) =>
    setEditedFields(current => projectFieldsSchema.parse((current ?? fields).map(field => field.id === id ? { ...field, value } : field)));
  const changeTemplate = (id: string | null) => {
    const template = templates.find(item => item.id === id) ?? { id: "none", name: "", fields: [] };
    const next = applyProjectTemplate(fields, template);
    if (next.length > 50) { setPickError(t("projects.templates.too_many_fields")); return; }
    setTemplateId(id);
    if (editedFields !== null) setEditedFields(next);
  };
  const [showFolderInput, setShowFolderInput] = useState(false);
  const [folder, setFolder] = useState("");
  const [extraFolders, setExtraFolders] = useState<string[]>([]);
  const [notSure, setNotSure] = useState(false);
  const locations = useFolderLocations(props.client, [folder, ...extraFolders]);
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  useEffect(() => {
    if (props.open) {
      setName("");
      setEditedFields(null);
      setCustomizing(false);
      setCreatingRecord(null);
      setTemplateId(undefined);
      setRemoteFolders([]); setInitializeFromFolders(false); setRemotePicker(false);
      setShowFolderInput(false);
      setFolder("");
      setExtraFolders([]);
      setNotSure(false);
      setPickError(null);
      setPlacePicker(false); setPlaceMatters(null); setPlaceClientId(undefined);
    }
  }, [props.open]);
  const hasFolders = Boolean(folder.trim() || remoteFolders.length);
  const setup = initializeFromFolders && hasFolders;
  useEffect(() => {
    if (!hasFolders) setInitializeFromFolders(false);
  }, [hasFolders]);
  const pick = async () => {
    setPicking(true);
    setPickError(null);
    try {
      const path = await props.onPickFolder();
      if (!path) return;
      setNotSure(false);
      // The first folder becomes the project folder; further ones are connected beside it.
      if (!folder.trim()) setFolder(path);
      else if (path !== folder) setExtraFolders((items) => items.includes(path) ? items : [...items, path]);
    } catch (error) {
      setPickError(
        projectErrorMessage(error),
      );
    } finally {
      setPicking(false);
    }
  };
  // A browser has no folder dialog: it names the project folder by its path.
  const connectComputerFolder = () => { if (isDesktopRuntime()) void pick(); else if (!folder) setShowFolderInput(true); };
  const onStorage = sources.data?.sources.length && remoteFolders.length < 30 ? () => setRemotePicker(true) : undefined;
  return (
    <>
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open && !props.submitting) props.onClose();
      }}
    >
      <DialogContent
        className="max-h-[calc(100dvh-3rem)] gap-6 overflow-y-auto rounded-3xl p-7 sm:max-w-xl sm:p-8"
        showCloseButton={!props.submitting}
      >
        <DialogHeader>
          <DialogTitle className="text-2xl font-semibold tracking-tight">{t("projects.create")}</DialogTitle>
          <DialogDescription className="sr-only">
            {t("projects.create_description")}
          </DialogDescription>
        </DialogHeader>
        <form
          className="min-w-0 space-y-5"
          onSubmit={(event) => {
            if (event.target !== event.currentTarget) return;
            event.preventDefault();
            if (!catalog.ready || props.submitting || creatingRecord) return;
            void props.onConfirm({
              name: (name.trim() || (folder.trim() ? folderNameFromPath(folder.trim()) : remoteFolders[0]?.name) || "Project").slice(0, 120),
              ...(editedFields !== null ? { projectFields: editedFields } : { templateId }),
              templateLanguage: currentLocale(),
              initializeFromFolders: setup,
              remoteFolders: remoteFolders.map(({ sourceWorkspaceId, connectionId, path }) => ({ sourceWorkspaceId, connectionId, path })),
              ...(folder.trim() && extraFolders.length ? { localFolders: extraFolders } : {}),
              folderMode: folder.trim() ? "selected" : "default",
              ...(folder.trim() ? { folderPath: folder.trim() } : {}),
              ...(placeMatters && !hasMatterField ? { matters: placeMatters } : {}),
            });
          }}
        >
          <InputGroup className="h-12 rounded-xl bg-background">
            <InputGroupAddon className="h-full border-r border-border px-4 text-foreground"><Folder className="size-5" /></InputGroupAddon>
            <InputGroupInput autoFocus required={!setup} maxLength={120} aria-label={t("projects.name")} placeholder={t(setup ? "projects.setup.name_placeholder" : "projects.name")} value={name} disabled={props.submitting} className="h-full px-4 text-base" onChange={(event) => setName(event.target.value)} />
          </InputGroup>
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              <ProjectTemplateSelect compact value={templateId} onChange={changeTemplate} disabled={props.submitting || !catalog.ready} />
              <Button type="button" variant="ghost" size="sm" className="text-xs text-muted-foreground" disabled={props.submitting || !catalog.ready} onClick={() => setCustomizing(true)}><Settings2 className="size-3.5" />{t("projects.customize_connections")}</Button>
            </div>
            {props.open && quickFields.length > 0 && <div className="flex flex-wrap items-start gap-2">
              {quickFields.map(field => <ProjectCreationRecordPicker key={`${templateId}:${field.id}`} client={props.client} state={directory.data}
                field={field} disabled={props.submitting || !catalog.ready} onCreatingChange={onCreatingChange}
                onChange={value => setValue(field.id, value)} />)}
            </div>}
            {detailFields.length > 0 && <details key={templateId} className="group">
              <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-md py-1 text-sm text-muted-foreground [&::-webkit-details-marker]:hidden">
                <ChevronRight aria-hidden className="size-3.5 group-open:rotate-90" />{t("projects.metadata")} ({detailFields.length})
              </summary>
              <ProjectProperties client={props.client} fields={detailFields} onSave={async (id, value) => setValue(id, value)} />
            </details>}
            {directory.error && fields.some(field => field.type === "backoffice") && <p role="alert" className="text-xs text-destructive">{t("projects.connections.unavailable")}</p>}
          </div>
          <fieldset disabled={props.submitting || picking} className="min-w-0 space-y-3">
            <legend className="mb-3 text-sm font-medium">{t("folders.title")}</legend>
            <div className="overflow-hidden rounded-xl border border-border">
              {folder && isDesktopRuntime() && <FolderRow name={folderNameFromPath(folder)} title={folder} location={locations.get(folder)}
                detail={`${folderLocationLabel(locations.get(folder))} · ${t("folders.project_folder")}`} removeLabel={t("projects.remove_source")}
                onRemove={() => { setFolder(extraFolders[0] ?? ""); setExtraFolders((items) => items.slice(1)); }} />}
              {showFolderInput && !isDesktopRuntime() && <div className="flex items-center gap-2 px-4 py-3">
                <Input aria-label={t("projects.location")} placeholder={t("projects.location")} value={folder} onChange={(event) => setFolder(event.target.value)} />
                <Button type="button" variant="ghost" size="icon-sm" aria-label={t("projects.remove_source")} onClick={() => { setFolder(""); setShowFolderInput(false); }}><X /></Button>
              </div>}
              {!folder.trim() && (notSure || remoteFolders.length > 0) && <FolderRow name={t("folders.new_folder")} detail={t("folders.new_folder_place", { place: firmPlace })} title={firmPlace} wrapDetail icon={<FolderPlus className="size-5 shrink-0 text-muted-foreground" />}
                action={<Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setPlacePicker(true)}>{t("folders.place_change")}</Button>}
                removeLabel={t("projects.remove_source")} onRemove={notSure && !remoteFolders.length ? () => setNotSure(false) : undefined} />}
              {extraFolders.map((path) => <FolderRow key={path} name={folderNameFromPath(path)} title={path} location={locations.get(path)} detail={folderLocationLabel(locations.get(path))}
                removeLabel={t("projects.remove_source")} onRemove={() => setExtraFolders((items) => items.filter((item) => item !== path))} />)}
              {remoteFolders.map((item, index) => <FolderRow key={`${item.sourceWorkspaceId}:${item.connectionId}:${item.path}`} name={item.name} title={`${item.connectionName} / ${item.displayPath}`} location="storage"
                detail={`${item.connectionName}${item.displayPath ? ` / ${item.displayPath}` : ""}`} removeLabel={t("folders.remove")}
                onRemove={() => setRemoteFolders((items) => items.filter((_, i) => i !== index))} />)}
              {!hasFolders && !notSure && !showFolderInput ? <div className="flex min-h-36 flex-col items-center justify-center gap-4 p-5 text-center">
                <p className="text-sm text-muted-foreground">{t("folders.empty_question")}</p>
                <div className="flex flex-wrap justify-center gap-2">
                  <Button type="button" variant="secondary" size="sm" className="rounded-full" onClick={() => setPlacePicker(true)}><FolderPlus />{t("files.new_folder")}</Button>
                  <ConnectFolderMenu trigger={<Button type="button" variant="secondary" size="sm" className="rounded-full"><Plus />{t("folders.connect")}</Button>} onComputer={connectComputerFolder} onStorage={onStorage} />
                  <Button type="button" variant="ghost" size="sm" className="rounded-full" onClick={() => setNotSure(true)}>{t("folders.not_sure")}</Button>
                </div>
              </div> : <div className="px-2 py-1.5">
                <ConnectFolderMenu align="start" trigger={<Button type="button" variant="ghost" size="sm" className="text-muted-foreground"><Plus />{t(hasFolders ? "folders.connect_another" : "folders.connect")}</Button>} onComputer={connectComputerFolder} onStorage={onStorage} />
              </div>}
            </div>
            <p className="text-xs text-muted-foreground">{t(hasFolders ? "projects.setup.source_hint" : "projects.source_default_hint")}</p>
          </fieldset>
          <div className="flex items-start justify-between gap-5 border-t border-border/60 pt-5">
            <div className="space-y-1.5"><label htmlFor="project-folder-setup" className="cursor-pointer text-sm font-medium">{t("projects.setup.label")}</label><p id="project-folder-setup-hint" className="text-xs leading-relaxed text-muted-foreground">{t(hasFolders ? "projects.setup.hint" : "projects.setup.choose_first")}</p></div>
            <Switch id="project-folder-setup" className="mt-0.5" checked={setup} onCheckedChange={setInitializeFromFolders} disabled={!hasFolders || props.submitting || picking} aria-describedby="project-folder-setup-hint" />
          </div>
          {catalog.isError ? <p role="alert" className="text-sm text-destructive">{t("projects.templates.load_failed")} <Button type="button" variant="link" onClick={() => void catalog.refetch()}>{t("projects.templates.reload")}</Button></p> : null}
          {props.error || pickError ? (
            <p role="alert" className="text-sm text-destructive">
              {props.error || pickError || t("projects.failed")}
            </p>
          ) : null}
          <DialogFooter className="mx-0 mb-0 mt-7 gap-3 border-0 bg-transparent p-0">
            <Button
              type="button"
              variant="ghost"
              disabled={props.submitting}
              onClick={props.onClose}
            >
              {t("projects.cancel")}
            </Button>
            <Button
              type="submit"
              disabled={
                props.submitting || picking || Boolean(creatingRecord) || !catalog.ready ||
                (!setup && !name.trim()) ||
                !props.client
              }
            >
              {props.submitting ? t("projects.creating") : t(setup ? "projects.setup.create" : "projects.create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    {props.open && customizing && <Dialog open onOpenChange={setCustomizing}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>{t("projects.customize_connections")}</DialogTitle><DialogDescription>{t("projects.customize_connections_hint")}</DialogDescription></DialogHeader>
        <ProjectMetadata client={props.client} details={{ fields }} showTemplates={false} onCancel={() => setCustomizing(false)} onSave={async next => { setEditedFields(next); setCustomizing(false); }} />
      </DialogContent>
    </Dialog>}
    {placePicker && <FirmPlacePicker client={props.client} state={directory.data} projectName={name.trim()} value={place} onClose={() => setPlacePicker(false)} onChoose={choosePlace} />}
    {remotePicker && props.client && <RemoteFolderPicker client={props.client} sources={sources.data?.sources ?? []} onClose={() => setRemotePicker(false)} onSelect={(item) => { setRemoteFolders((items) => items.some((value) => value.sourceWorkspaceId === item.sourceWorkspaceId && value.connectionId === item.connectionId && value.path === item.path) ? items : [...items, item]); setRemotePicker(false); }} />}
    </>
  );
}

function useFolderLocations(client: LegalworkServerClient | null, paths: string[]) {
  const wanted = paths.filter(Boolean);
  const results = useQueries({ queries: wanted.map((path) => ({
    queryKey: ["folder-location", client?.baseUrl, path],
    queryFn: () => client!.folderLocation(path),
    enabled: Boolean(client) && isDesktopRuntime(),
    staleTime: 60_000, retry: false,
  })) });
  return new Map(wanted.flatMap((path, index): [string, ProjectFolderLocation][] => { const data = results[index]?.data; return data ? [[path, data]] : []; }));
}

function FolderRow(props: { name: string; detail: string; title?: string; location?: ProjectFolderLocation | "storage"; icon?: ReactNode; action?: ReactNode; wrapDetail?: boolean; removeLabel: string; onRemove?: () => void }) {
  return <div className="flex items-center gap-3 border-b border-border/60 px-4 py-3">
    {props.icon ?? <FolderIcon className="size-5 shrink-0" />}
    <div className="min-w-0 flex-1" title={props.title}>
      <p className="truncate text-sm">{props.name}</p>
      <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">{props.location && <FolderLocationIcon kind={props.location === "storage" ? "storage" : props.location.kind} brand={props.location !== "storage" && props.location.kind === "cloud" ? { service: props.location.service } : undefined} className="size-3.5 shrink-0" />}<span className={props.wrapDetail ? "line-clamp-2 break-words" : "truncate"}>{props.detail}</span></p>
    </div>
    {props.action}
    {props.onRemove && <Button type="button" variant="ghost" size="icon-sm" aria-label={props.removeLabel} onClick={props.onRemove}><X /></Button>}
  </div>;
}
