import { useState } from "react";
import { Check, ChevronDown, ChevronRight, Loader2, Plus, Search, X } from "lucide-react";
import { BackOfficeRecordSchema, type BackOfficeObject, type BackOfficeRecord, type BackOfficeValue } from "@legalwork/types/back-office";
import { Button } from "@/components/ui/button";
import { Command, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { t } from "@/i18n";
import type { BackOfficeDirectory } from "../back-office/api";
import { CellEditor } from "../back-office/cell-editor";
import { displayBackOfficeObject } from "../back-office/labels";
import { ObjectIcon } from "../back-office/object-icon";
import { recordCreationValues } from "../back-office/record-creation-values";
import {
  pageRecords, RecordSourceContext, useDebounced, useRecordPages, useRecordsById, useSearchedRecords, type RecordSource,
} from "../back-office/record-pages";
import { BackOfficeTheme } from "../back-office/twenty-controls";
import { matterPickerOptions, recentMatterIds } from "./matter-picker-options";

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
export function DraftFields({ record, source, object, onChange }: {
  record: BackOfficeRecord; object: BackOfficeObject; source: RecordSource; onChange: (record: BackOfficeRecord) => void;
}) {
  const [editing, setEditing] = useState("");
  const displayed = displayBackOfficeObject(object);
  const fields = displayed.fields.filter(field => field.required && field.id !== "name" &&
    !(object.id === "matters" && field.id === "clients") && (source.directory.permissions.finance || field.visibility !== "finance"));
  const set = (id: string, value: BackOfficeValue) => onChange({ ...record, values: { ...record.values, [id]: value } });
  const label = t(object.id === "matters" ? "projects.new.matter_name" : "projects.new.client_name");
  return <RecordSourceContext.Provider value={source}>
    <div className="space-y-2">
      <label className="text-sm font-medium" htmlFor="project-record-name">{label}</label>
      <Input id="project-record-name" autoFocus maxLength={120} aria-label={label} value={String(record.values.name ?? "")}
        onChange={event => set("name", event.target.value)} />
    </div>
    {fields.map(field => {
      const value = record.values[field.id];
      return <div key={field.id} className="space-y-2">
        <label className="block text-sm font-medium" htmlFor={`draft-${field.id}`}>{field.label}</label>
        {field.type === "text" || field.type === "email" ? <Input id={`draft-${field.id}`} aria-label={field.label}
          value={String(value ?? "")} onChange={event => set(field.id, event.target.value)} />
          : <Popover open={editing === field.id} onOpenChange={open => setEditing(open ? field.id : "")}>
            <PopoverTrigger render={<Button type="button" variant="outline" id={`draft-${field.id}`} aria-label={field.label} />}>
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

export function MatterSearch({ source, scope, query, onQuery, selected, draft, onSelect }: {
  source: RecordSource; scope: string; query: string; onQuery: (value: string) => void;
  selected?: BackOfficeRecord; draft?: BackOfficeRecord; onSelect: (record: BackOfficeRecord) => void;
}) {
  const term = useDebounced(query.trim(), 180);
  const [recent] = useState(() => recentMatterIds(scope));
  const recentPage = useRecordsById(source, "matters", term ? [] : recent);
  const found = useSearchedRecords(source, { objectId: "matters", query: term });
  const records = new Map([...term ? [] : recentPage.data?.records ?? [], ...found.rows].map(row => [row.id, row]));
  if (draft) records.set(draft.id, draft);
  const matches = matterPickerOptions([...records.values()], query, draft ? [draft.id, ...recent] : recent, [...found.linked, ...pageRecords(recentPage.data)]);
  const loading = found.pending || term !== query.trim();
  const search = t("projects.matters.search");
  return <div className="space-y-3">
    <InputGroup className="h-10 rounded-xl">
      <InputGroupAddon><Search /></InputGroupAddon>
      <InputGroupInput autoFocus aria-label={search} placeholder={search} value={query} onChange={event => onQuery(event.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || loading || !matches.length) return;
          if (event.key === "Enter" && !selected) { event.preventDefault(); onSelect(matches[0].record); }
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          const index = matches.findIndex(item => item.record.id === selected?.id);
          const delta = event.key === "ArrowDown" ? 1 : -1;
          const next = index < 0 ? (delta > 0 ? 0 : matches.length - 1) : (index + delta + matches.length) % matches.length;
          onSelect(matches[next].record);
          document.getElementById(`pick-${matches[next].record.id}`)?.scrollIntoView({ block: "nearest" });
        }} />
    </InputGroup>
    <div className="max-h-72 overflow-y-auto rounded-xl border border-border p-1.5" role="group" aria-label={t("back_office.matters.plural")}>
      {found.error ? <Button type="button" variant="ghost" onClick={() => void found.retry()}>{t("back_office.history.retry")}</Button>
        : loading ? <Loader2 className="mx-auto my-6 size-4 animate-spin text-muted-foreground" />
        : !matches.length ? <p className="p-3 text-sm text-muted-foreground">{t("projects.matters.no_matches")}</p>
        : matches.map(({ record, clientNames, reference }) => {
          const detail = [record.id === draft?.id && t("projects.new.matter"), clientNames.join(", "), reference && t("projects.matters.reference", { reference })].filter(Boolean).join(" · ");
          return <Button id={`pick-${record.id}`} type="button" key={record.id} variant="ghost" aria-pressed={record.id === selected?.id}
            className="h-auto min-h-12 w-full justify-start gap-3 rounded-lg px-3 py-2 text-left text-foreground aria-pressed:border-primary/35 aria-pressed:bg-primary/10" onClick={() => onSelect(record)}>
            <ObjectIcon id="matters" className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1"><span className="block truncate">{recordName(record)}</span>
              {detail && <span className="block truncate text-xs font-normal text-muted-foreground">{detail}</span>}</span>
            {record.id === selected?.id && <Check className="size-4" />}
          </Button>;
        })}
    </div>
  </div>;
}

export function ClientPicker({ source, value, allowed, onChange, onNew }: {
  source: RecordSource; value?: RecordChoice; allowed: string[];
  onChange: (choice?: RecordChoice) => void; onNew?: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const term = useDebounced(query.trim(), 180);
  const found = useRecordPages(source, { objectId: "clients", query: term, limit: 50 }, open && !allowed.length);
  const clients = useRecordsById(source, "clients", allowed);
  const options = allowed.length ? clients.data?.records ?? [] : found.rows;
  const label = t("back_office.create.search", { name: t("back_office.clients.plural") });
  const create = onNew && !allowed.length ? () => { setOpen(false); onNew(query.trim()); } : undefined;
  return <div className="space-y-2">
    <div className="flex items-center justify-between gap-2">
      <span className="text-sm font-medium">{t(allowed.length ? "filing.choose_client" : "back_office.clients.singular")}</span>
      {create && <Button variant="ghost" size="sm" type="button" onClick={create}><Plus />{t("projects.new.client")}</Button>}
    </div>
    <div className="flex items-center gap-1">
      <Dialog open={open} onOpenChange={next => { setOpen(next); if (!next) setQuery(""); }}>
        <DialogTrigger render={<Button type="button" variant="outline" className="min-w-0 flex-1 justify-start font-normal" aria-label={t("filing.select_client")} />}>
          <ObjectIcon id="clients" className="size-4 shrink-0 text-muted-foreground" />
          <span className="flex-1 truncate text-left">{value ? recordName(value.record) : t("filing.select_client")}</span><ChevronRight />
        </DialogTrigger>
        <DialogContent className="max-h-[calc(100dvh-3rem)] overflow-y-auto rounded-3xl p-7 sm:p-8">
          <DialogHeader><DialogTitle className="text-2xl font-semibold tracking-tight">{t("filing.select_client")}</DialogTitle></DialogHeader>
          <Command filter={null} value={query} onValueChange={(next, details) => { if (details.reason !== "item-press") setQuery(next); }}>
            <CommandInput autoFocus aria-label={label} placeholder={label} />
            <CommandList className="max-h-56 overflow-y-auto">
              {options.filter(record => recordName(record).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(record =>
                <CommandItem key={record.id} value={record.id} onClick={() => { onChange({ record, fresh: false }); setQuery(""); setOpen(false); }}>
                  <ObjectIcon id="clients" className="size-4" /><span className="flex-1 truncate">{recordName(record)}</span>
                  {record.id === value?.record.id && <Check />}
                </CommandItem>)}
              {!allowed.length && found.hasMore && <CommandItem value="more" onClick={() => void found.loadMore()}>{t("back_office.show_more")}</CommandItem>}
              {(found.error || clients.error) && <p role="alert" className="p-2 text-sm text-destructive">{t("projects.connections.unavailable")}</p>}
              {create && <CommandItem value="new" onClick={create}><Plus />{t("projects.new.client")}</CommandItem>}
            </CommandList>
          </Command>
        </DialogContent>
      </Dialog>
      {value && <Button variant="ghost" size="icon-sm" type="button" aria-label={t("common.remove")} onClick={() => onChange()}><X /></Button>}
    </div>
  </div>;
}
