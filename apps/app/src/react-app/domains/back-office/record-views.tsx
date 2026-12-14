import { useRecordDrag } from "./use-record-drag";
import { memo, useEffect, useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { billingErrorText } from "./billing-errors";
import { recordsPrefix, useRecordPages, type RecordQueryInput, type RecordSource } from "./record-pages";
import {
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Plus,
} from "lucide-react";
import { Tag } from "twenty-ui/primitives/data-display";
import { RecordAvatar as Avatar } from "./record-colors";
import { Button } from "twenty-ui/primitives/input";
import { Card, Popover } from "twenty-ui/primitives/surfaces";
import { DatePicker } from "twenty-ui/components/input";
import { ListItem } from "twenty-ui/primitives/navigation";
import type {
  BackOfficeField,
  BackOfficeRecord,
  BackOfficeValue,
  BackOfficeView,
} from "@legalwork/types/back-office";
import { t } from "@/i18n";
import { useLocale } from "@/i18n/use-locale";
import { FieldIcon, useUnavailableLinks, ValueDisplay } from "./record-values";
import { CellEditor } from "./cell-editor";
import { DirectorySelect, DirectoryEditorPopup } from "./twenty-controls";
import { backOfficeOptionLabel } from "./labels";
import { selectColor } from "./select-colors";
import {
  calendarDays,
  dayKey,
  groupViewRecords,
  moveCalendarDate,
  recordDay,
  type BackOfficeFilterCondition,
} from "@legalwork/types/back-office";

type Props = {
  rows: BackOfficeRecord[];
  localIds?: ReadonlySet<string>;
  localChoices?: BackOfficeRecord[];
  records: BackOfficeRecord[];
  fields: BackOfficeField[];
  editable: boolean;
  canEditRecord?: (record: BackOfficeRecord) => boolean;
  readOnlyFields?: readonly string[];
  userId: string;
  onOpen: (record: BackOfficeRecord) => void;
  onSave: (
    record: BackOfficeRecord,
    values: Record<string, BackOfficeValue>,
  ) => Promise<void>;
  onCreate?: (values?: Record<string, BackOfficeValue>) => void;
  /** By query (the Back Office page): the board's columns and the calendar's range read their own pages. */
  source?: RecordSource;
  request?: RecordQueryInput;
  paged?: Paged;
};
type Paged = ReturnType<typeof useRecordPages>;
/** Why records did not load: billing read online without the firm, or that they could not. */
export const recordsFailed = (error: unknown) => billingErrorText(error) ?? t("back_office.load_failed");

/** The end of a paged list: loads the next page when it comes into view, shows that it loads, or why it did not. */
export function RecordPageEnd({ paged, manual = false }: { paged: Paged; manual?: boolean }) {
  const end = useRef<HTMLDivElement>(null);
  const load = useRef(paged.loadMore);
  load.current = paged.loadMore;
  const ready = !manual && paged.hasMore && !paged.error && !paged.fetchingMore;
  useEffect(() => {
    const element = end.current;
    if (!element || !ready || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) void load.current(); },
      { root: element.parentElement?.closest(".bo-grid-scroll, .bo-record-list, .bo-kanban, .bo-calendar-grid"), rootMargin: "0px 0px 600px 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ready, paged.rows.length]);
  if (paged.error) return <div className="bo-page-end" role="alert">
    <span>{recordsFailed(paged.error)}</span>
    <Button size="sm" variant="ghost" onClick={() => void paged.retry()}>{t("timesheets.retry")}</Button>
  </div>;
  if (paged.pending || paged.fetchingMore) return <div className="bo-page-end" role="status">{t("back_office.loading_more")}</div>;
  if (!paged.hasMore) return null;
  return <div className="bo-page-end" ref={end}>
    <Button size="sm" variant="ghost" onClick={() => void paged.loadMore()}>{t("back_office.show_more")}</Button>
  </div>;
}

function Property({
  record,
  field,
  props,
  placeholder = false,
}: {
  record: BackOfficeRecord;
  field: BackOfficeField;
  props: Props;
  placeholder?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const base = useRef(record);
  const popupId = useId();
  const value = record.values[field.id];
  const content =
    value === null || value === undefined || value === "" ? (
      placeholder ? (
        <span className="bo-muted">{field.label}</span>
      ) : null
    ) : (
      <ValueDisplay objectId={record.objectId}
        field={field}
        value={value}
        records={props.localIds?.has(record.id) ? props.localChoices ?? [] : props.records}
        onOpen={props.onOpen}
      />
    );
  if (
    !props.editable || props.canEditRecord?.(record) === false || props.readOnlyFields?.includes(field.id) || (field.type === "file" && props.localIds?.has(record.id)) ||
    (field.visibility === "private" && record.ownerId !== props.userId)
  )
    return <span className="bo-record-property">{content}</span>;
  return (
    <>
      {field.type === "linkList" && content}
      <button
        type="button"
        ref={anchor}
        className="bo-record-property"
        aria-label={field.type === "linkList" ? t("projects.edit_value", { name: field.label }) : `${field.label}: ${String(value ?? "")}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popupId : undefined}
        onMouseDown={(event) => { if (open) event.preventDefault(); }}
        onClick={(event) => { event.stopPropagation(); if (!open) base.current = record; setOpen(!open); }}
      >
        {field.type === "linkList" ? t("projects.edit_value", { name: field.label }) : content}
      </button>
      {open && (
        <Popover.Root open onOpenChange={(nextOpen, details) => {
          if (details.reason === "outside-press" && details.event.target instanceof Node && anchor.current?.contains(details.event.target)) {
            details.cancel();
            return;
          }
          setOpen(nextOpen);
        }}>
          <Popover.Portal>
            <Popover.Positioner anchor={anchor} align="start" sideOffset={4}>
              <DirectoryEditorPopup id={popupId} finalFocus={anchor}>
                <CellEditor
                  record={record}
                  field={field}
                  value={value}
                  records={props.localIds?.has(record.id) ? props.localChoices ?? [] : props.records}
                  onSave={(value, previous) => props.onSave(field.type === "linkList" || field.type === "textList" ? base.current : previous ? { ...record, values: { ...record.values, [field.id]: previous } } : record, { [field.id]: value })}
                  onCancel={() => setOpen(false)}
                />
              </DirectoryEditorPopup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      )}
    </>
  );
}

const Title = memo(function Title({
  record,
  onOpen, localOnly,
}: {
  record: BackOfficeRecord;
  localOnly?: boolean;
  onOpen: Props["onOpen"];
}) {
  const name = String(record.values.name ?? "");
  return (
    <button
      className="bo-record-title"
      onClick={(event) => {
        event.stopPropagation();
        onOpen(record);
      }}
    >
      <Avatar
        size="xs"
        name={name}
        colorSeed={record.id}
        shape={record.objectId === "people" ? "circle" : "square"}
      />
      <span>{name}</span>{localOnly && <small className="bo-local-label">{t("back_office.local_copy")}</small>}
    </button>
  );
});

// A pending drop changes the columns and drag affordances. The other cards keep their contents.
const CardContents = memo(function CardContents({ record, props }: { record: BackOfficeRecord; props: Props }) {
  return (
    <>
      <Title record={record} onOpen={props.onOpen} localOnly={props.localIds?.has(record.id)} />
      <div className="bo-record-card-properties">
        {props.fields
          .filter((field) => field.id !== "name")
          .map((field) => (
            <div key={field.id} className="bo-record-card-property">
              <FieldIcon field={field} />
              <Property
                record={record}
                field={field}
                props={props}
                placeholder
              />
            </div>
          ))}
      </div>
    </>
  );
});

function RecordCard({
  record,
  props,
  draggable,
  drag,
}: {
  record: BackOfficeRecord;
  props: Props;
  draggable: boolean;
  drag?: ReturnType<typeof useRecordDrag>;
}) {
  return (
    <Card.Root
      variant="compact"
      className="bo-record-card"
      draggable={false}
      data-draggable={draggable || undefined}
      onDragStart={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        if (draggable) drag?.start(record, event);
      }}
    >
      <CardContents record={record} props={props} />
    </Card.Root>
  );
}

export function RecordList(props: Props) {
  return (
    <div className="bo-record-list" role="list" aria-busy={props.paged?.pending || undefined}>
      {props.rows.map((record) => (
        <ListItem
          key={record.id}
          className="bo-record-list-row"
          render={<div role="listitem" />}
          actionsVisibility="always"
          actions={
            <div className="bo-record-list-properties">
              {props.fields
                .filter((field) => field.id !== "name")
                .map((field) => (
                  <Property
                    key={field.id}
                    record={record}
                    field={field}
                    props={props}
                  />
                ))}
            </div>
          }
        >
          <Title record={record} onOpen={props.onOpen} localOnly={props.localIds?.has(record.id)} />
        </ListItem>
      ))}
      {props.source && props.paged && <RecordPageEnd paged={props.paged} />}
      {props.editable && props.onCreate && (
        <button className="bo-add-row" onClick={() => props.onCreate?.()}>
          <Plus size={14} />
          {t("back_office.add_new")}
        </button>
      )}
    </div>
  );
}

const groupValue = (value: BackOfficeValue | undefined) => typeof value === "string" && value ? value : null;
const columnCondition = (fieldId: string, value: string | null): BackOfficeFilterCondition =>
  value === null ? { fieldId, operator: "empty", values: [] } : { fieldId, operator: "is", values: [value] };

/** A board by query: one count per column (`groupField`), and each column's cards a query of their own. */
function QueriedKanban(props: Props & { field: BackOfficeField; source: RecordSource; request: RecordQueryInput }) {
  const { field, source, request } = props;
  const cache = useQueryClient();
  const [error, setError] = useState("");
  const [move, setMove] = useState<{ record: BackOfficeRecord; value: string | null } | null>(null);
  const counts = useRecordPages(source, { ...request, groupField: field.id, limit: 1 });
  const groups = counts.groups ?? [];
  const values = [...new Set([...(field.type === "select" ? field.options : []), ...groups.flatMap(group => group.value === null ? [] : [group.value]), null])];
  const unavailable = useUnavailableLinks();
  // A column of a billing record the firm could not be asked for: not available offline.
  const label = (value: string) => field.type === "select" ? backOfficeOptionLabel(field, value)
    : String(props.records.find(record => record.id === value)?.values.name ?? (unavailable(value) ? t("back_office.unavailable_offline") : ""));
  const drag = useRecordDrag((record, target) => {
    const value: unknown = JSON.parse(target);
    if (!props.editable || props.canEditRecord?.(record) === false || props.readOnlyFields?.includes(field.id) || move ||
      !(value === null || typeof value === "string") || !values.includes(value) || groupValue(record.values[field.id]) === value) return;
    setMove({ record, value });
    setError("");
    // Saved, then the columns read again; until then the card shows where it was dropped.
    void props.onSave(record, { [field.id]: value })
      .then(() => cache.invalidateQueries({ queryKey: recordsPrefix(source) }))
      .catch(error => setError(error.message))
      .finally(() => setMove(null));
  });
  return (
    <div className="bo-kanban-wrap">
      {(error || counts.error) && <p role="alert" className="bo-error">{error || recordsFailed(counts.error)}</p>}
      <div {...drag.surfaceProps} className="bo-kanban" aria-label={field.label} aria-busy={Boolean(move) || counts.pending}>
        {values.map(value => <QueriedColumn key={value ?? "__empty"} {...props} value={value} label={value === null ? "" : label(value)}
          count={groups.find(group => group.value === value)?.count ?? 0} move={move} drag={drag} />)}
      </div>
    </div>
  );
}
function QueriedColumn(props: Props & { field: BackOfficeField; source: RecordSource; request: RecordQueryInput; value: string | null; label: string; count: number;
  move: { record: BackOfficeRecord; value: string | null } | null; drag: ReturnType<typeof useRecordDrag> }) {
  const { field, value, move } = props;
  const cards = useRecordPages(props.source, { ...props.request, and: [...props.request.and ?? [], columnCondition(field.id, value)], limit: 20 });
  // A card saved into another column leaves this one at once; the dropped card shows here until the columns are read again.
  const rows = [...move?.value === value ? [{ ...move.record, values: { ...move.record.values, [field.id]: value } }] : [],
    ...cards.rows.filter(row => row.id !== move?.record.id && groupValue(row.values[field.id]) === value)];
  return (
    <section className="bo-kanban-column" data-bo-drop={props.editable ? JSON.stringify(value) : undefined}
      aria-label={value === null ? t("back_office.no_value") : props.label || t("back_office.unavailable")}>
      <header>
        {value === null ? <span className="bo-no-value">{t("back_office.no_value")}</span>
          : field.type === "select" ? <Tag color={selectColor(value)}>{props.label}</Tag>
            : <span>{props.label || t("back_office.unavailable")}</span>}
        <span className="bo-muted">{props.count}</span>
      </header>
      {rows.map(record => <RecordCard key={record.id} record={record} props={props}
        draggable={props.editable && !move && props.canEditRecord?.(record) !== false} drag={props.drag} />)}
      <RecordPageEnd paged={cards} />
      {props.editable && props.onCreate && (
        <button className="bo-add-row" onClick={() => props.onCreate?.({ [field.id]: value })}>
          <Plus size={14} />
          {t("back_office.new")}
        </button>
      )}
    </section>
  );
}

export function RecordKanban(props: Props & { field: BackOfficeField }) {
  if (props.source && props.request) return <QueriedKanban {...props} source={props.source} request={props.request} />;
  const { field } = props;
  const [error, setError] = useState("");
  const [move, setMove] = useState<{
    record: BackOfficeRecord;
    fieldId: string;
    value: string | null;
  } | null>(null);
  // Show the drop immediately. A refreshed revision takes precedence over the pending move.
  const rows = move?.fieldId === field.id
    ? props.rows.map(row => row.id === move.record.id && row.revision === move.record.revision
      ? { ...row, values: { ...row.values, [field.id]: move.value } } : row)
    : props.rows;
  const groups = groupViewRecords(rows, field, props.records);
  const drag = useRecordDrag((record, target) => {
    const group = groups.find(
      (group) => JSON.stringify(group.value) === target,
    );
    if (
      !props.editable || props.canEditRecord?.(record) === false || props.readOnlyFields?.includes(field.id) || (field.type === "file" && props.localIds?.has(record.id)) ||
      move ||
      !group ||
      !props.rows.some((row) => row.id === record.id) ||
      (record.values[field.id] || null) === group.value
    )
      return;
    setMove({ record, fieldId: field.id, value: group.value });
    setError("");
    void props
      .onSave(record, { [field.id]: group.value })
      .catch((error) => setError(error.message))
      .finally(() => setMove(null));
  });
  return (
    <div className="bo-kanban-wrap">
      {error && (
        <p role="alert" className="bo-error">
          {error}
        </p>
      )}
      <div {...drag.surfaceProps} className="bo-kanban" aria-label={field.label} aria-busy={Boolean(move)}>
        {groups.map((group) => (
          <section
            key={group.value ?? "__empty"}
            className="bo-kanban-column"
            data-bo-drop={
              props.editable ? JSON.stringify(group.value) : undefined
            }
            aria-label={group.label ? backOfficeOptionLabel(field, group.label) : t("back_office.no_value")}
          >
            <header>
              {group.value === null ? (
                <span className="bo-no-value">{t("back_office.no_value")}</span>
              ) : field.type === "select" ? (
                <Tag color={selectColor(group.label)}>{backOfficeOptionLabel(field, group.label)}</Tag>
              ) : (
                <span>{group.label || t("back_office.unavailable")}</span>
              )}
              <span className="bo-muted">{group.records.length}</span>
            </header>
            {group.records.map((record) => (
              <RecordCard
                key={record.id}
                record={record}
                props={props}
                draggable={props.editable && !move && props.canEditRecord?.(record) !== false}
                drag={drag}
              />
            ))}
            {props.editable && props.onCreate && (
              <button
                className="bo-add-row"
                onClick={() => props.onCreate?.({ [field.id]: group.value })}
              >
                <Plus size={14} />
                {t("back_office.new")}
              </button>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}

export function RecordCalendar({
  dateField,
  allFields,
  mode,
  onModeChange,
  ...props
}: Props & {
  dateField: string;
  allFields: BackOfficeField[];
  mode: BackOfficeView["calendarMode"];
  onModeChange: (mode: BackOfficeView["calendarMode"]) => void;
}) {
  const locale = useLocale();
  const [anchor, setAnchor] = useState(() => new Date());
  const [picker, setPicker] = useState(false);
  const [pickerMonth, setPickerMonth] = useState(dayKey(anchor).slice(0, 7));
  const [error, setError] = useState("");
  const [moving, setMoving] = useState(false);
  const field = allFields.find((field) => field.id === dateField);
  const rowsRef = useRef(props.rows);
  const dateEditable =
    props.editable &&
    field &&
    (field.type === "date" || field.type === "datetime");
  const drag = useRecordDrag((record, key) => {
    if (
      !dateEditable || props.canEditRecord?.(record) === false ||
      !field ||
      moving ||
      !rowsRef.current.some((row) => row.id === record.id) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(key)
    )
      return;
    setMoving(true);
    setError("");
    void props
      .onSave(record, {
        [dateField]: moveCalendarDate(record.values[dateField], field, key),
      })
      .catch((error) => setError(error.message))
      .finally(() => setMoving(false));
  });
  const days = calendarDays(anchor, mode, locale === "de" ? 1 : 0),
    today = dayKey(new Date());
  const range = useCalendarRange(props, dateField, field, days);
  const rows = range ? range.rows : props.rows;
  rowsRef.current = rows;
  const step = (direction: number) => {
    const next = new Date(anchor);
    if (mode === "month") {
      next.setDate(1);
      next.setMonth(next.getMonth() + direction);
    } else next.setDate(next.getDate() + direction * (mode === "week" ? 7 : 1));
    setAnchor(next);
    setPickerMonth(dayKey(next).slice(0, 7));
  };
  return (
    <div className="bo-calendar">
      <div className="bo-calendar-toolbar">
        <DirectorySelect
          label={t("back_office.calendar_period")}
          value={mode}
          onChange={(value) => {
            if (value === "day" || value === "week" || value === "month")
              onModeChange(value);
          }}
          options={[
            { value: "day", label: t("back_office.day") },
            { value: "week", label: t("back_office.week") },
            { value: "month", label: t("back_office.month") },
          ]}
        />
        <Popover.Root open={picker} onOpenChange={setPicker}>
          <Popover.Trigger
            render={
              <Button
                size="sm"
                variant="outline"
                endIcon={<ChevronDown size={12} />}
              />
            }
          >
            {anchor.toLocaleDateString(locale, {
              month: "long",
              year: "numeric",
            })}
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner align="start" sideOffset={4}>
              <Popover.Popup>
                <DatePicker
                  value={dayKey(anchor)}
                  onValueChange={(value) =>
                    setAnchor(new Date(value + "T12:00:00"))
                  }
                  onValueSelect={(value) => {
                    setAnchor(new Date(value + "T12:00:00"));
                    setPicker(false);
                  }}
                  viewedMonth={pickerMonth}
                  onViewedMonthChange={setPickerMonth}
                  locale={locale}
                  weekStart={locale === "de" ? 1 : 0}
                  previousMonthLabel={t("back_office.previous_period")}
                  nextMonthLabel={t("back_office.next_period")}
                  monthLabel={t("back_office.month")}
                  yearLabel={t("back_office.year")}
                />
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
        <div className="bo-calendar-navigation">
          <Button
            size="sm"
            variant="ghost"
            aria-label={t("back_office.previous_period")}
            startIcon={<ChevronLeft size={13} />}
            onClick={() => step(-1)}
          />
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              const date = new Date();
              setAnchor(date);
              setPickerMonth(dayKey(date).slice(0, 7));
            }}
          >
            {t("back_office.today")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label={t("back_office.next_period")}
            startIcon={<ChevronRight size={13} />}
            onClick={() => step(1)}
          />
        </div>
      </div>
      {error && (
        <p role="alert" className="bo-error">
          {error}
        </p>
      )}
      {range?.error && <p role="alert" className="bo-error">{recordsFailed(range.error)}</p>}
      {range?.billingOffline && <p role="status" className="bo-page-end">{t(range.billingUnavailable ? "back_office.billing_unavailable" : "back_office.billing_offline")}</p>}
      {range?.capped && <p role="status" className="bo-muted">{t("back_office.calendar_limit", { count: CALENDAR_LIMIT.toLocaleString(locale) })}</p>}
      <div
        className="bo-calendar-weekdays"
        style={{
          gridTemplateColumns: `repeat(${mode === "day" ? 1 : 7},minmax(0,1fr))`,
        }}
      >
        {days.slice(0, mode === "day" ? 1 : 7).map((day) => (
          <span key={dayKey(day)}>
            {day.toLocaleDateString(locale, { weekday: "short" })}
          </span>
        ))}
      </div>
      <div
        {...drag.surfaceProps}
        className="bo-calendar-grid"
        style={{
          gridTemplateColumns: `repeat(${mode === "day" ? 1 : 7},minmax(0,1fr))`,
          gridTemplateRows: `repeat(${mode === "month" ? days.length / 7 : 1},minmax(180px,1fr))`,
        }}
      >
        {days.map((day) => {
          const key = dayKey(day);
          return (
            <section
              key={key}
              className={`bo-calendar-day ${day.getMonth() !== anchor.getMonth() ? "bo-other-month" : ""}`}
              data-bo-drop={dateEditable ? key : undefined}
              aria-label={day.toLocaleDateString(locale)}
            >
              <header>
                {dateEditable && props.onCreate && (
                  <button
                    aria-label={t("back_office.create_on_date", { date: key })}
                    onClick={() =>
                      field &&
                      props.onCreate?.({
                        [dateField]: moveCalendarDate(null, field, key),
                      })
                    }
                  >
                    <Plus size={13} />
                  </button>
                )}
                <span className={key === today ? "bo-calendar-today" : ""}>
                  {day.getDate()}
                </span>
              </header>
              {rows
                .filter((record) => recordDay(record, dateField) === key)
                .map((record) => (
                  <RecordCard
                    key={record.id}
                    record={record}
                    props={props}
                    draggable={Boolean(dateEditable) && !moving && props.canEditRecord?.(record) !== false}
                    drag={drag}
                  />
                ))}
            </section>
          );
        })}
      </div>
    </div>
  );
}

export const CALENDAR_LIMIT = 1000;
const localDay = (day: Date, offset: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset).toISOString();
/**
 * By query: the entries of the days shown (a day more on each side, for times near midnight
 * elsewhere), page after page up to CALENDAR_LIMIT. Null without a query.
 */
function useCalendarRange(props: Props, dateField: string, field: BackOfficeField | undefined, days: Date[]) {
  const first = days[0], last = days[days.length - 1];
  const own = !field && (dateField === "createdAt" || dateField === "updatedAt");
  const and: BackOfficeFilterCondition[] = field?.type === "date"
    ? [{ fieldId: dateField, operator: "gte", values: [dayKey(first)] }, { fieldId: dateField, operator: "lte", values: [dayKey(last)] }]
    : own || field?.type === "datetime" ? [{ fieldId: dateField, operator: "gte", values: [localDay(first, -1)] }, { fieldId: dateField, operator: "lt", values: [localDay(last, 2)] }] : [];
  const pages = useRecordPages(props.source, { ...props.request ?? { objectId: "" }, and: [...props.request?.and ?? [], ...and], limit: 200 }, Boolean(props.request && and.length));
  const more = pages.hasMore && !pages.fetchingMore && !pages.error && pages.rows.length < CALENDAR_LIMIT;
  useEffect(() => { if (more) void pages.loadMore(); }, [more, pages.rows.length]);
  if (!props.source || !props.request) return null;
  return { rows: and.length ? pages.rows.slice(0, CALENDAR_LIMIT) : [], error: pages.error, billingOffline: pages.billingOffline, billingUnavailable: pages.billingUnavailable, capped: pages.rows.length >= CALENDAR_LIMIT && (pages.hasMore || pages.rows.length > CALENDAR_LIMIT) };
}
