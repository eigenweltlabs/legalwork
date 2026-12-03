import { applyProjectTemplate, localizedTemplateFields, useProjectDefaultsStore } from "./project-defaults-store";
import { useProjectTemplateCatalog } from "./project-template-catalog";
import { ProjectTemplateSelect } from "./project-template-select";
import { projectFieldsSchema, type ProjectField, type ProjectFolderInput, type ProjectRecordReference } from "@legalwork/types/workspace";
import { ProjectCreationRecordPicker } from "./project-creation-record-picker";
import { FolderKindIcon, folderNameFor, useFolderPicker, validFolderName, type PickedFolder } from "./project-folder-picker";
import { useProjectBackOffice } from "./project-record-field";
import { ProjectProperties } from "./project-properties";
import { ProjectMetadata } from "./project-metadata";
import { isProjectQuickAction } from "./project-connections";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Briefcase, ChevronRight, Eye, Plus, Settings2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Switch } from "@/components/ui/switch";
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
  initializeFromFolders?: boolean;
  /** The project's folders, main first. */
  folders?: ProjectFolderInput[];
  /** `default` without `folders`: a new folder named after the project, in Legal storage when signed in to a firm, else on this computer. Onboarding's `selected` names a folder on this computer (`folderPath`). */
  folderMode?: "default" | "selected";
  folderPath?: string;
};

/**
 * Creates a project: a name, details, and the folders it works with. The
 * first folder is its main folder; the names are independent.
 */
