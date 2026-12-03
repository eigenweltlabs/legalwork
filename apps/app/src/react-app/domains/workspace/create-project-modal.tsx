import { applyProjectTemplate, localizedTemplateFields, useProjectDefaultsStore } from "./project-defaults-store";
import { useProjectTemplateCatalog } from "./project-template-catalog";
import { ProjectTemplateSelect } from "./project-template-select";
import { projectFieldsSchema, type ProjectField, type ProjectRecordReference } from "@legalwork/types/workspace";
import { ProjectCreationRecordPicker } from "./project-creation-record-picker";
import { legalworkStorageTop, projectFolderLabel, ProjectFolderBrowser, validFolderName, type FolderRecords, type ProjectFolderChoice, type ProjectFolderStart } from "./project-folder-browser";
import { useProjectBackOffice } from "./project-record-field";
import { ProjectProperties } from "./project-properties";
import { ProjectMetadata } from "./project-metadata";
import { isProjectQuickAction } from "./project-connections";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, FolderSearch, Settings2 } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { pickDirectory } from "@/app/lib/desktop";
import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { driveName } from "../files/drive-mark";
import { Button } from "@/components/ui/button";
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
  folderMode: "default" | "selected";
  folderPath?: string;
  /** `folderPath` is a folder on a drive that becomes the project as it is. */
  driveFolder?: boolean;
  /** A new folder, named as the project, in this folder on a drive (Legal storage, a network drive or a sync folder). */
  parentFolder?: string;
};

/**
 * Creates a project, which is a folder: one chosen on a drive, or a new one
 * named there. The folder's name is the project's name.
 */
export function CreateProjectModal(props: {
  open: boolean;
  client: LegalworkServerClient | null;
  /** A project of this server, to browse its drives. */
  workspaceId: string | null;
  /** Where choosing the folder starts, when the project is created from a folder on the Files page. */
  start?: ProjectFolderStart | null;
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
  // Choosing starts in Legal storage, unless the project is created from a folder on the Files page.
  const roots = useQuery({ queryKey: ["files-roots", props.client?.baseUrl, props.workspaceId], queryFn: () => props.client!.storageRoots(props.workspaceId!), enabled: Boolean(props.open && props.client && props.workspaceId) });
  const start: ProjectFolderStart | null = props.start ?? (roots.data ? { place: legalworkStorageTop(roots.data.roots) } : null);
  const [choice, setChoice] = useState<ProjectFolderChoice | null>(null);
  const name = choice?.name.trim() ?? "";
  const nameValid = choice?.kind !== "new" || validFolderName(choice.name);
  // The folder chosen brings its matter and client: filled in live where the user picked none, and replaced when another folder is chosen.
  const filled = useRef<Record<string, string[]>>({});
  const [folderRecords, setFolderRecords] = useState<FolderRecords>({});
  useEffect(() => {
    const records = folderRecords;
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
  }, [folderRecords, directory.data, selectedTemplate]);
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
      setEditedFields(null);
      setCustomizing(false);
      setCreatingRecord(null);
      setTemplateId(undefined);
      setInitializeFromFolders(false);
      setTemplateError(null);
      // The folder browser mounts with the dialog and reports its folder's matter and client itself.
      filled.current = {};
      setChoice(props.start?.choice ?? null);
    }
  }, [props.open, props.start]);
  // Any folder on this computer, chosen in its own window. One on a drive here is that drive's folder, as if chosen in it.
  const chooseOnComputer = async () => {
    const picked = await pickDirectory({ title: t("folders.choose_on_computer") });
    if (typeof picked !== "string" || !picked) return;
    const name = picked.split(/[\\/]/).filter(Boolean).at(-1) ?? picked;
    const drive = roots.data?.roots.find((root) => root.localPath && root.kind !== "projects" && (picked === root.localPath || picked.startsWith(`${root.localPath}/`) || picked.startsWith(`${root.localPath}\\`)));
    const path = drive?.localPath ? picked.slice(drive.localPath.length + 1).split(/[\\/]/).join("/") : "";
    setChoice(drive ? { kind: "existing", folder: { kind: "drive", rootId: drive.id, rootName: driveName(drive), path, localPath: picked }, name, records: {} } : { kind: "computer", localPath: picked, name, records: {} });
  };
  // Setting up from existing files needs a folder that has them.
  const existing = choice?.kind === "existing" || choice?.kind === "computer";
  const setup = initializeFromFolders && existing;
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
          <DialogDescription>{t("projects.folder_hint")}</DialogDescription>
        </DialogHeader>
        <form
          className="min-w-0 space-y-5"
          onSubmit={(event) => {
            if (event.target !== event.currentTarget) return;
            event.preventDefault();
            if (!catalog.ready || props.submitting || creatingRecord || !choice || !name || !nameValid) return;
            void props.onConfirm({
              name: name.slice(0, 120),
              ...(editedFields !== null ? { projectFields: editedFields } : { templateId }),
              templateLanguage: currentLocale(),
              initializeFromFolders: setup,
              ...(choice.kind === "existing" ? { folderMode: "selected", folderPath: choice.folder.localPath, driveFolder: true }
                : choice.kind === "computer" ? { folderMode: "selected", folderPath: choice.localPath }
                : choice.place.kind === "drive" ? { folderMode: "selected", parentFolder: choice.place.localPath } : { folderMode: "default" }),
            });
          }}
        >
          <fieldset disabled={props.submitting} className="min-w-0 space-y-2">
            <legend className="mb-2 text-sm font-medium">{t("projects.folder_title")}</legend>
            {props.open && props.client && props.workspaceId && start
              ? <ProjectFolderBrowser client={props.client} workspaceId={props.workspaceId} start={start} value={choice} disabled={props.submitting} onChange={setChoice} onRecords={setFolderRecords} />
              : <div className="h-72 rounded-xl border border-border" />}
            <div className="flex min-w-0 items-center gap-3">
              <p className="min-h-4 min-w-0 flex-1 truncate text-xs text-muted-foreground" title={choice ? projectFolderLabel(choice) : undefined}>
                {!choice ? t("folders.choose_project_folder") : !nameValid ? t("storage.invalid_name")
                  : t(choice.kind === "new" ? "folders.choice_new" : "folders.choice_existing", { place: projectFolderLabel(choice) })}
              </p>
              {isDesktopRuntime() && <Button type="button" variant="ghost" size="sm" className="shrink-0 text-xs text-muted-foreground" onClick={() => void chooseOnComputer()}>
                <FolderSearch className="size-3.5" />{t("folders.choose_on_computer")}
              </Button>}
            </div>
          </fieldset>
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
              disabled={props.submitting || Boolean(creatingRecord) || !catalog.ready || !choice || !name || !nameValid || !props.client}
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
    </>
  );
}
