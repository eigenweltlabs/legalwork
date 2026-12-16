import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStrings } from "../i18n";
import { reportUsage } from "../issues";
import { useAppContext } from "../sdk/context";
import { db, knownLookup } from "../sdk/db";
import { toAppError } from "../sdk/errors";
import { recordName } from "../sdk/format";
import { useObject, useRecord, useRecords } from "../sdk/hooks";
import { foldText, searchMatcher } from "../sdk/query";
import { store } from "../sdk/store";
import { ui } from "../sdk/ui";
import type { AppRecord, FieldDef, Where } from "../types";
import type { Choice } from "./field";
import { MultiPicker, SinglePicker } from "./picker";
import { Select } from "./select";

const NO_OPTIONS: string[] = [];

/** The name of the record with this ID, for showing a relation. */
export function RecordName({ object, id }: { object: string; id: string | null | undefined }) {
  const t = useStrings();
  const { record, loading } = useRecord(object, id);
  if (!id) return null;
  if (record) return <>{recordName(record) || t.unavailable}</>;
  return <span className="text-muted-foreground">{loading ? "…" : t.unavailable}</span>;
}

/** A field of the object's model; tells whoever builds the app when it names one that does not exist. */
export function useField(objectId: string, fieldId: string, component: string): { field: FieldDef | undefined; loading: boolean } {
  const { object, loading } = useObject(objectId);
  const field = object?.fields.find((candidate) => candidate.id === fieldId);
  const missing = Boolean(object) && !field;
  useEffect(() => {
    if (missing) reportUsage("kit_field", `${component}: "${objectId}" has no field "${fieldId}".`, "Use a field ID of the object, as db.object() lists them.");
  }, [missing, component, objectId, fieldId]);
  return { field, loading };
}

/** An object's records as choices, found by their name and by what their other fields say. */
function useRecordChoices(object: string, where: Where | undefined) {
  const t = useStrings();
  const { records, loading } = useRecords(object, { where, sort: "name" });
  const definition = useObject(object).object;
  const { locale } = useAppContext();
  // A second line tells apart records of the same name: the object's first text field after the name.
  const detail = definition?.fields.find((field) => field.id !== "name" && (field.type === "text" || field.type === "email"))?.id;
  const choice = useCallback((record: AppRecord): Choice => {
    const second = detail ? record.values[detail] : null;
    return { value: record.id, label: recordName(record) || t.unavailable, ...(typeof second === "string" && second ? { description: second } : {}) };
  }, [detail, t]);
  const choices = useMemo(() => records.map(choice), [records, choice]);
  const search = useCallback((query: string) => {
    const start = foldText(query);
    const matches = records.filter(searchMatcher(query, { ...knownLookup(object), locale }));
    const named = new Set(matches.filter((record) => foldText(recordName(record)).startsWith(start)));
    return [...named, ...matches.filter((record) => !named.has(record))].map(choice);
  }, [records, object, locale, choice]);
  return { choices, search, loading };
}

/** Creates a record named like the typed text; a refusal is shown as a toast. */
function useCreate(object: string, created: (record: AppRecord) => void): { create: (name: string) => void; busy: boolean } {
  const [busy, setBusy] = useState(false);
  const create = (name: string) => {
    setBusy(true);
    db.table(object).create({ name }).then(created, (error: unknown) => ui.toast(toAppError(error).message, "danger")).finally(() => setBusy(false));
  };
  return { create, busy };
}

/** Picks one record of a Back Office object. The value is the record's ID. */
export function RecordSelect({ object, value, onChange, placeholder, where, allowCreate, clearable, disabled, invalid }: {
  object: string; value: string | null; onChange: (id: string | null) => void; placeholder?: string; where?: Where;
  allowCreate?: boolean; clearable?: boolean; disabled?: boolean; invalid?: boolean;
}) {
  const t = useStrings();
  const { choices, search, loading } = useRecordChoices(object, where);
  // The chosen record keeps its name even when `where` no longer lists it.
  const chosen = useRecord(object, value);
  const { create, busy } = useCreate(object, (record) => onChange(record.id));
  const selectedLabel = chosen.record ? recordName(chosen.record) : chosen.loading ? "…" : t.unavailable;
  return (
    <SinglePicker value={value ?? null} onChange={onChange} choices={choices} search={search} selectedLabel={selectedLabel} placeholder={placeholder}
      clearable={clearable} disabled={disabled || busy} invalid={invalid} loading={loading} busy={busy} onCreate={allowCreate ? create : undefined} recordsOf={object} />
  );
}

/** Picks several records of an object: the control for a multiple relation field. */
export function RecordMultiSelect({ object, values, onChange, placeholder, where, allowCreate, disabled, invalid }: {
  object: string; values: string[]; onChange: (ids: string[]) => void; placeholder?: string; where?: Where;
  allowCreate?: boolean; disabled?: boolean; invalid?: boolean;
}) {
  const t = useStrings();
  const { choices, search, loading } = useRecordChoices(object, where);
  const latest = useRef(values);
  latest.current = values;
  const { create, busy } = useCreate(object, (record) => onChange([...(Array.isArray(latest.current) ? latest.current : []), record.id]));
  const labelOf = useCallback((id: string) => {
    const name = store.known(id)?.values.name;
    return typeof name === "string" && name ? name : t.unavailable;
  }, [t]);
  const renderChip = useCallback((id: string) => <RecordName object={object} id={id} />, [object]);
  return (
    <MultiPicker values={values} onChange={onChange} choices={choices} search={search} labelOf={labelOf} renderChip={renderChip} placeholder={placeholder}
      disabled={disabled || busy} invalid={invalid} loading={loading} busy={busy} onCreate={allowCreate ? create : undefined} recordsOf={object} />
  );
}

/** A dropdown of a select field's options, as the firm maintains them in Back Office. */
export function OptionSelect({ object, field, value, onChange, placeholder, clearable, disabled, invalid }: {
  object: string; field: string; value: string | null; onChange: (value: string | null) => void; placeholder?: string;
  clearable?: boolean; disabled?: boolean; invalid?: boolean;
}) {
  const { field: definition, loading } = useField(object, field, "OptionSelect");
  return (
    <Select value={value ?? null} onChange={onChange} options={definition?.options ?? NO_OPTIONS} placeholder={placeholder} clearable={clearable}
      disabled={disabled || loading} invalid={invalid} />
  );
}

/** Several of a multiselect field's options. */
export function OptionMultiSelect({ object, field, values, onChange, placeholder, disabled, invalid }: {
  object: string; field: string; values: string[]; onChange: (values: string[]) => void; placeholder?: string; disabled?: boolean; invalid?: boolean;
}) {
  const { field: definition, loading } = useField(object, field, "OptionMultiSelect");
  const choices = useMemo(() => (definition?.options ?? NO_OPTIONS).map((option) => ({ value: option, label: option })), [definition]);
  return <MultiPicker values={values} onChange={onChange} choices={choices} placeholder={placeholder} disabled={disabled} invalid={invalid} loading={loading} />;
}
