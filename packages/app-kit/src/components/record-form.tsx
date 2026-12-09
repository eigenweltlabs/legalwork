import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { useStrings } from "../i18n";
import { reportUsage } from "../issues";
import { db, saveChanges } from "../sdk/db";
import { type AppError, ConflictError, toAppError } from "../sdk/errors";
import { useObject, useRecord } from "../sdk/hooks";
import { isEmptyValue } from "../sdk/query";
import { store } from "../sdk/store";
import type { WireRecord } from "../sdk/wire";
import type { AppRecord, FieldDef, ObjectDef, Value } from "../types";
import { Button } from "./controls";
import { Field } from "./field";
import { FieldInput } from "./field-input";
import { Alert, Skeleton } from "./layout";

type RecordFormProps = {
  object: string; recordId?: string; fields?: string[]; defaults?: Record<string, Value>; submitLabel?: string;
  onSaved?: (record: AppRecord) => void; onCancel?: () => void;
};

/** A complete create or edit form for a record. */
export function RecordForm(props: RecordFormProps) {
  const t = useStrings();
  const { object, loading, error } = useObject(props.object);
  if (!object) {
    return loading
      ? <div className="flex flex-col gap-4">{[0, 1, 2].map((row) => <div key={row} className="flex flex-col gap-1.5"><Skeleton className="h-4 w-24" /><Skeleton className="h-9 w-full" /></div>)}</div>
      : <Alert tone="danger" title={t.loadFailed}>{error?.message}</Alert>;
  }
  // Another record, another form: nothing typed for one carries over to the next.
  return <Form key={`${props.object}:${props.recordId ?? ""}`} {...props} definition={object} />;
}

function Form({ object, recordId, fields, defaults, submitLabel, onSaved, onCancel, definition }: RecordFormProps & { definition: ObjectDef }) {
  const t = useStrings();
  const { record, loading, error } = useRecord(object, recordId);
  // Only what the user changed. Everything else follows the record, also when it changes elsewhere meanwhile.
  const [draft, setDraft] = useState<Record<string, Value>>({});
  // The record as it was when the user began to edit: a save is a change of that, so an edit of the same
  // field made elsewhere since is a conflict, not something the save quietly overwrites.
  const base = useRef<WireRecord | undefined>(undefined);
  const [missing, setMissing] = useState<string[]>([]);
  const [failure, setFailure] = useState<AppError | null>(null);
  const [saving, setSaving] = useState(false);

  const listed = fields?.join("\n");
  const shown = useMemo((): FieldDef[] => {
    if (listed !== undefined) return listed.split("\n").flatMap((id) => definition.fields.find((field) => field.id === id) ?? []);
    const name = definition.fields.filter((field) => field.id === "name");
    return [...name, ...definition.fields.filter((field) => field.id !== "name" && field.type !== "file")];
  }, [definition, listed]);
  useEffect(() => {
    for (const id of listed?.split("\n") ?? [])
      if (id && !definition.fields.some((field) => field.id === id)) reportUsage("kit_field", `RecordForm: "${object}" has no field "${id}".`, "Use field IDs of the object, as db.object() lists them.");
  }, [definition, listed, object]);

  if (recordId && !record) {
    if (loading) return <div className="flex flex-col gap-4"><Skeleton className="h-9 w-full" /><Skeleton className="h-9 w-full" /></div>;
    return <Alert tone="danger" title={t.loadFailed}>{error?.message ?? t.notFound}</Alert>;
  }

  const valueOf = (id: string): Value => (Object.hasOwn(draft, id) ? draft[id] : recordId ? record?.values[id] : defaults?.[id]) ?? null;
  const label = (id: string) => definition.fields.find((field) => field.id === id)?.label ?? id;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const empty = shown.filter((field) => field.required && field.type !== "boolean" && field.type !== "file" && isEmptyValue(valueOf(field.id))).map((field) => field.id);
    setMissing(empty);
    if (empty.length) return;
    // A required switch nobody touched is off, not unanswered.
    const off = Object.fromEntries(shown.filter((field) => field.required && field.type === "boolean" && valueOf(field.id) === null).map((field) => [field.id, false]));
    setSaving(true);
    setFailure(null);
    const table = db.table(object);
    const changes = { ...off, ...draft };
    const saved = !recordId ? table.create({ ...defaults, ...changes }) : base.current ? saveChanges(base.current, changes) : table.update(recordId, changes);
    saved.then(
      (record) => {
        base.current = undefined;
        setDraft({});
        onSaved?.(record);
      },
      (reason: unknown) => {
        // Saving again after a conflict keeps the user's version: it is then a change of the record as it is now.
        if (reason instanceof ConflictError && recordId) base.current = store.known(recordId);
        setFailure(toAppError(reason));
      },
    ).finally(() => setSaving(false));
  };

  const conflict = failure instanceof ConflictError ? failure : null;
  return (
    <form onSubmit={submit} noValidate className="flex min-w-0 flex-col gap-4">
      {conflict ? (
        <Alert tone="warning" title={t.changedElsewhere}>
          <span>{t.changedElsewhereBody(conflict.fields.map(label).join(", "))}</span>
          <Button variant="outline" size="sm" icon="refresh-cw" onClick={() => {
            // Their version of the fields that collided; the user's other edits stay.
            setDraft((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !conflict.fields.includes(id))));
            setFailure(null);
          }}>{t.reload}</Button>
        </Alert>
      ) : failure ? <Alert tone="danger" title={t.saveFailed}>{failure.message}</Alert> : null}
      {shown.map((field) => (
        <Field key={field.id} label={field.label} required={field.required} error={missing.includes(field.id) ? t.required : undefined}>
          <FieldInput object={object} field={field.id} value={valueOf(field.id)} disabled={saving}
            onChange={(next) => {
              if (recordId) base.current ??= store.known(recordId);
              setDraft((current) => ({ ...current, [field.id]: next }));
              setMissing((current) => (current.includes(field.id) ? current.filter((id) => id !== field.id) : current));
            }} />
        </Field>
      ))}
      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {onCancel && <Button variant="outline" disabled={saving} onClick={onCancel}>{t.cancel}</Button>}
        <Button type="submit" loading={saving}>{submitLabel ?? (recordId ? t.save : t.createRecord)}</Button>
      </div>
    </form>
  );
}
