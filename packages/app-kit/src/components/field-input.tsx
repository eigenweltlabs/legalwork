import { Paperclip, X } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import { AgentClaim, useAgentControl } from "../agent/registry";
import { asLinks, asTextList } from "../agent/values";
import { useStrings } from "../i18n";
import { appLocale, useAppContext } from "../sdk/context";
import { formatDateIn } from "../sdk/format";
import { formatMoneyIn, isMoney } from "../sdk/money";
import { isEmptyValue } from "../sdk/query";
import type { FieldDef, FileRef, Link, Value } from "../types";
import { Button, DateInput, DateTimeInput, Input, MoneyInput, NumberInput, Switch, Textarea } from "./controls";
import { Detached } from "./field";
import { Badge, Skeleton } from "./layout";
import { OptionMultiSelect, OptionSelect, RecordMultiSelect, RecordName, RecordSelect, useField } from "./record-pickers";
import { fieldActionClass } from "./styles";

/** The items of a list value that are of one kind; a value of another shape gives none. */
function collect<Item>(value: Value | undefined, pick: (item: string | Link | FileRef) => Item | null): Item[] {
  const items: Item[] = [];
  if (Array.isArray(value))
    for (const item of value) {
      const picked = pick(item);
      if (picked !== null) items.push(picked);
    }
  return items;
}
const strings = (value: Value | undefined) => collect(value, (item) => (typeof item === "string" ? item : null));
const links = (value: Value | undefined) => collect(value, (item) => (typeof item === "object" && "url" in item ? item : null));
const files = (value: Value | undefined) => collect(value, (item) => (typeof item === "object" && "name" in item ? item : null));
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/**
 * Rows the user edits freely; only the filled ones are the field's value. A
 * row may stand empty while it is being typed, which Back Office would refuse.
 */
function useRows<Row>(value: Row[], blank: Row, filled: (row: Row) => boolean, onChange: (rows: Row[] | null) => void) {
  const [rows, setRows] = useState(() => (value.length ? value : [blank]));
  // The value changed from outside (the record was reloaded): show that instead.
  const said = JSON.stringify(value);
  useEffect(() => {
    setRows((current) => (same(current.filter(filled), value) ? current : value.length ? value : [blank]));
    // `value` is parsed anew on every render; what it says is what counts.
  }, [said]);
  const change = (next: Row[]) => {
    setRows(next.length ? next : [blank]);
    const kept = next.filter(filled);
    onChange(kept.length ? kept : null);
  };
  return { rows, change };
}

function RowActions({ onRemove, label, disabled }: { onRemove: () => void; label: string; disabled?: boolean }) {
  return <button type="button" aria-label={label} disabled={disabled} onClick={onRemove} className={fieldActionClass}><X aria-hidden="true" /></button>;
}

function TextListEditor({ value, onChange, disabled }: { value: string[]; onChange: (value: Value) => void; disabled?: boolean }) {
  const t = useStrings();
  const { rows, change } = useRows<string>(value, "", (row) => Boolean(row.trim()), onChange);
  const agent = useAgentControl({ kind: "list", value, disabled, set: (next) => change(asTextList(next)) });
  return (
    <div {...agent} className="flex min-w-0 flex-col gap-2"><AgentClaim>
      {rows.map((row, index) => {
        const input = <Input value={row} onChange={(next) => change(rows.map((item, at) => (at === index ? next : item)))} placeholder={t.listItem} disabled={disabled} />;
        return (
          <div key={index} className="flex items-center gap-1.5">
            {index === 0 ? input : <Detached>{input}</Detached>}
            <RowActions label={t.remove(row || t.listItem)} disabled={disabled} onRemove={() => change(rows.filter((_, at) => at !== index))} />
          </div>
        );
      })}
      <Button variant="ghost" size="sm" icon="plus" disabled={disabled} onClick={() => change([...rows, ""])} className="self-start">{t.add}</Button>
    </AgentClaim></div>
  );
}