export function CreateProjectModal(props: {
  open: boolean;
  client: LegalworkServerClient | null;
  /** A project of this server, to browse Legal storage through. */
  workspaceId?: string | null;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (input: CreateProjectInput) => Promise<void>;
}) {
  const catalog = useProjectTemplateCatalog(props.client, props.open);
  const directory = useProjectBackOffice(props.open ? props.client : null);
  const defaultTemplateId = useProjectDefaultsStore((state) => state.defaultTemplateId);
  const [selection, setTemplateId] = useState<string | null | undefined>();
  const templateId = selection === undefined ? defaultTemplateId : selection;
  const templates = useProjectDefaultsStore((state) => state.templates);
  const selectedTemplate = templates.find((template) => template.id === templateId);
  const [name, setName] = useState("");
  const [initializeFromFolders, setInitializeFromFolders] = useState(false);
  const [editedFields, setEditedFields] = useState<ProjectField[] | null>(null);
  const [customizing, setCustomizing] = useState(false);
  const [creatingRecord, setCreatingRecord] = useState<string | null>(null);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const onCreatingChange = useCallback((fieldId: string, creating: boolean) => {
    setCreatingRecord(current => creating ? fieldId : current === fieldId ? null : current);
  }, []);
  const templateFields = localizedTemplateFields(selectedTemplate?.fields ?? []);
  const fields = editedFields ?? templateFields;
  const quickFields = fields.filter(isProjectQuickAction);
  const detailFields = fields.filter(field => !isProjectQuickAction(field));
  // The folders: a new one named after the project until the user chooses (`withDefault`), then theirs, main first.
  const [chosen, setChosen] = useState<PickedFolder[]>([]);
  const [withDefault, setWithDefault] = useState(true);
  const picker = useFolderPicker({
    client: props.client, workspaceId: props.workspaceId ?? null, enabled: props.open, newFolderName: name,
    // `main`: Change… replaces the main folder (the new one named after the project, or the first chosen).
    onPick: (folder, main) => {
      const others = chosen.filter((item) => JSON.stringify(item.input) !== JSON.stringify(folder.input));
      setChosen(main ? [folder, ...(withDefault ? others : others.filter((item) => item !== chosen[0]))] : [...others, folder]);
      if (main) setWithDefault(false);
    },
  });
  const legalStorage = picker.places.legalStorage;
  const remove = (folder: PickedFolder | null) => {
    if (!folder) { setWithDefault(false); return; }
    const next = chosen.filter((item) => item !== folder);
    setChosen(next);
    // Never no folder: the new one named after the project comes back.
    if (!next.length) setWithDefault(true);
  };
  const defaultFolder = folderNameFor(name);
  // A new folder on this computer is the server's own default only: it takes no further folders.
  const canAdd = picker.available && chosen.length < 30 && (!withDefault || legalStorage);
  // The new folder named after the project goes along explicitly only in Legal storage; the one on this computer is the server's default alone.
  const explicitDefault = withDefault && chosen.length > 0 && legalStorage;
  const folders: ProjectFolderInput[] | undefined = withDefault && !chosen.length ? undefined
    : [...(explicitDefault ? [{ kind: "legal-storage-new" as const, parentId: null, name: defaultFolder }] : []), ...chosen.map((folder) => folder.input)];
  const foldersValid = !explicitDefault || validFolderName(defaultFolder);
  const folderCount = chosen.length + (withDefault ? 1 : 0);
  const folderHint = useId();
  // The main folder brings its matter and client: filled in live where the user picked none, and replaced when another folder becomes main.
  const filled = useRef<Record<string, string[]>>({});
  const records = withDefault ? undefined : chosen[0]?.records;
  const recordsKey = JSON.stringify(records ?? {});
  useEffect(() => {
    const directoryId = (records?.matter ?? records?.client)?.directoryId;
    const matter = records?.matter ? directory.data?.records.find((record) => record.id === records.matter?.recordId) : undefined;
    const matterClients = matter?.values.clients;
    const wanted = {
      matters: records?.matter ? [records.matter.recordId] : [],
      clients: records?.client ? [records.client.recordId] : Array.isArray(matterClients) ? matterClients.filter((id): id is string => typeof id === "string") : [],
    };
    const same = (left: string[], right: string[]) => left.join() === right.join();
    // Worked out here, not in a state update: React may run an update twice, and this keeps track of what it filled.
    let changed = false;
    const next = (editedFields ?? templateFields).map((field) => {
      if (field.type !== "backoffice" || (field.objectId !== "matters" && field.objectId !== "clients")) return field;
      const ours = filled.current[field.id];
      const current = field.value?.recordIds ?? [];
      // A record the user picked stays.
      if (current.length && !(ours && same(current, ours))) return field;
      const recordIds = field.multiple ? wanted[field.objectId] : wanted[field.objectId].slice(0, 1);
      if (!directoryId || !recordIds.length) {
        if (!ours) return field;
        delete filled.current[field.id];
        changed = true;
        return { ...field, value: null };
      }
      if (same(current, recordIds)) return field;
      filled.current[field.id] = recordIds;
      changed = true;
      return { ...field, value: { directoryId, recordIds } };
    });
    if (changed) setEditedFields(projectFieldsSchema.parse(next));
  }, [recordsKey, directory.data, selectedTemplate]);
  const setValue = (id: string, value: ProjectField["value"]) => {
    delete filled.current[id];
    setEditedFields(current => projectFieldsSchema.parse((current ?? fields).map(field => field.id === id ? { ...field, value } : field)));
  };
  const changeTemplate = (id: string | null) => {
    const template = templates.find(item => item.id === id) ?? { id: "none", name: "", fields: [] };
    const next = applyProjectTemplate(fields, template);
    if (next.length > 50) { setTemplateError(t("projects.templates.too_many_fields")); return; }
    setTemplateId(id);
    if (editedFields !== null) setEditedFields(next);
  };
  useEffect(() => {
    if (props.open) {
      setName("");
      setEditedFields(null);
      setCustomizing(false);
      setCreatingRecord(null);
      setTemplateId(undefined);
      setInitializeFromFolders(false);
      setTemplateError(null);
      setChosen([]);
      setWithDefault(true);
      filled.current = {};
    }
  }, [props.open]);
  // Setting up from existing files needs a folder that has them.
  const existing = chosen.find((folder) => folder.input.kind !== "legal-storage-new");
  const setup = initializeFromFolders && Boolean(existing);
  const projectName = (name.trim() || (setup ? existing?.name : "") || "").slice(0, 120);
  const choose = (main: boolean) => { void picker.choose(main); };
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
          <DialogDescription>{t("project_folders.create_description")}</DialogDescription>
        </DialogHeader>
        <form
          className="min-w-0 space-y-5"
          onSubmit={(event) => {
            if (event.target !== event.currentTarget) return;
            event.preventDefault();
            if (!catalog.ready || props.submitting || creatingRecord || !projectName || !foldersValid) return;
            void props.onConfirm({
              name: projectName,
              ...(editedFields !== null ? { projectFields: editedFields } : { templateId }),
              templateLanguage: currentLocale(),
              initializeFromFolders: setup,
              ...(folders ? { folders } : { folderMode: "default" }),
            });
          }}
        >
          <InputGroup className="h-12 rounded-xl bg-background">
            <InputGroupAddon className="h-full border-r border-border px-4 text-foreground"><Briefcase className="size-5" /></InputGroupAddon>
            <InputGroupInput autoFocus required={!setup} maxLength={120} aria-label={t("projects.name")} aria-invalid={Boolean(name.trim()) && !foldersValid} aria-describedby={!foldersValid ? folderHint : undefined} placeholder={t("projects.name")} value={name} disabled={props.submitting} className="h-full px-4 text-base" onChange={(event) => setName(event.target.value)} />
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
          <fieldset disabled={props.submitting} className="min-w-0 space-y-2">
            <legend className="mb-2 text-sm font-medium">{t("project_folders.title")}</legend>
            <ul className="divide-y divide-border rounded-xl border border-border">
              {withDefault && <FolderRow kind={legalStorage ? "legal-storage" : "local"} main={chosen.length > 0}
                name={!legalStorage ? t("project_folders.default_computer") : defaultFolder ? t("project_folders.default_legal_storage", { name: defaultFolder }) : t("project_folders.default_legal_storage_unnamed")}
                onChange={picker.available ? () => choose(true) : undefined} onRemove={chosen.length ? () => remove(null) : undefined} />}
              {chosen.map((folder, index) => <FolderRow key={JSON.stringify(folder.input)} kind={folder.kind} main={!withDefault && index === 0 && chosen.length > 1} readOnly={folder.readOnly}
                name={folder.name} detail={folder.input.kind === "legal-storage-new" ? t("project_folders.new_folder_in", { place: folder.location }) : folder.location}
                onChange={!withDefault && index === 0 ? () => choose(true) : undefined} onRemove={withDefault || chosen.length > 1 ? () => remove(folder) : undefined} />)}
            </ul>
            <div className="flex min-w-0 items-center justify-between gap-3">
              <p id={folderHint} className={cn("min-w-0 text-xs", !foldersValid && name.trim() ? "text-destructive" : "text-muted-foreground")}>
                {name.trim() && !foldersValid ? t("storage.invalid_name") : folderCount > 1 ? t("project_folders.main_hint") : null}
              </p>
              {canAdd && <Button type="button" variant="ghost" size="sm" className="shrink-0 text-xs text-muted-foreground" onClick={() => choose(false)}><Plus className="size-3.5" />{t("project_folders.add_another")}</Button>}
            </div>
          </fieldset>
          <div className="flex items-start justify-between gap-5 border-t border-border/60 pt-5">
            <div className="space-y-1.5"><label htmlFor="project-folder-setup" className="cursor-pointer text-sm font-medium">{t("projects.setup.label")}</label><p id="project-folder-setup-hint" className="text-xs leading-relaxed text-muted-foreground">{t(existing ? "projects.setup.hint" : "projects.setup.choose_existing")}</p></div>
            <Switch id="project-folder-setup" className="mt-0.5" checked={setup} onCheckedChange={setInitializeFromFolders} disabled={!existing || props.submitting} aria-describedby="project-folder-setup-hint" />
          </div>
          {catalog.isError ? <p role="alert" className="text-sm text-destructive">{t("projects.templates.load_failed")} <Button type="button" variant="link" onClick={() => void catalog.refetch()}>{t("projects.templates.reload")}</Button></p> : null}
          {props.error || templateError ? (
            <p role="alert" className="text-sm text-destructive">
              {props.error || templateError}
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
              disabled={props.submitting || Boolean(creatingRecord) || !catalog.ready || !projectName || !foldersValid || !props.client}
            >
              {props.submitting ? t("projects.creating") : t(setup ? "projects.setup.create" : "projects.create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    {props.open && picker.dialog}
    {props.open && customizing && <Dialog open onOpenChange={setCustomizing}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>{t("projects.customize_connections")}</DialogTitle><DialogDescription>{t("projects.customize_connections_hint")}</DialogDescription></DialogHeader>
        <ProjectMetadata client={props.client} details={{ fields }} showTemplates={false} onCancel={() => setCustomizing(false)} onSave={async next => { setEditedFields(next); setCustomizing(false); }} />
      </DialogContent>
    </Dialog>}
    </>
  );
}

/** One of the new project's folders: what and where it is, Main on the first of several, Change… on the first. */
function FolderRow(props: { kind: PickedFolder["kind"]; name: string; detail?: string; main: boolean; readOnly?: boolean; onChange?: () => void; onRemove?: () => void }) {
  return <li className="flex min-h-14 min-w-0 items-center gap-3 py-2 pl-4 pr-2">
    <FolderKindIcon kind={props.kind} className="size-6" />
    <span className="min-w-0 flex-1">
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate text-sm" title={props.name}>{props.name}</span>
        {props.main && <Badge variant="secondary" className="h-5 shrink-0 rounded-md px-1.5 text-[11px] font-normal text-muted-foreground">{t("project_folders.main")}</Badge>}
        {props.readOnly && <Badge variant="secondary" className="h-5 shrink-0 gap-1 rounded-md px-1.5 text-[11px] font-normal text-muted-foreground"><Eye aria-hidden />{t("project_folders.read_only")}</Badge>}
      </span>
      {props.detail && <span className="block truncate text-xs text-muted-foreground" title={props.detail}>{props.detail}</span>}
    </span>
    {props.onChange && <Button type="button" variant="ghost" size="sm" className="shrink-0 text-xs" onClick={props.onChange}>{t("project_folders.change")}</Button>}
    {props.onRemove && <Button type="button" variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground" aria-label={t("project_folders.remove_named", { name: props.name })} onClick={props.onRemove}><X /></Button>}
  </li>;
}
