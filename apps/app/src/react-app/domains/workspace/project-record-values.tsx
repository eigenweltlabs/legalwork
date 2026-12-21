import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "twenty-ui/primitives/input";
import { Popover } from "twenty-ui/primitives/surfaces";
import { BackOfficeRecordSchema, builtInBackOfficeObject, z, type BackOfficeRecord, type BackOfficeValue } from "@legalwork/types/back-office";
import type { ProjectField } from "@legalwork/types/workspace";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { applySavedRecord, writeBackOfficeRecord } from "../back-office/api";
import { CellEditor } from "../back-office/cell-editor";
import { displayBackOfficeObject } from "../back-office/labels";
import { pageRecords, useRecord } from "../back-office/record-pages";
import { FieldIcon, ValueDisplay } from "../back-office/record-values";
import { BackOfficeTheme, DirectoryEditorPopup } from "../back-office/twenty-controls";
import { projectRecordFields } from "./project-connections";
import { ProjectRecordScope, useProjectBackOffice } from "./project-record-field";

/**
 * Fields of the project's Back Office record that its details do not hold: those
 * the firm added to the projects type (Back Office > Data model), and Matters or
 * Clients linked there. Edited in the record, as in Back Office.
 */
export function ProjectRecordValues({ client, projectId, fields, className }: {
  client: LegalworkServerClient; projectId?: string; fields: ProjectField[]; className?: string;
}) {
  const directory = useProjectBackOffice(client), state = directory.data, cache = useQueryClient(), navigate = useNavigate();
  const page = useRecord(directory.source, projectId ?? null, "projects").data;
  const [edit, setEdit] = useState<string | null>(null);
  const [error, setError] = useState<{ field: string; message: string } | null>(null);
  const object = state && builtInBackOfficeObject(state.model, "projects");
  const record = page?.records.find(record => record.id === projectId && record.objectId === "projects"), records = pageRecords(page);
  const shown = projectRecordFields(object, record, fields, state?.permissions.finance ?? false);
  if (!state || !object || !record || !shown.length) return null;
  const save = async (base: BackOfficeRecord, values: Record<string, BackOfficeValue>) => {
    const field = Object.keys(values)[0] ?? "";
    setError(null);
    try {
      const saved = z.object({ record: BackOfficeRecordSchema }).parse(await writeBackOfficeRecord(client, state, {
        id: base.id, objectId: base.objectId, revision: base.revision, values,
        expectedValues: Object.fromEntries(Object.keys(values).map(id => [id, base.values[id] ?? null])),
      })).record;
      await applySavedRecord(cache, client.baseUrl, state, saved);
    } catch (reason) {
      setError({ field, message: reason instanceof Error ? reason.message : t("back_office.value_failed") });
      throw reason;
    }
  };
  const open = (target: BackOfficeRecord) => navigate(`/back-office/${encodeURIComponent(target.objectId)}?record=${target.id}`);
  const ids = new Set(shown.map(field => field.id));
  return <BackOfficeTheme><ProjectRecordScope client={client} source={directory.source}><dl className={cn("space-y-1", className)}>
    {displayBackOfficeObject(object).fields.filter(field => ids.has(field.id)).map(field => {
      const value = record.values[field.id];
      const empty = value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length);
      const canEdit = field.visibility !== "private" || record.ownerId === state.permissions.userId;
      return <div key={field.id} className="grid min-h-9 grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] items-start gap-2 text-xs">
        <dt className="flex min-w-0 items-center gap-2 py-2 text-muted-foreground" title={field.label}><FieldIcon field={field} /><span className="break-words leading-4">{field.label}</span></dt>
        <dd className="min-w-0">
          <Popover.Root open={canEdit && edit === field.id} onOpenChange={next => setEdit(next ? field.id : null)}>
            <Popover.Trigger render={<Button type="button" size="sm" variant="ghost" fullWidth disabled={!canEdit} aria-label={t("projects.edit_value", { name: field.label })} />}>
              {empty ? <span className="bo-muted">{t("projects.enter_content")}</span>
                : <ValueDisplay objectId={record.objectId} field={field} value={value} records={records} onOpen={open} />}
            </Popover.Trigger>
            <Popover.Portal><Popover.Positioner align="start" sideOffset={4}><DirectoryEditorPopup className="bo-editor-popup" style={{ width: field.type === "date" ? "max-content" : 260 }}>
              {edit === field.id && <CellEditor multiline record={record} field={field} value={value} records={records} onCancel={() => setEdit(null)}
                onSave={(next, previous) => save(previous ? { ...record, values: { ...record.values, [field.id]: previous } } : record, { [field.id]: next })} />}
            </DirectoryEditorPopup></Popover.Positioner></Popover.Portal>
          </Popover.Root>
          {edit !== field.id && error?.field === field.id && <p role="alert" className="px-2 text-xs text-destructive">{error.message}</p>}
        </dd>
      </div>;
    })}
  </dl></ProjectRecordScope></BackOfficeTheme>;
}