function LinkListEditor({ value, onChange, disabled }: { value: Link[]; onChange: (value: Value) => void; disabled?: boolean }) {
  const t = useStrings();
  const { rows, change } = useRows<Link>(value, { label: "", url: "" }, (row) => Boolean(row.label.trim() || row.url.trim()), onChange);
  const set = (index: number, patch: Partial<Link>) => change(rows.map((item, at) => (at === index ? { ...item, ...patch } : item)));
  const agent = useAgentControl({ kind: "links", value, disabled, set: (next) => change(asLinks(next)) });
  return (
    <div {...agent} className="flex min-w-0 flex-col gap-2"><AgentClaim>
      {rows.map((row, index) => {
        const label = <Input value={row.label} onChange={(next) => set(index, { label: next })} placeholder={t.linkLabel} disabled={disabled} />;
        return (
          <div key={index} className="flex items-center gap-1.5">
            <div className="grid min-w-0 flex-1 grid-cols-1 gap-1.5 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
              {index === 0 ? label : <Detached>{label}</Detached>}
              <Detached><Input type="url" value={row.url} onChange={(next) => set(index, { url: next })} placeholder={t.linkUrl} disabled={disabled} /></Detached>
            </div>
            <RowActions label={t.remove(row.label || t.linkLabel)} disabled={disabled} onRemove={() => change(rows.filter((_, at) => at !== index))} />
          </div>
        );
      })}
      <Button variant="ghost" size="sm" icon="plus" disabled={disabled} onClick={() => change([...rows, { label: "", url: "" }])} className="self-start">{t.addLink}</Button>
    </AgentClaim></div>
  );
}

/**
 * A single line, unless the text has line breaks, which an input would drop. Once a text area, it stays
 * one: swapping controls while the user types would take the focus away.
 */
function TextInput({ value, onChange, disabled, invalid }: { value: string; onChange: (value: Value) => void; disabled?: boolean; invalid?: boolean }) {
  const [multiline, setMultiline] = useState(false);
  if (!multiline && value.includes("\n")) setMultiline(true);
  const Control = multiline ? Textarea : Input;
  return <Control value={value} onChange={(next) => onChange(next || null)} disabled={disabled} invalid={invalid} />;
}

function FileNames({ value }: { value: FileRef[] }) {
  return value.length ? (
    <ul className="flex min-w-0 flex-col gap-1">
      {value.map((file) => (
        <li key={file.id} className="flex min-w-0 items-center gap-2 text-sm"><Paperclip aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" /><span className="truncate">{file.name}</span></li>
      ))}
    </ul>
  ) : null;
}

