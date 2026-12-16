import { useState } from "react";
import { LockKeyhole, Pencil } from "lucide-react";
import { Button } from "twenty-ui/primitives/input";
import { Popover } from "twenty-ui/primitives/surfaces";
import type { BackOfficeField, BackOfficeRecord, BackOfficeValue } from "@legalwork/types/back-office";
import { t } from "@/i18n";
import { CellEditor } from "./cell-editor";
import { FieldIcon, ValueDisplay } from "./record-values";
import { DirectoryEditorPopup } from "./twenty-controls";

/** The same record panel field for stored values and relations read from the other end. */
export function RecordProperty({ record, field, value, records, canEdit, onOpen, onSave, sourceSystem, localProjectChoices }: {
  record: BackOfficeRecord;
  field: BackOfficeField;
  value: BackOfficeValue | undefined;
  records: BackOfficeRecord[];
  canEdit: boolean;
  onOpen?: (record: BackOfficeRecord) => void;
  onSave: (base: BackOfficeRecord, next: BackOfficeValue, previous?: string[]) => Promise<void>;
  sourceSystem?: string;
  localProjectChoices?: BackOfficeRecord[];
}) {
  const [base, setBase] = useState<BackOfficeRecord | null>(null);
  const display = <ValueDisplay objectId={record.objectId} field={field} value={value} records={records} onOpen={onOpen} />;
  const empty = value == null || value === "" || (field.type === "relation" && Array.isArray(value) && !value.length);
  const list = field.type === "linkList";
  return (
    <div className="bo-property">
      <label>
        <FieldIcon field={field} />
        {field.label}{record.revision === 0 && field.required ? " *" : ""}
        {field.visibility === "private" && <LockKeyhole size={11} />}
      </label>
      <div className="bo-property-value">
        {list && display}
        {list && !canEdit ? null : field.type === "relation" && !canEdit ? display : (
          <Popover.Root open={canEdit && base !== null} onOpenChange={open => setBase(open ? record : null)}>
            <Popover.Trigger
              render={<Button size="sm" variant="ghost" fullWidth disabled={!canEdit}
                aria-label={t("projects.edit_value", { name: field.label })} />}
            >
              {list ? <Pencil size={13} /> : display}
              {!list && empty && <span className="bo-muted">{field.label}</span>}
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner align="start" sideOffset={-28}>
                <DirectoryEditorPopup className="bo-editor-popup"
                  style={{ width: field.type === "date" ? "max-content" : field.type === "select" ? 200 : 260 }}>
                  {base && <CellEditor
                    multiline
                    record={base}
                    field={field}
                    value={field.multiple || field.type === "multiselect" ? value : base.values[field.id]}
                    records={records}
                    localProjectChoices={localProjectChoices}
                    onCancel={() => setBase(null)}
                    onSave={(next, previous) => onSave(base, next, previous)}
                  />}
                </DirectoryEditorPopup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        )}
        {sourceSystem && <small className="bo-muted">{t("back_office.external.change_there", { system: sourceSystem })}</small>}
      </div>
    </div>
  );
}
