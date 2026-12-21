import { backOfficeRelationIds, type BackOfficeField, type BackOfficeObject, type BackOfficeRecord } from "@legalwork/types/back-office";
import { displayBackOfficeObject } from "./labels";
import { linkRecord } from "./record-pages";
import { RecordProperty } from "./record-property";

/** Editing a reverse relation changes only the selected source records. Never write a second list on this record. */
export function ReverseRelation({ record, source, links, onOpen, onChange, refresh, localProjectChoices }: {
  record: BackOfficeRecord;
  source: BackOfficeObject;
  links: { id: string; title: string }[];
  onOpen?: (record: BackOfficeRecord) => void;
  onChange?: (id: string, add: boolean) => Promise<void>;
  refresh: () => Promise<unknown>;
  localProjectChoices?: BackOfficeRecord[];
}) {
  const field: BackOfficeField = {
    id: source.id, type: "relation", target: source.id, label: displayBackOfficeObject(source).plural,
    multiple: true, required: false, visibility: "normal", protected: true, options: [],
  };
  const records = links.map(link => linkRecord({ ...link, objectId: source.id }));
  const ids = records.map(row => row.id);
  return <RecordProperty record={record} field={field} value={ids} records={records} canEdit={!!onChange} onOpen={onOpen}
    localProjectChoices={localProjectChoices}
    onSave={async (_, next, previous = ids) => {
      if (!onChange) return;
      const before = new Set(previous), after = new Set(backOfficeRelationIds(next));
      try {
        for (const id of before) if (!after.has(id)) await onChange(id, false);
        for (const id of after) if (!before.has(id)) await onChange(id, true);
      } finally {
        await refresh();
      }
    }} />;
}