/** The right control for a field, chosen from its type in the model. */
export function FieldInput({ object, field, value, onChange, disabled, invalid }: {
  object: string; field: string; value: Value; onChange: (value: Value) => void; disabled?: boolean; invalid?: boolean;
}) {
  const t = useStrings();
  const { field: definition, loading } = useField(object, field, "FieldInput");
  if (!definition) return loading ? <Skeleton className="h-9 w-full" /> : <p className="text-sm text-muted-foreground">{t.unknownField(field)}</p>;
  const text = typeof value === "string" ? value : "";
  const common = { disabled, invalid };
  switch (definition.type) {
    case "text":
      return <TextInput {...common} value={text} onChange={onChange} />;
    case "email":
      return <Input {...common} type="email" value={text} onChange={(next) => onChange(next || null)} />;
    case "number":
      return <NumberInput {...common} value={typeof value === "number" ? value : null} onChange={onChange} />;
    case "currency":
      return <MoneyInput {...common} value={isMoney(value) ? value : null} onChange={onChange} />;
    case "date":
      return <DateInput {...common} value={text || null} onChange={onChange} />;
    case "datetime":
      return <DateTimeInput {...common} value={text || null} onChange={onChange} />;
    case "boolean":
      return <Switch disabled={disabled} checked={value === true} onChange={onChange} />;
    case "select":
      return <OptionSelect {...common} object={object} field={field} value={text || null} onChange={onChange} clearable={!definition.required} />;
    case "multiselect":
      return <OptionMultiSelect {...common} object={object} field={field} values={strings(value)} onChange={(next) => onChange(next.length ? next : null)} />;
    case "relation":
      if (!definition.target) return <p className="text-sm text-muted-foreground">{t.unknownField(field)}</p>;
      return definition.multiple
        ? <RecordMultiSelect {...common} object={definition.target} values={strings(value)} onChange={(next) => onChange(next.length ? next : null)} />
        : <RecordSelect {...common} object={definition.target} value={text || null} onChange={onChange} clearable={!definition.required} />;
    case "textList":
      return <TextListEditor value={strings(value)} onChange={onChange} disabled={disabled} />;
    case "linkList":
      return <LinkListEditor value={links(value)} onChange={onChange} disabled={disabled} />;
    case "file":
      return (
        <div className="flex min-w-0 flex-col gap-1.5">
          <FileNames value={files(value)} />
          <p className="text-sm text-muted-foreground">{t.filesNote}</p>
        </div>
      );
  }
  // A kind of field this version of the kit does not know yet is edited as text.
  return <Input {...common} value={text} onChange={(next) => onChange(next || null)} />;
}

const dash = <span className="text-muted-foreground">—</span>;

/**
 * A value as text and small parts, by the kind of its field. In a table
 * (`compact`) everything stays on one line.
 */
export function ValueView({ definition, value, compact }: { definition: FieldDef | undefined; value: Value | undefined; compact?: boolean }) {
  const t = useStrings();
  useAppContext();
  if (isEmptyValue(value)) return dash;
  const locale = appLocale();
  const type = definition?.type;
  if (type === "relation" && definition?.target) {
    const target = definition.target;
    const ids = typeof value === "string" ? [value] : strings(value);
    return <span>{ids.map((id, index) => <Fragment key={id}>{index > 0 && ", "}<RecordName object={target} id={id} /></Fragment>)}</span>;
  }
  if (typeof value === "boolean") return <span>{value ? t.yes : t.no}</span>;
  if (typeof value === "number") return <span className="tabular-nums">{new Intl.NumberFormat(locale).format(value)}</span>;
  if (isMoney(value)) return <span className="tabular-nums">{formatMoneyIn(locale, value)}</span>;
  if (typeof value === "string") {
    if (type === "date" || type === "datetime") return <span className="tabular-nums">{formatDateIn(locale, value, type)}</span>;
    if (type === "select") return <Badge>{value}</Badge>;
    return <span className={compact ? undefined : "whitespace-pre-wrap"}>{value}</span>;
  }
  if (!Array.isArray(value)) return dash;
  if (type === "file") return compact ? <span>{files(value).map((file) => file.name).join(", ")}</span> : <FileNames value={files(value)} />;
  if (type === "linkList") {
    // Shown, not linked: the app's frame may not open anything outside itself.
    if (compact) return <span>{links(value).map((link) => link.label).join(", ")}</span>;
    return (
      <span className="flex min-w-0 flex-col gap-0.5">
        {links(value).map((link, index) => <span key={index} className="min-w-0 truncate">{link.label} <span className="text-muted-foreground">{link.url}</span></span>)}
      </span>
    );
  }
  if (type === "multiselect") return <span className={compact ? "inline-flex gap-1" : "flex flex-wrap gap-1"}>{strings(value).map((item) => <Badge key={item}>{item}</Badge>)}</span>;
  return <span>{strings(value).join(", ")}</span>;
}

/** A field's value for reading. */
export function FieldValue({ object, field, value }: { object: string; field: string; value: Value }) {
  const { field: definition } = useField(object, field, "FieldValue");
  return <ValueView definition={definition} value={value} />;
}
