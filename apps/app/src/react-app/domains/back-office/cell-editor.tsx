import { OrderedListEditor } from "./ordered-list-editor";
import { isInternalBackOfficeObject, isOrderedListField } from "@legalwork/types/back-office";
import { allRecordsTarget, linkTargetAllowed } from "./native-model";
import { NativeDateEditor } from "./native-date-editor";
import { useTimeDurationFormat } from "./time-duration-controls";
import { formatTimeDuration, parseTimeDuration, isTimeDurationField } from "./time-duration";
import { cellInputText, parseCellInput } from "./cell-input";
import { FileCellEditor } from "./record-files";
import { useContext, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { keepPreviousData, useQueries } from "@tanstack/react-query";
import { linkRecord, queryAllWords, queryRecords, recordsPrefix, useDebounced, useRecordSource, useRecordsById, type RecordSource } from "./record-pages";
import { toast } from "@/components/ui/sonner";
import { Plus, X } from "lucide-react";
import { DatePicker } from "twenty-ui/components/input";
import { Button, Input, Textarea } from "twenty-ui/primitives/input";
import { ListItem } from "twenty-ui/primitives/navigation";
import { RecordAvatar as Avatar } from "./record-colors";
import type {
  BackOfficeField,
  BackOfficeRecord,
  BackOfficeValue,
} from "@legalwork/types/back-office";
import { DirectorySelect } from "./twenty-controls";
import { LocalCreationScope, useRecordCreation } from "./record-creation-context";
import { creatableRecordObject, relationPickerOptions } from "./record-creation-values";
import { useRestrictedLinks, useUnavailableLinks } from "./record-values";
import { RecordCreateForm } from "./record-create-form";
import { displayBackOfficeObject, backOfficeOptionLabel } from "./labels";
import { matchesProjectReferenceFilters, type ProjectReferenceFilters } from "@legalwork/types/workspace";
import { t } from "@/i18n";
import { useLocale } from "@/i18n/use-locale";

function focusEditorInput(input: HTMLInputElement | HTMLTextAreaElement | null) {
  input?.focus({ preventScroll: true });
}

type CellEditorProps = {
  field: BackOfficeField;
  record?: BackOfficeRecord;
  value: BackOfficeValue | undefined;
  records: BackOfficeRecord[];
  onSave: (value: BackOfficeValue, previousSelection?: string[]) => Promise<void>;
  onCancel: () => void;
  creationFilters?: ProjectReferenceFilters | null;
  /** The name a record created here starts with while nothing is searched for (a project's name, for its new matter). */
  creationName?: string;
  /** The enclosing flow will handle folder creation after the user confirms the location. */
  creationNotice?: string;
  projectScope?: string;
  canTab?: (backward: boolean) => boolean;
  allowedRelationIds?: readonly string[];
  /** A pending matter can also choose a firm project. Only that picker can hold a link until approval. */
  localProjectChoices?: BackOfficeRecord[];
  onTab?: (event: KeyboardEvent<HTMLElement>) => void;
  multiline?: boolean;
};

/** Where records are read by query, a relation's choices are: the first page of its type, searched as you type, and the chosen ones by id. */
export function CellEditor(props: CellEditorProps) {
  const source = useRecordSource(), creation = useRecordCreation();
  // Pending records normally have only this computer's choices. Project links have their own first-sync handling.
  const local = useContext(LocalCreationScope) || props.record && creation?.state.localRows?.some(row => row.id === props.record?.id);
  // Choices of a screen's own (time sheet members, activities) are not records to query.
  const queried = props.field.target === allRecordsTarget || source?.directory.model.objects.some(object => object.id === props.field.target);
  return source && (!local || props.localProjectChoices) && queried && props.field.type === "relation" && !props.allowedRelationIds ? <QueriedChoices {...props} source={source} /> : <EditorBody {...props} />;
}
const BILLING_OBJECTS = ["feeAgreements", "billingItems", "invoices"];
function QueriedChoices({ source, ...props }: CellEditorProps & { source: RecordSource }) {
  const [search, setSearch] = useState(""), [type, setType] = useState("");
  const searched = useDebounced(search.trim());
  const { model, permissions } = source.directory;
  const types = props.field.target === allRecordsTarget
    ? model.objects.filter(object => !object.archived && !isInternalBackOfficeObject(object.id, model) && linkTargetAllowed(props.field, object.id) && (permissions.finance || !BILLING_OBJECTS.includes(object.id)) && (!type || object.id === type)).map(object => object.id)
    : [props.field.target ?? ""];
  // A project's selectable records: only those its field's rules allow (checked here again, as the project does).
  const rules = props.creationFilters?.conditions.length ? props.creationFilters : null;
  // A project's matter picker matches each word across name, clients and reference (matterPickerOptions).
  const matterSearch = props.field.target === "matters" && Boolean(props.projectScope);
  const choices = useQueries({ queries: types.map(objectId => {
    const input = { objectId, query: searched, limit: types.length > 1 ? 10 : 50, ...rules ? { filterCriteria: rules } : {} };
    return { queryKey: [...recordsPrefix(source), "choices", input, matterSearch],
      queryFn: ({ signal }: { signal: AbortSignal }) => matterSearch ? queryAllWords(source, input, signal) : queryRecords(source, input, signal), placeholderData: keepPreviousData };
  }) });
  const selected = Array.isArray(props.value) ? props.value.filter(item => typeof item === "string") : typeof props.value === "string" ? [props.value] : [];
  const localProjects = props.localProjectChoices ?? [];
  const chosen = useRecordsById(source, types.length === 1 ? types[0] : undefined, selected.filter(id => !localProjects.some(item => item.id === id)));
  const object = rules ? model.objects.find(item => item.id === types[0]) : undefined;
  const found = choices.flatMap(choice => choice.data?.records ?? []).filter(record => !object || matchesProjectReferenceFilters(record, object, rules));
  // Searching shows what the search found; otherwise the chosen ones come first (known by id, also beyond the first page).
  const local = localProjects.filter(item => !searched || String(item.values.name).toLocaleLowerCase().includes(searched.toLocaleLowerCase()));
  const records = searched ? [...local, ...found] : [...new Map([...chosen.data?.records ?? props.records.filter(record => selected.includes(record.id)), ...local, ...found].map(record => [record.id, record])).values()];
  return <EditorBody {...props} records={records} matchWords={matterSearch} linked={choices.flatMap(choice => choice.data?.links.map(linkRecord) ?? [])} onQuery={setSearch} onTargetType={setType} searching={choices.some(choice => choice.isFetching)} />;
}

function EditorBody({
  field,
  record,
  value,
  records,
  onSave,
  onCancel,
  creationFilters,
  creationName,
  creationNotice,
  projectScope,
  canTab,
  allowedRelationIds,
  localProjectChoices,
  onTab,
  multiline,
  onQuery,
  onTargetType,
  searching,
  linked,
  matchWords,
}: CellEditorProps & {
  /** By query: the search text and type go to the query, and `records` are already what it found. */
  onQuery?: (query: string) => void;
  onTargetType?: (type: string) => void;
  searching?: boolean;
  /** By query: the records the choices link to (a matter's clients), by title. */
  linked?: BackOfficeRecord[];
  /** By query too: the found records are still matched word by word. */
  matchWords?: boolean;
}) {
  const locale = useLocale();
  const duration = isTimeDurationField(record?.objectId, field.id);
  const selectedFormat = useTimeDurationFormat();
  const [format] = useState(selectedFormat);
  const creation = useRecordCreation();
  const restrictedLinks = useRestrictedLinks(), unavailableLinks = useUnavailableLinks();
  const [targetType,setTargetType] = useState("");
  const polymorphic = field.target === allRecordsTarget;
  const targetId = polymorphic ? targetType : field.target;
  const target = field.type === "relation" && !allowedRelationIds ? creatableRecordObject(creation?.state, targetId) : undefined;
  const [creating, setCreating] = useState(false), [created, setCreated] = useState<{ record: BackOfficeRecord; replica?: string }[]>([]);
  const [text, setText] = useState(() => {
    if (isOrderedListField(field.type)) return "";
    if (field.type === "datetime" && typeof value === "string" && Number.isFinite(Date.parse(value))) {
      const date = new Date(value);
      return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    }
    return duration && typeof value === "number" ? formatTimeDuration(value, format) : cellInputText(value);
  });
  const [month, setMonth] = useState(
    (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? value
      : new Date().toISOString().slice(0, 10)
    ).slice(0, 7),
  );
  const [query, setQuery] = useState("");
  useEffect(() => { onQuery?.(query); }, [query]);
  useEffect(() => { onTargetType?.(targetType); }, [targetType]);
  const selectedValues = Array.isArray(value) ? value.filter(item => typeof item === "string") : typeof value === "string" && value ? [value] : [];
  const [pending, setPending] = useState<{ id: string; add: boolean }[]>([]);
  const queue = useRef(Promise.resolve());
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const selected = pending.reduce((ids, edit) => edit.add ? [...new Set([...ids, edit.id])] : ids.filter(id => id !== edit.id), selectedValues);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const save = async (next: BackOfficeValue, newlyCreated = false, previous?: string[]) => {
    setSaving(true);
    setError("");
    try {
      await onSave(next, previous);
      onCancel();
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : t("back_office.save_failed");
      setError(`${newlyCreated || created.length ? t("back_office.create.not_linked") + " " : ""}${message}`);
    } finally {
      setSaving(false);
    }
  };
  const search = query.trim().toLocaleLowerCase();
  const matchesName = (name: string) => name.toLocaleLowerCase().includes(search);
  let options: { id: string; label: string; subtitle?: string }[];
  if (field.type === "relation") {
    const available = [...new Map([...created.filter(item => item.replica === creation?.state.permissions.replicaId).map(item => item.record), ...records].map(item => [item.id, item])).values()]
      .filter(item => (polymorphic ? !item.objectId.startsWith("@") && !isInternalBackOfficeObject(item.objectId, creation?.state.model) && linkTargetAllowed(field, item.objectId) && (!targetType || item.objectId === targetType) : item.objectId === field.target) && !item.archivedAt && (!allowedRelationIds || allowedRelationIds.includes(item.id)));
    options = relationPickerOptions(available, onQuery && !matchWords ? "" : query, field.target === "matters" ? projectScope : undefined, linked ?? creation?.state.records)
      .map(({ record, subtitle }) => ({
        id: record.id, label: String(record.values.name ?? ""),
        subtitle: localProjectChoices?.some(item => item.id === record.id) ? t("back_office.local_copy")
          : polymorphic ? creation?.state.model.objects.find(o => o.id === record.objectId)?.label : subtitle,
      }))
      .sort((a, b) => {
        const left = selected.indexOf(a.id), right = selected.indexOf(b.id);
        return (left < 0 ? selected.length : left) - (right < 0 ? selected.length : right);
      });
    // Links to records this user cannot read, or billing records not available offline, stay chosen and can be removed,
    // never offered otherwise.
    options = [...selected.filter(id => unavailableLinks(id) && !options.some(option => option.id === id)).map(id => ({ id, label: t("back_office.unavailable_offline") })),
      ...restrictedLinks(selected).filter(id => !unavailableLinks(id) && !options.some(option => option.id === id)).map(id => ({ id, label: t("back_office.restricted") })), ...options];
  } else {
    options = field.options.map(option => ({ id: option, label: backOfficeOptionLabel(field, option) })).filter(option => matchesName(option.label));
  }
  const multiple = field.multiple || field.type === "multiselect";
  const isChoices =
    field.type === "relation" ||
    field.type === "select" ||
    (field.type === "multiselect" && field.options.length > 0);
  const choose = (id: string) => {
    if (!multiple) { void save(id); return; }
    const edit = { id, add: !selected.includes(id) };
    const next = edit.add ? [...selected, id] : selected.filter(item => item !== id);
    setPending(items => [...items, edit]);
    setError("");
    queue.current = queue.current.then(async () => {
      try { await onSave(next, selected); }
      catch (reason) {
        const message = reason instanceof Error ? reason.message : t("back_office.create.failed");
        if (mounted.current) setError(message);
        else toast.error(message);
      }
      finally { setPending(items => items.filter(item => item !== edit)); }
    });

  };
  const localSource = record && creation?.state.localRows?.some(row => row.id === record.id) ? { id: record.id, objectId: record.objectId, fields: [field.id] } : undefined;
  if (creating && target) return <LocalCreationScope.Provider value={localSource}><RecordCreateForm object={displayBackOfficeObject(target)} name={query.trim() || (creationName ?? "")} filters={creationFilters} persistenceNotice={creationNotice ?? (projectScope ? t("back_office.create.persistence_notice") : undefined)} onCancel={() => setCreating(false)} onCreated={async record => {
    setCreated(current => [{ record, replica: creation?.state.permissions.replicaId }, ...current]);
    setQuery(""); setCreating(false);
    const next = multiple ? [record.id, ...selected.filter(id => id !== record.id)] : [record.id];
    await queue.current;
    await save(multiple ? next : record.id, true, multiple ? selected : undefined);
  }} /></LocalCreationScope.Provider>;
  // A calendar entry's start and end: a day, or a time (floating, or with its offset).
  if (record?.objectId === "calendarEntries" && (field.id === "start" || field.id === "end")) return <NativeDateEditor value={typeof value === "string"?value:""} required={field.id === "start"} onSave={onSave} onCancel={onCancel}/>;
  if (isOrderedListField(field.type)) return <OrderedListEditor field={field} value={value} onSave={onSave} onCancel={onCancel} />;
  if (field.type === "file")
    return (
      <FileCellEditor
        record={record}
        field={field}
        value={value}
        onSave={onSave}
        onCancel={onCancel}
      />
    );
  return (
    <div
      className="bo-cell-form"
      aria-label={t("projects.edit_value", { name: field.label })}
      onKeyDown={(event) => {
        if (event.key === "Tab" && onTab && canTab?.(event.shiftKey) !== false) {
          event.preventDefault(); event.stopPropagation();
          try {
            const next = isChoices ? (multiple ? selected : query ? options[0]?.id : selected[0]) : (duration ? parseTimeDuration(text, format) : parseCellInput(field.type, text, value));
            if (isChoices && query && !options.length) { setError(t("back_office.invalid_value")); return; }
            void queue.current.then(() => save(next ?? null)).then(saved => { if (saved) onTab(event); });
          } catch (error) { setError(error instanceof Error ? error.message : t("back_office.invalid_value")); }
          return;
        }
        if (event.key === "Escape") onCancel();
        if (projectScope && multiple && event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (!event.repeat) onCancel();
        }
        if (projectScope && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
          const choices = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"], .bo-create-option')];
          const index = choices.indexOf(event.target as HTMLButtonElement);
          if (choices.length) {
            event.preventDefault();
            const next = event.key === "ArrowDown" ? index + 1 : (index < 0 ? -1 : index - 1);
            choices.at(next % choices.length)?.focus();
          }
        }
        event.stopPropagation();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (isChoices) {
            if (!multiple) void save(selected[0] ?? null);
            return;
          }
          try {
            void save((duration ? parseTimeDuration(text, format) : parseCellInput(field.type, text, value)));
          } catch (error) {
            setError(error instanceof Error ? error.message : t("back_office.invalid_value"));
          }
        }}
      >
        {field.type === "date" ? (
          <DatePicker
            value={text || null}
            onValueChange={setText}
            onValueSelect={(date) => void save(date)}
            viewedMonth={month}
            onViewedMonthChange={setMonth}
            weekStart={1}
            locale={locale}
            previousMonthLabel={t("calendar.previous")}
            nextMonthLabel={t("calendar.next")}
            monthLabel={t("calendar.month")}
            yearLabel={t("back_office.year")}
          />
        ) : isChoices ? (
          <>
            {polymorphic && creation && <DirectorySelect label={t("native.all_models")} value={targetType} onChange={setTargetType} options={[{value:"",label:t("native.all_models")},...creation.state.model.objects.filter(o => creatableRecordObject(creation.state,o.id) && linkTargetAllowed(field, o.id)).map(o => ({value:o.id,label:displayBackOfficeObject(o).plural}))]}/>}
            <div className="bo-choice-search">
              <Input
                ref={focusEditorInput}
                size="sm"
                variant="plain"
                aria-label={projectScope ? t("back_office.create.search", { name: field.label }) : t("back_office.search_field_value", { name: field.label })}
                placeholder={t("back_office.search")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key !== "Enter" || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  if (event.repeat || saving) return;
                  if (options.length) choose(options[0].id);
                  else if (target) setCreating(true);
                }}
              />
            </div>
            {localProjectChoices && <p className="bo-muted px-2 py-1 text-xs">{t("back_office.record_projects.local_link_hint")}</p>}
            <div className="bo-choices">
              {!field.required && !query && (
                <ListItem
                  render={<button type="button" disabled={saving} />}
                  selected={!selected.length}
                  indicator="check"
                  onClick={async () => { await queue.current; await save(multiple ? [] : null, false, multiple ? selected : undefined); }}
                >
                  {t("back_office.no_field_value", { name: field.label })}
                </ListItem>
              )}

              {options.map((option) => (
                  <ListItem
                    key={option.id}
                    render={<button type="button" disabled={saving} />}
                    role="option"
                    selected={selected.includes(option.id)}
                    indicator="check"
                    aria-selected={selected.includes(option.id)}
                    startIcon={
                      field.type === "relation" ? (
                        <Avatar
                          size="xs"
                          name={option.label}
                          colorSeed={option.id}
                        />
                      ) : undefined
                    }
                    onClick={() => choose(option.id)}
                  >
                    {option.subtitle ? <span className="block min-w-0">
                      <span className="block truncate">{option.label}</span>
                      <small className="bo-muted block truncate" title={option.subtitle}>{option.subtitle}</small>
                    </span> : option.label}
                  </ListItem>
                ))}
              {!options.length && (
                <p className="bo-muted">
                  {searching ? t("back_office.loading_more") : t("back_office.create.empty")}
                </p>
              )}
            </div>
            {target && <ListItem className="bo-create-option" render={<button type="button" disabled={saving} />} startIcon={<Plus size={14} />} onClick={() => setCreating(true)}>{t("back_office.create.title", { name: displayBackOfficeObject(target).label })}</ListItem>}

          </>
        ) : (
          <>
            {field.type === "boolean" ? (
              <DirectorySelect
                label={field.label}
                value={text}
                onChange={setText}
                options={[
                  { value: "", label: t("back_office.history.empty_value") },
                  { value: "true", label: t("projects.reference.filter_true") },
                  { value: "false", label: t("projects.reference.filter_false") },
                ]}
              />
            ) : (
              multiline && field.type === "text"
                ? <Textarea ref={focusEditorInput} size="sm" rows={4} aria-label={field.label} value={text}
                    onValueChange={setText} />
                : <Input
                    ref={focusEditorInput}
                    size="sm"
                    aria-label={field.label}
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    type={
                      duration ? "text" : field.type === "datetime"
                        ? "datetime-local"
                        : field.type === "number" || field.type === "currency"
                          ? "number"
                          : "text"
                    }
                    step="any"
                  />
            )}
            {!onTab && <Button
              type="submit"
              size="sm"
              variant="solid"
              color="neutral"
              disabled={saving}
              fullWidth
            >
              {t("scheduled.save")}
            </Button>}
          </>
        )}
        {error && (
          <p className="bo-error" role="alert">
            {error}
          </p>
        )}
        {!isChoices && !onTab && (
          <div className="bo-editor-footer">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => void save(null)}
            >
              {t("back_office.clear_value")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t("settings.environment.close_editor")}
              onClick={onCancel}
              startIcon={<X size={14} />}
            />
          </div>
        )}
      </form>
    </div>
  );
}
