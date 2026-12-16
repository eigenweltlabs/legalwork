import { useEffect, useState } from "react";
import { Check, Plus, X } from "lucide-react";
import { matchesProjectReferenceFilters, type ProjectField, type ProjectRecordReference } from "@legalwork/types/workspace";
import type { BackOfficeRecord } from "@legalwork/types/back-office";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Command, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { t } from "@/i18n";
import { RecordCreateForm } from "../back-office/record-create-form";
import { creatableRecordObject } from "../back-office/record-creation-values";
import { displayBackOfficeObject } from "../back-office/labels";
import { BackOfficeTheme } from "../back-office/twenty-controls";
import { ObjectIcon } from "../back-office/object-icon";
import { ProjectRecordScope, projectReferenceObjects } from "./project-record-field";
import { pageRecords, useDebounced, useRecordsById, useSearchedRecords, type RecordSource } from "../back-office/record-pages";
import { projectQuickActionLabel, relatedRecords } from "./project-connections";
import { matterPickerOptions, recentMatterIds, rememberMatter } from "./matter-picker-options";

export function ProjectCreationRecordPicker({ client, source, field, disabled, suggestedName, onChange, onSelected, onCreatingChange }: {
  client: LegalworkServerClient | null;
  source?: RecordSource;
  field: Extract<ProjectField, { type: "backoffice" }>;
  disabled: boolean;
  /** The name a record created here starts with while nothing is searched for. */
  suggestedName?: string;
  onChange: (value: ProjectRecordReference | null) => void;
  /** The user picked, created or removed a record here: those now selected (by name, in order), the one just created marked. */
  onSelected?: (records: { id: string; name: string; created: boolean }[]) => void;
  onCreatingChange: (fieldId: string, creating: boolean) => void;
}) {
  const data = source?.directory;
  const [open, setOpen] = useState(false), [query, setQuery] = useState(""), [creating, setCreating] = useState(false);
  const [recent, setRecent] = useState<{ scope: string; ids: string[] }>({ scope: "", ids: [] });
  const scope = JSON.stringify([client?.baseUrl, data?.directoryId, data?.permissions.userId, data?.permissions.principalKey, data?.permissions.replicaId]);
  useEffect(() => {
    onCreatingChange(field.id, open && creating);
    return () => onCreatingChange(field.id, false);
  }, [field.id, open, creating, onCreatingChange]);
  const object = projectReferenceObjects(data).find(object => object.id === field.objectId);
  const creatable = creatableRecordObject(data, field.objectId);
  const selected = field.value?.recordIds ?? [];
  const currentDirectory = field.value === null || field.value.directoryId === data?.directoryId;
  const isMatter = field.objectId === "matters";
  // The first page of the type, searched as you type (and only what the field's rules allow); the chosen and recent ones by id.
  const searched = useDebounced(query.trim()), rules = field.filters?.conditions.length ? field.filters : null;
  const found = useSearchedRecords(open ? source : undefined, { objectId: field.objectId, query: searched, ...rules ? { filterCriteria: rules } : {} }, isMatter);
  const chosen = pageRecords(useRecordsById(currentDirectory ? source : undefined, field.objectId, selected).data);
  const recentPage = useRecordsById(open && isMatter && !searched ? source : undefined, "matters", recent.scope === scope ? recent.ids : []).data;
  const records = [...new Map([...searched ? [] : recentPage?.records ?? [], ...found.rows].map(record => [record.id, record])).values()];
  const label = object?.label ?? field.label;
  const searchLabel = isMatter ? t("projects.matters.search") : t("back_office.create.search", { name: object?.plural ?? field.label });
  const options = isMatter ? matterPickerOptions(records, searched, recent.scope === scope ? recent.ids : [], [...found.linked, ...pageRecords(recentPage)])
    : records.map(record => ({ record, clientNames: [], reference: "" }));
  const matches = object ? options.filter(({ record }) => matchesProjectReferenceFilters(record, object, field.filters)) : [];
  const setSelection = (ids: string[], created?: BackOfficeRecord) => {
    if (!data?.directoryId) return;
    onChange(ids.length ? { directoryId: data.directoryId, recordIds: ids } : null);
    onSelected?.(ids.flatMap(id => {
      const name = [created, ...chosen, ...records].find(record => record?.id === id)?.values.name;
      return typeof name === "string" ? [{ id, name, created: id === created?.id }] : [];
    }));
  };
  return <ProjectRecordScope client={client} source={source}>
    <div className={selected.length ? "w-full space-y-2" : "space-y-2"}>
      <div className="flex flex-wrap items-center gap-1.5">
        {selected.map(id => {
          const record = currentDirectory ? [...chosen, ...records].find(record => record.id === id) : undefined;
          const name = record?.values.name;
          // A matter's clients, read-only: they belong to the matter.
          const clients = isMatter && record ? relatedRecords(record.values.clients, chosen, "clients").map(client => String(client.values.name)).join(", ") : "";
          return <span key={id} className="inline-flex max-w-full items-center gap-1 rounded-md border bg-muted/30 py-1 pl-2 text-xs">
            <ObjectIcon id={field.objectId} className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{String(name ?? t("projects.reference.unavailable"))}</span>
            {clients && <span className="flex min-w-0 items-center gap-1 text-muted-foreground"><ObjectIcon id="clients" className="size-3.5 shrink-0" /><span className="truncate">{clients}</span></span>}
            <Button type="button" variant="ghost" size="icon-sm" className="size-5 shrink-0" disabled={disabled}
              aria-label={`${t("common.remove")}: ${name ?? t("projects.reference.unavailable")}`}
              onClick={() => setSelection(selected.filter(item => item !== id))}><X className="size-3" /></Button>
          </span>;
        })}
        <Popover open={open && !disabled} onOpenChange={value => { setOpen(value); if (value) setRecent({ scope, ids: recentMatterIds(scope) }); else { setQuery(""); setCreating(false); } }}>
          <PopoverTrigger render={<Button type="button" size="sm" variant="outline" disabled={disabled || !object || !data?.directoryId || !currentDirectory} />}>
            <ObjectIcon id={field.objectId} className="size-3.5" />{field.id === "filingClient" ? t("filing.select_client") : projectQuickActionLabel(field)}
          </PopoverTrigger>
          <PopoverContent align="start" className="w-[min(400px,calc(100vw-32px))] max-h-[min(540px,70vh)] overflow-y-auto p-2" onKeyDown={event => event.stopPropagation()}>
            {creating && creatable ? <BackOfficeTheme>
              <RecordCreateForm object={displayBackOfficeObject(creatable)} name={query.trim() || (suggestedName ?? "")} filters={field.filters} persistenceNotice={t(isMatter ? "projects.matters.saved_separately" : "projects.connections.saved_separately")}
                onCancel={() => setCreating(false)} onCreated={async record => {
                  if (isMatter) rememberMatter(scope, record.id);
                  setSelection(field.multiple && currentDirectory ? [record.id, ...selected.filter(id => id !== record.id)] : [record.id], record);
                  setCreating(false); setOpen(false); setQuery("");
                }} />
            </BackOfficeTheme> : <Command filter={null} value={query} onValueChange={(value, details) => { if (details.reason !== "item-press") setQuery(value); }}>
              <CommandInput aria-label={searchLabel} placeholder={searchLabel} />
              <CommandList className="max-h-64 overflow-y-auto">
                {matches.map(({ record, clientNames, reference }) => <CommandItem key={record.id} value={record.id} onClick={() => {
                  const ids = currentDirectory ? selected : [];
                  if (!ids.includes(record.id) && isMatter) rememberMatter(scope, record.id);
                  setSelection(ids.includes(record.id) ? ids.filter(id => id !== record.id) : field.multiple ? [...ids, record.id] : [record.id]);
                  if (!field.multiple) setOpen(false);
                }} className="gap-2 rounded-md px-2">
                  <ObjectIcon id={field.objectId} className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{String(record.values.name)}</span>
                    {(clientNames.length > 0 || reference) && <span className="block truncate text-xs text-muted-foreground" title={[clientNames.join(", "), reference && t("projects.matters.reference", { reference })].filter(Boolean).join(" · ")}>
                      {[clientNames.join(", "), reference && t("projects.matters.reference", { reference })].filter(Boolean).join(" · ")}
                    </span>}
                  </span>
                  {currentDirectory && selected.includes(record.id) && <Check className="size-4 shrink-0" />}
                </CommandItem>)}
                {!matches.length && <p className="px-2 py-3 text-sm text-muted-foreground">{t("projects.matters.no_matches")}</p>}
                {creatable && <CommandItem value="create-project-record" onClick={() => setCreating(true)} className="gap-2 rounded-md border-t px-2">
                  <Plus className="size-4" />{t(isMatter ? "projects.matters.create" : "back_office.create.title", { name: label })}
                </CommandItem>}
              </CommandList>
            </Command>}
          </PopoverContent>
        </Popover>
      </div>
    </div>
  </ProjectRecordScope>;
}
