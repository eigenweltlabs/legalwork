import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { BackOfficeRecordSchema, type BackOfficeObject, type BackOfficeRecord, type BackOfficeValue } from "@legalwork/types/back-office";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { t } from "@/i18n";
import type { BackOfficeDirectory } from "../back-office/api";
import { CellEditor } from "../back-office/cell-editor";
import { displayBackOfficeObject } from "../back-office/labels";
import { recordCreationValues } from "../back-office/record-creation-values";
import { RecordSourceContext, type RecordSource } from "../back-office/record-pages";
import { BackOfficeTheme } from "../back-office/twenty-controls";

export type RecordChoice = { record: BackOfficeRecord; fresh: boolean };
export const recordName = (record: BackOfficeRecord) => String(record.values.name ?? "").trim();

export function draftRecord(state: BackOfficeDirectory, object: BackOfficeObject, name: string) {
  const now = new Date().toISOString();
  return BackOfficeRecordSchema.parse({
    id: crypto.randomUUID(), objectId: object.id, values: recordCreationValues(object, name),
    revision: 0, schemaRevision: state.model.revision, ownerId: state.permissions.userId,
    createdAt: now, updatedAt: now, archivedAt: null,
  });
}

/** Keep the short form short, including any extra fields the firm's model actually requires. */
export function RequiredFields({ record, source, object, showName, onChange }: {
  record: BackOfficeRecord; object: BackOfficeObject; source: RecordSource; showName?: boolean; onChange: (record: BackOfficeRecord) => void;
}) {
  const id = useId();
  const [editing, setEditing] = useState("");
  const displayed = displayBackOfficeObject(object);
  const fields = displayed.fields.filter(field => field.required && field.id !== "name" &&
    !(object.id === "matters" && field.id === "clients") && (source.directory.permissions.finance || field.visibility !== "finance"));
  const set = (id: string, value: BackOfficeValue) => onChange({ ...record, values: { ...record.values, [id]: value } });
  return <RecordSourceContext.Provider value={source}>
    {fields.map(field => {
      const value = record.values[field.id];
      const label = showName ? `${recordName(record)} · ${field.label}` : field.label;
      return <div key={field.id} className="space-y-2">
        <label className="block text-sm font-medium" htmlFor={`${id}-${field.id}`}>{label}</label>
        {field.type === "text" || field.type === "email" ? <Input id={`${id}-${field.id}`} aria-label={label}
          value={String(value ?? "")} onChange={event => set(field.id, event.target.value)} />
          : <Popover open={editing === field.id} onOpenChange={open => setEditing(open ? field.id : "")}>
            <PopoverTrigger render={<Button type="button" variant="outline" id={`${id}-${field.id}`} aria-label={label} />}>
              {value == null ? field.label : String(value)}<ChevronDown />
            </PopoverTrigger>
            <PopoverContent align="start" onKeyDown={event => event.stopPropagation()}>
              <BackOfficeTheme><CellEditor field={field} record={record} value={value} records={[]}
                onCancel={() => setEditing("")} onSave={async next => { set(field.id, next); setEditing(""); }} /></BackOfficeTheme>
            </PopoverContent>
          </Popover>}
      </div>;
    })}
  </RecordSourceContext.Provider>;
}
