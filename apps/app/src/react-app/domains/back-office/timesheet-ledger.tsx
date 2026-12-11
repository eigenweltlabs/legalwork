import { useTimeEntryRemoval } from "./time-entry-removal";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { TimeCaptureSheet } from "./time-record-sheet";
import {
  labelForCode,
  ledgerColumnKeys,
  placeholderKeys,
  activityKeys,
  entryStatusKeys,
  historyActionKeys,
  historyFieldKeys,
} from "./timesheet-labels";
import { BackOfficeObjectSchema, backOfficeViewFilters, compileBackOfficeFilters, type BackOfficeRecord } from "@legalwork/types/back-office";
import { RecordSearchFilters, RecordFilterChips } from "./record-search-filters";
import { Link } from "react-router-dom";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  CopyPlus,
  History,
  Plus,
  Send,
  UserRoundPlus,
  X,
} from "lucide-react";
import { Button } from "twenty-ui/primitives/input";
import {
  nonBillableWork,
  requiresTimeAllocations,
  assignedTimeReviewer, resolveTimePolicy,
  timeActivities,
  type TimeDraft,
  type TimeEntry,
  type TimesheetCommand,
  type TimesheetState,
} from "@legalwork/types/timesheet";
import { t } from "@/i18n";
import { draftRules, effectiveWorkdayGuidelines, workdayBillableMinutes, type CaptureProposal, type PrivateBookingRevision } from "@legalwork/types/time-capture";
import { useLocale } from "@/i18n/use-locale";
import { decodeTimeRow, encodeTimeRow, timeRowMime } from "./timesheet-clipboard";
import {
  changeAmounts,
  type TimeAmounts,
  duration,
  emptyRow,
  fromDraft,
  localDate,
  matchMatter,
  matterOptions,
  offsetDate,
  parseRow,
  productOptions,
  rowColumns,
  stopwatchRowCharge,
  adjacentPeriod, periodDates, periodTimeTotals, type TimePeriod,
  workerOptions,
  type RowColumn,
  type RowValues,
} from "./timesheet-row";
import { AdjustmentRequest } from "./timesheet-adjustment";
import { TimeEntryInput, useTimeDurationFormat } from "./time-duration-controls";
import { formatTimeDuration, isTimeAmountColumn } from "./time-duration";
import { useTimesheetColumns } from "./timesheet-columns";
import { useBookingReceipt } from "./time-booking-receipt";
import { differentTimeValues, privateDraftConflict, type TimeRecordValues } from "./time-record-edits";
import { TimesheetPeriodSwitch, TimesheetWeekTotals } from "./timesheet-week-totals";
import "./timesheet-ledger.css";

export type InitialTimesheetDraft = {
  key: string;
  entry: Partial<TimeDraft>;
  source?: "suggestion";
  proposalDigest?: string;
  captureSource?: CaptureProposal["source"];
};
type OriginalProposal = Pick<CaptureProposal, "date" | "activity" | "narrative" | "workedMinutes" | "estimatedMinutes" | "digest">;

type Props = {
  capture?: TimeCaptureSheet;
  visible?: boolean;
  state: TimesheetState;
  onCommand: (command: TimesheetCommand, draft?: PrivateBookingRevision) => Promise<unknown>;
  initialDraft?: InitialTimesheetDraft;
  onDiscardProposal?: () => void;
  initialDate?: string;
  onDateChange?: (date: string) => void;
  columnScope?: string;
  onEditingChange?: (dirty: boolean, dateLocked: boolean) => void;
  onOriginal?: (digest: string) => Promise<OriginalProposal>;
  canEdit?: boolean;
};
type Edit = { entry: TimeEntry; initial: RowValues; values: RowValues };
type DraftBaseline = { revision: number; values: TimeRecordValues };
type SavedWorkflowDraft = { values: RowValues; revision?: number };
function workflowDraftValues(values: RowValues): TimeRecordValues {
  return { workflow: true, billable: values.billable, createProduct: Boolean(values.createProduct),
    productId: values.productId ?? null, ...Object.fromEntries(rowColumns.map(column => [column, values[column]])) };
}
function workflowDraftRow(row: RowValues, values: TimeRecordValues): RowValues {
  const merged = { ...row };
  for (const column of rowColumns) if (typeof values[column] === "string") merged[column] = values[column];
  if (typeof values.billable === "boolean") merged.billable = values.billable;
  if (typeof values.createProduct === "boolean") merged.createProduct = values.createProduct;
  if (Object.hasOwn(values, "productId")) merged.productId = typeof values.productId === "string" ? values.productId : undefined;
  return merged;
}
function changes(entry: TimeEntry, person: (id: string) => string, locale: string) {
  return (
    <ol className="bo-time-history">
      {entry.history.map((event) => (
        <li key={event.revision}>
          <b>{person(event.actorId)}</b> · {new Date(event.at).toLocaleString(locale)} ·{" "}
          {labelForCode(historyActionKeys, event.action)}
          {event.before &&
            (Object.keys(event.after) as (keyof typeof event.after)[])
              .filter((key) => event.before?.[key] !== event.after[key])
              .map((key) => (
                <div key={key}>
                  {labelForCode(historyFieldKeys, key)} · <del>{String(event.before?.[key] ?? "—")}</del> →{" "}
                  {String(event.after[key] ?? "—")}
                </div>
              ))}
        </li>
      ))}
    </ol>
  );
}

function PrivateOriginal({
  entry,
  load,
}: {
  entry: TimeEntry;
  load: (digest: string) => Promise<OriginalProposal>;
}) {
  const [original, setOriginal] = useState<OriginalProposal | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const first = entry.history.find((event) => event.action === "create" && event.before === null)?.after;
  if (!entry.proposalDigest) return null;
  const digest = entry.proposalDigest;
  async function open() {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const proposal = await load(digest);
      if (proposal.digest !== digest) throw Error(t("timesheets.ledger.original_unavailable"));
      setOriginal(proposal);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("timesheets.ledger.original_unavailable"));
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="bo-time-original">
      {original ? (
        <dl>
          <div>
            <dt>{t("timesheets.ledger.original")}</dt>
            <dd>
              {original.date + " · "}
              {original.activity} · {original.narrative} ·{" "}
              {original.estimatedMinutes !== undefined ? t("timeWorkspace.estimatedMinutes", { minutes: original.estimatedMinutes })
                : original.workedMinutes === null ? t("timesheets.ledger.unknown_minutes")
                : duration(original.workedMinutes) + " h"}
            </dd>
          </div>
          {first && (
            <div>
              <dt>{t("timesheets.ledger.first_saved")}</dt>
              <dd>
                {first.date} · {first.activity} · {first.narrative} · {duration(first.workedMinutes)} h
              </dd>
            </div>
          )}
        </dl>
      ) : (
        <Button variant="ghost" size="sm" disabled={pending} onClick={() => void open()}>
          {t("timesheets.ledger.compare_original")}
        </Button>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

export function TimesheetLedger({
  capture, visible = true,
  state,
  onCommand,
  initialDraft,
  onDiscardProposal,
  initialDate,
  onDateChange,
  columnScope,
  onEditingChange,
  canEdit = true,
  onOriginal,
}: Props) {
  const locale = useLocale();
  const durationFormat = useTimeDurationFormat();
  const currentState = useRef(state);
  currentState.current = state;
  const uid = useId();
  const gridScroll = useRef<HTMLDivElement>(null);
  const {
    columns,
    control: columnChooser,
    layout,
    reveal,
  } = useTimesheetColumns(columnScope ?? state.scope + ":" + state.userId, gridScroll);
  const [participants, setParticipants] = useState<
    { key: string; workerId: string; amounts?: TimeAmounts }[]
  >([]);
  const host = useRef<HTMLDivElement>(null);
  const matters = useMemo(() => matterOptions(state), [state.matters, state.clients, state.projects]);
  const people = useMemo(() => workerOptions(state), [state.people, state.userId, locale]);
  const person = (id: string) => people.find((p) => p.id === id)?.label ?? state.people.find(p => p.id === id)?.name ?? id;
  const [ledgerDate, setLedgerDate] = useState(initialDraft?.entry.date ?? initialDate ?? localDate(new Date()));
  const [period, setPeriod] = useState<TimePeriod>("day");
  const date = capture?.date ?? ledgerDate;
  const dates = capture?.dates ?? periodDates(date, period);
  const previousDate = useRef(date);
  const previousCapture = useRef(capture);
  const parkedDrafts = useRef(new Map<string, { requestId: string; values: RowValues; participants: typeof participants }>());
  const { showBooking, bookings, receipt } = useBookingReceipt(date, day => chooseDate(day, true), visible);
  const [composerOpen, setComposerOpen] = useState(Boolean(initialDraft));
  useEffect(() => setComposerOpen(false), [date, visible]);
  function capFor(
    entry: Pick<TimeDraft, "clientId" | "matterId" | "projectId" | "date" | "activity" | "billableMinutes">,
  ) {
    const policy = resolveTimePolicy(
      state.policies,
      entry.clientId,
      entry.matterId,
      entry.date,
      entry.projectId,
    );
    const maximum = policy.activityLimits[entry.activity] ?? policy.maxMinutes;
    return entry.billableMinutes > maximum ? maximum : null;
  }
  const removal = useTimeEntryRemoval();
  const own = person(state.userId);
  const restored = Object.entries(capture?.drafts ?? {}).find(([id, item]) =>
    item.date === date && item.values.workflow && !item.proposalDigest &&
    !state.entries.some(entry => entry.groupId === id));
  const [provenance, setProvenance] = useState(initialDraft?.source);
  const stopwatchDraft = Boolean(provenance && initialDraft?.captureSource === "stopwatch");
  const draftMatters = stopwatchDraft ? matters.filter(option => !option.projectId) : matters;
  const [draft, setDraft] = useState(() => fromDraft(stopwatchDraft ? { ...initialDraft?.entry, projectId: undefined } : initialDraft?.entry ?? {}, own, date, state, draftMatters));
  const [draftChanged, setDraftChanged] = useState(false);
  const [requestId, setRequestId] = useState(() => initialDraft?.key ?? crypto.randomUUID());
  const privateQueue = useRef<Promise<SavedWorkflowDraft | false>>(Promise.resolve(false));
  const privateBases = useRef(new Map<string, DraftBaseline>());
  const [privateConflicts, setPrivateConflicts] = useState<Partial<Record<string, DraftBaseline | null>>>({});
  const privateConflict = privateConflicts[requestId];
  const latestDraft = useRef({ requestId, values: draft });
  latestDraft.current = { requestId, values: draft };
  if (!privateBases.current.has(requestId)) privateBases.current.set(requestId, {
    revision: 0, values: workflowDraftValues(emptyRow(date, own)),
  });
  const restoredKeys = useRef(new Set<string>());
  const [edit, setEdit] = useState<Edit | null>(null);
  const [selected, setSelected] = useState("");
  const [history, setHistory] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const editing = Boolean(edit || draftChanged || provenance);
  const dateLocked = Boolean(edit || provenance || busy);
  const draftsOpen = editing || parkedDrafts.current.size > 0;
  useEffect(() => onEditingChange?.(draftsOpen, dateLocked), [draftsOpen, dateLocked, onEditingChange]);
  useLayoutEffect(() => {
    const from = previousDate.current;
    const oldCapture = previousCapture.current;
    previousDate.current = date;
    previousCapture.current = capture;
    if (!capture || from === date) return;
    if (draftChanged && !provenance) {
      parkedDrafts.current.set(from, { requestId, values: draft, participants });
      savePrivateDraft(from, oldCapture);
    }
    const parked = parkedDrafts.current.get(date);
    parkedDrafts.current.delete(date);
    setRequestId(parked?.requestId ?? crypto.randomUUID());
    setDraft(parked?.values ?? emptyRow(date, own));
    setDraftChanged(Boolean(parked));
    setParticipants(parked?.participants ?? []);
    setSelected("");
    setHistory("");
    setError("");
  }, [date, capture]);
  useEffect(() => {
    if (!capture && initialDate && !editing) setLedgerDate(initialDate);
  }, [initialDate, editing]);
  useEffect(() => {
    if (!editing) setDraft(current => current.date === date ? current : { ...current, date });
  }, [date, editing]);
  const restoredKey = restored?.[0], restoredFields = restored?.[1].values, restoredRevision = restored?.[1].revision;
  useEffect(() => {
    if (editing || !restoredKey || !restoredFields || restoredKeys.current.has(restoredKey)) return;
    const initial = workflowDraftRow(emptyRow(date, own), restoredFields);
    privateBases.current.set(restoredKey, { revision: restoredRevision ?? 0, values: workflowDraftValues(initial) });
    restoredKeys.current.add(restoredKey);
    setRequestId(restoredKey);
    setDraft(initial);
    setDraftChanged(true);
  }, [date, editing, own, restoredKey, restoredFields, restoredRevision]);
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState(() => backOfficeViewFilters());
  const filterObject = useMemo(() => BackOfficeObjectSchema.parse({
    id: "timeEntries", label: t("back_office.timeEntries.singular"), plural: t("back_office.timeEntries.plural"),
    fields: [
      { id: "name", label: t(ledgerColumnKeys.narrative), type: "text" },
      { id: "matter", label: t(ledgerColumnKeys.matter), type: "text" },
      { id: "activity", label: t(ledgerColumnKeys.activity), type: "text" },
      { id: "date", label: t(ledgerColumnKeys.date), type: "date" },
      { id: "worked", label: t(ledgerColumnKeys.worked), type: "number" },
      { id: "charge", label: t(ledgerColumnKeys.charge), type: "number" },
      { id: "status", label: t("timesheets.ledger.status"), type: "select", options: Object.values(entryStatusKeys).map(key => t(key)) },
    ],
  }), [locale]);
  const ownEntries = state.entries.filter(e => e.workerId === state.userId && e.status !== "declined");
  const periodEntries = ownEntries.filter(e => dates.includes(e.date));
  const searchRecords: BackOfficeRecord[] = periodEntries.map((entry): BackOfficeRecord => ({
    id: entry.id, objectId: "timeEntries", ownerId: entry.workerId, revision: entry.revision, schemaRevision: 1,
    createdAt: entry.date, updatedAt: entry.date, archivedAt: null, members: [], access: "members", sourceId: undefined,
    values: { name: entry.narrative, matter: state.matters.find(matter => matter.id === entry.matterId)?.name ?? "",
      activity: entry.activityLabel ?? labelForCode(activityKeys, entry.activity), date: entry.date,
      worked: entry.workedMinutes, charge: entry.billableMinutes, status: labelForCode(entryStatusKeys, entry.status) },
  })).filter(row => Object.values(row.values).some(value => String(value ?? "").toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())));
  const matchingIds = new Set(searchRecords.filter(compileBackOfficeFilters(filterObject, filters)).map(row => row.id));
  const rows = periodEntries.filter(entry => matchingIds.has(entry.id))
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        (a.history[0]?.at ?? "").localeCompare(b.history[0]?.at ?? "") ||
        a.id.localeCompare(b.id),
    );
  const countedRows = rows.filter(row => row.status !== "pending");
  const bookingIds = new Set(bookings.map(item => item.id));
  const hasReceipt = (entry: TimeEntry) => entry.groupId !== undefined && bookingIds.has(entry.groupId);
  const otherDayBookings = bookings.filter(item => !dates.includes(state.entries.find(entry => entry.groupId === item.id && entry.workerId === state.userId)?.date ?? item.date)
    || !ownEntries.some(entry => entry.groupId === item.id));
  const createdRows = ownEntries.filter(entry => !dates.includes(entry.date) && hasReceipt(entry));
  const regularRows = countedRows;
  const awaitingConfirmation = rows.filter(row => row.status === "pending");
  const { totals, byDate } = periodTimeTotals(countedRows);
  const delegated = (state.delegatedEntries ?? []).filter(e => dates.includes(e.date));
  const ready = rows.filter(entry => entry.status === "confirmed" && assignedTimeReviewer(
    resolveTimePolicy(state.policies, entry.clientId, entry.matterId, entry.date, entry.projectId), entry.workerId));
  const editableRows = [...regularRows, ...createdRows, ...awaitingConfirmation];
  const copied = editableRows.find((e) => e.id === selected);
  const focus = (row: string, column: RowColumn) => {
    if (row === "new") setComposerOpen(true);
    reveal(column);
    requestAnimationFrame(() => {
      const element = host.current?.querySelector<HTMLInputElement>(
        `[data-time-row="${CSS.escape(row)}"] [data-column="${column}"]`,
      );
      if (!element) return;
      element.focus();
      if (element.tagName === "INPUT" && element.type === "text") element.select();
    });
  };
  function chooseDate(next: string, openDay = false) {
    if (!next || (next === date && !openDay)) return;
    if (dateLocked || (!capture && draftChanged)) {
      setError(t("timesheets.ledger.finish_edit"));
      return;
    }
    if (capture) {
      capture.selectDate(next, openDay);
      return;
    }
    else {
      if (openDay) setPeriod("day");
      setLedgerDate(next);
      if (next !== date) onDateChange?.(next);
    }
    setDraft((current) => (current.date === date ? { ...current, date: next } : current));
    setSelected("");
    setHistory("");
  }
  function manualRules(values: RowValues) {
    const option = matchMatter(draftMatters, values.matter);
    const matter = state.matters.find(item => item.id === option?.matterId);
    const guidelines = capture?.guidelines ?? [];
    if (!matter || !option) return;
    if (!stopwatchDraft && !effectiveWorkdayGuidelines(state, guidelines, { date: values.date, clientId: option.clientId, matterId: matter.id }).length) return;
    return draftRules(state, guidelines, matter, values.date, option.projectId, option.clientId);
  }
  function policyFor(values: RowValues) {
    const matter = matchMatter(draftMatters, values.matter);
    return resolveTimePolicy(
      state.policies,
      matter?.clientId ?? "",
      matter?.matterId ?? "",
      values.date,
      matter?.projectId ?? (!values.matter && provenance && !stopwatchDraft ? initialDraft?.entry.projectId : undefined),
    );
  }
  function stopwatchCharge(values: RowValues) {
    return stopwatchRowCharge(initialDraft?.entry ?? {}, values, policyFor(values), manualRules(values), values.activity);
  }
  function participantAmounts(amounts?: TimeAmounts) {
    if (amounts) return amounts;
    return stopwatchDraft && draft.manualCharge
      ? { ...draft, manualCharge: false, charge: String(stopwatchCharge(draft)) }
      : draft;
  }
  function field(row: string, key: RowColumn, value: string) {
    const update = (current: RowValues) => {
      const next = { ...current, [key]: value };
      if (key === "worked" || key === "billableWork" || key === "nonBillable" || key === "charge") {
        const rules = manualRules(current);
        const calculate = row === "new" && stopwatchDraft ? (amounts: TimeAmounts) => stopwatchCharge({ ...current, ...amounts })
          : rules ? (amounts: TimeAmounts) => amounts.billable ? workdayBillableMinutes(Number(amounts.billableWork), rules, current.activity) ?? Number(amounts.billableWork) : 0
          : undefined;
        return { ...current, ...changeAmounts(current, key, value, rules ?? policyFor(current), calculate) };
      }
      if (key === "matter" && current.matter !== value) {
        next.product = "";
        next.productId = undefined;
        next.createProduct = false;
      }
      if (key === "product" && typeof value === "string") {
        const matter = matters.find((m) => m.label === current.matter);
        next.productId = current.createProduct
          ? undefined
          : productOptions(state, matter?.matterId).find((p) => p.label === value)?.id;
      }
      if (row === "new" && stopwatchDraft && (key === "matter" || key === "date") && !current.manualCharge)
        next.charge = next.worked ? String(stopwatchCharge(next)) : "";
      else if (["matter", "date", "activity"].includes(key) && !current.manualCharge && next.worked && next.billable) {
        const rules = manualRules(next);
        if (rules) next.charge = String(workdayBillableMinutes(Number(next.billableWork), rules, next.activity) ?? next.billableWork);
      }
      return next;
    };
    if (row === "new") {
      if (stopwatchDraft && (key === "matter" || key === "date"))
        setParticipants((items) => items.map((item) => {
          if (!item.amounts) return item;
          const previous = { ...draft, ...item.amounts };
          return !previous.manualCharge
            ? { ...item, amounts: { ...item.amounts, charge: String(stopwatchCharge({ ...previous, [key]: value })) } }
            : item;
        }));
      setDraft(update);
      setDraftChanged(true);
    } else setEdit((current) => current && { ...current, values: update(current.values) });
    setError("");
    setNotice("");
  }
  function toggleProductCreation(row: string, values: RowValues, matterId?: string) {
    const create = !values.createProduct;
    const selected = productOptions(state, matterId).find(
      (p) => p.id === values.productId || p.label === values.product,
    );
    const next = {
      ...values,
      product: selected?.name ?? values.product,
      createProduct: create,
      productId: undefined,
    };
    if (row === "new") {
      setDraft(next);
      setDraftChanged(true);
    } else setEdit((current) => current && { ...current, values: next });
    setError("");
    focus(row, "product");
  }
  async function send(command: TimesheetCommand, draft?: PrivateBookingRevision) {
    await onCommand(command, draft);
    if (command.type !== "create") return;
    const { entry, workerIds } = command;
    showBooking({ id: command.requestId, date: entry.date, description: entry.narrative,
      details: [state.matters.find(matter => matter.id === entry.matterId)?.name,
        (workerIds ?? [state.userId]).map(person).join(", "), t("timesheets.sheet.worked", { minutes: entry.workedMinutes }),
        t("timesheets.sheet.charge", { minutes: entry.billableMinutes })].filter(Boolean).join(" · ") });
  }
  async function run(command: TimesheetCommand, draft?: PrivateBookingRevision) {
    if (!canEdit || pending.current) return false;
    if (!state.supportsTimeAllocations && requiresTimeAllocations(command)) {
      setError(t("timesheets.allocation_upgrade"));
      return false;
    }
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await send(command, draft);
      return true;
    } catch (err) {
      if (draft && privateDraftConflict(err) !== undefined) privateSaveError(err);
      else setError(err instanceof Error ? err.message : t("timesheets.ledger.failed"));
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function openEditor(entry: TimeEntry) {
    const values = fromDraft(entry, person(entry.workerId), date, state, matters);
    setEdit({ entry, initial: values, values });
    setSelected(entry.id);
  }
  function closeEditor(row: string, nextFocus: boolean, tabToNext: boolean) {
    setEdit(null);
    if (!nextFocus) return;
    if (tabToNext) {
      const next = editableRows
        .slice(editableRows.findIndex((entry) => entry.id === row) + 1)
        .find((entry) => ["pending", "confirmed", "submitted"].includes(entry.status));
      if (next) openEditor(next);
      focus(next?.id ?? "new", "matter");
    } else focus(row, "narrative");
  }
  function valuesForSave(row: string, values: RowValues) {
    return row === "new" && !provenance && !values.activity.trim()
      ? { ...values, activity: "GEN" }
      : values;
  }
  async function save(row: string, nextFocus = true, tabToNext = false,
    review?: { values: RowValues; parsed: ReturnType<typeof parseRow> }) {
    if (!canEdit || pending.current) return false;
    if (row === "new" && edit) {
      setError(t("timesheets.ledger.finish_edit"));
      return false;
    }
    let before = review?.values ?? (row === "new" ? draft : edit?.values);
    if (!before) return false;
    const saveBeforeBooking = row === "new" && !provenance && Boolean(capture?.writeDraft);
    let privateRevision: number | undefined;
    if (saveBeforeBooking) {
      const saved = await savePrivateDraft(date, capture, before, true);
      if (!saved || previousDate.current !== date || latestDraft.current.requestId !== requestId) return false;
      if (Object.keys(differentTimeValues(workflowDraftValues(before), workflowDraftValues(saved.values))).length) {
        setError(t("back_office.conflict.title"));
        return false;
      }
      before = saved.values;
      privateRevision = saved.revision;
    }
    const current = valuesForSave(row, before);
    if (
      row !== "new" &&
      edit &&
      rowColumns.every((key) => current[key] === edit.initial[key]) &&
      current.productId === edit.initial.productId &&
      Boolean(current.createProduct) === Boolean(edit.initial.createProduct)
    ) {
      closeEditor(row, nextFocus, tabToNext);
      setError("");
      setNotice("");
      return true;
    }
    const result = !saveBeforeBooking && review ? review.parsed : parseRow(current, state, row === "new" ? draftMatters : matters);
    if ("error" in result) {
      setError(result.error);
      focus(row, result.field);
      return false;
    }
    const { entry, workerIds } = result;
    const original = row === "new" ? (provenance ? initialDraft?.entry : undefined) : edit?.entry;
    if (
      original?.date === entry.date &&
      original.workedMinutes === entry.workedMinutes &&
      original.startAt &&
      original.endAt
    ) {
      entry.startAt = original.startAt;
      entry.endAt = original.endAt;
    }
    const policy = resolveTimePolicy(
      state.policies,
      entry.clientId,
      entry.matterId,
      entry.date,
      entry.projectId,
    );
    const localRules = manualRules(current);
    if (localRules && entry.billableMinutes > 0) {
      const limit = localRules.activityLimits[entry.activity] ?? localRules.maxMinutes;
      const message = entry.billableMinutes < localRules.minimumMinutes ? t("timeWorkspace.minimumBillable", { minutes: localRules.minimumMinutes })
        : entry.billableMinutes > limit ? t("timesheets.ledger.cap", { minutes: limit })
        : localRules.enforceIncrement && entry.billableMinutes % localRules.incrementMinutes ? t("timesheets.ledger.increment", { minutes: localRules.incrementMinutes }) : "";
      if (message) { setError(message); focus(row, "charge"); return false; }
    }
    if (policy.enforceIncrement && entry.billableMinutes % policy.incrementMinutes) {
      setError(t("timesheets.ledger.increment", { minutes: policy.incrementMinutes }));
      focus(row, "charge");
      return false;
    }

    if (row === "new") {
      const workerTimes = [];
      for (const participant of participants) {
        const worker = people.find((p) => p.id === participant.workerId);
        if (!worker || workerIds.includes(worker.id)) {
          setError(t("timesheets.distinct_people"));
          return false;
        }
        const parsed = parseRow({ ...current, ...participantAmounts(participant.amounts), workers: worker.label }, state, draftMatters);
        if ("error" in parsed) {
          setError(worker.label + " · " + parsed.error);
          return false;
        }
        const item = parsed.entry;
        if (policy.enforceIncrement && item.billableMinutes % policy.incrementMinutes) {
          setError(
            worker.label + " · " + t("timesheets.ledger.increment", { minutes: policy.incrementMinutes }),
          );
          return false;
        }
        workerIds.push(worker.id);
        workerTimes.push({
          workerId: worker.id,
          workedMinutes: item.workedMinutes,
          nonBillableMinutes: nonBillableWork(item),
          billableMinutes: item.billableMinutes,
        });
      }
      const command: TimesheetCommand = {
        type: "create",
        requestId,
        entry,
        workerIds,
        ...(workerTimes.length ? { workerTimes } : {}),
        ...(provenance ? { source: provenance, proposalDigest: initialDraft?.proposalDigest } : {}),
      };
      if (!(await run(command, privateRevision === undefined ? undefined : { date, revision: privateRevision }))) return false;
      await clearPrivateDraft(true);
      if (previousDate.current !== date) {
        if (parkedDrafts.current.get(date)?.requestId === requestId) parkedDrafts.current.delete(date);
        return true;
      }
      setRequestId(crypto.randomUUID());
      setProvenance(undefined);
      setDraftChanged(false);
      setParticipants([]);
      setComposerOpen(false);
      setDraft(
        emptyRow(
          date,
          own,
          matters.find(
            (m) =>
              m.clientId === entry.clientId &&
              m.matterId === entry.matterId &&
              m.projectId === entry.projectId,
          )?.label,
        ),
      );
      if (nextFocus) focus("new", "matter");
    } else if (edit) {
      if (edit.entry.nonBillableMinutes !== undefined) entry.nonBillableMinutes = nonBillableWork(entry);
      if (!(await run({ type: "update", id: edit.entry.id, revision: edit.entry.revision, entry })))
        return false;
      closeEditor(row, nextFocus, tabToNext);
    }
    const limit = capFor(entry);
    setNotice(
      limit === null
        ? row === "new" && workerIds.length > 1
          ? t("timesheets.saved_people", { count: workerIds.length })
          : t("timesheets.ledger.saved")
        : t("timesheets.ledger.cap_review", { minutes: limit }),
    );
    return true;
  }
  function startEdit(row: TimeEntry, column: RowColumn) {
    if (
      !canEdit ||
      pending.current ||
      !["pending", "confirmed", "submitted"].includes(row.status) ||
      column === "workers"
    )
      return;
    if (edit && edit.entry.id !== row.id) {
      void save(edit.entry.id, false).then((saved) => {
        if (saved) open();
      });
    } else open();
    function open() {
      openEditor(row);
      setError("");
      setNotice(row.status === "submitted" ? t("timesheets.ledger.reopens") : "");
      focus(row.id, column);
    }
  }
  function pasteEntry(entry: TimeDraft) {
    if (!canEdit || pending.current) return;
    if (
      edit ||
      draftChanged ||
      draft.narrative.trim() ||
      draft.activity.trim() ||
      draft.product.trim() ||
      draft.worked ||
      draft.charge ||
      draft.workers !== own ||
      !draft.billable ||
      provenance
    ) {
      setError(t("timesheets.ledger.unfinished"));
      return;
    }
    setEdit(null);
    setHistory("");
    setError("");
    setProvenance(undefined);
    setRequestId(crypto.randomUUID());
    setDraftChanged(true);
    setDraft(fromDraft({ ...entry, date }, own, date, state, matters));
    focus("new", "narrative");
    setNotice(t("timesheets.ledger.pasted"));
  }
  function clearPrivateConflict() {
    setPrivateConflicts(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== requestId)));
  }
  function privateSaveError(error: unknown) {
    const latest = privateDraftConflict(error);
    if (latest !== undefined) setPrivateConflicts(previous => ({ ...previous, [requestId]: latest && {
      revision: latest.revision ?? 0, values: latest.values,
    } }));
    if (latestDraft.current.requestId === requestId) setError(error instanceof Error ? error.message : t("back_office.save_failed"));
  }
  function savePrivateDraft(origin = date, target = capture, values = draft, verify = false,
    retry?: DraftBaseline): Promise<SavedWorkflowDraft | false> {
    if (!target?.privateAvailable || provenance || !draftChanged) return Promise.resolve({ values });
    const fields = workflowDraftValues(values);
    const original = privateBases.current.get(requestId)!;
    const local = differentTimeValues(original.values, fields);
    privateQueue.current = privateQueue.current.then(async () => {
      try {
        if (!target.writeDraft) {
          if (!await target.act({ type: "draft", key: requestId, date: origin, values: fields })) throw Error(t("back_office.save_failed"));
          return { values };
        }
        const base = retry ?? privateBases.current.get(requestId) ?? original;
        const changes = differentTimeValues(base.values, local);
        if (!Object.keys(changes).length && !(verify && base.revision))
          return { values: workflowDraftRow(values, { ...base.values, ...local }) };
        const saved = await target.writeDraft({ type: "draft-patch", key: requestId, date: origin, revision: base.revision,
          changes, initial: fields });
        const stored = saved;
        if (!stored) throw Error(t("back_office.save_failed"));
        privateBases.current.set(requestId, { revision: stored.revision ?? 0, values: stored.values });
        clearPrivateConflict();
        const merged = workflowDraftRow(values, stored.values);
        const keepLater = (row: RowValues) => workflowDraftRow(row, { ...stored.values,
          ...differentTimeValues(fields, workflowDraftValues(row)) });
        if (latestDraft.current.requestId === requestId) setDraft(keepLater);
        else {
          const parked = parkedDrafts.current.get(origin);
          if (parked?.requestId === requestId) parked.values = keepLater(parked.values);
        }
        return { values: merged, revision: stored.revision ?? 0 };
      } catch (error) { privateSaveError(error); return false; }
    });
    return privateQueue.current;
  }
  async function clearPrivateDraft(confirmed = false) {
    if (!capture?.privateAvailable || provenance) return true;
    const displayed = privateBases.current.get(requestId);
    await privateQueue.current;
    try {
      if (capture.writeDraft) {
        const base = confirmed ? privateBases.current.get(requestId) : displayed;
        if (privateConflict !== null && (base?.revision || privateBases.current.get(requestId)?.revision || capture.drafts[requestId]))
          await capture.writeDraft({ type: "draft-patch", key: requestId, date,
          revision: base?.revision ?? 0, changes: null });
      } else if (!await capture.act({ type: "draft", key: requestId, date, values: null })) throw Error(t("back_office.save_failed"));
      privateBases.current.delete(requestId);
      clearPrivateConflict();
      return true;
    } catch (error) { privateSaveError(error); return false; }
  }
  async function resetComposer() {
    if (!await clearPrivateDraft() || latestDraft.current.requestId !== requestId) return;
    setComposerOpen(false);
    if (provenance) onDiscardProposal?.();
    setDraftChanged(false);
    setParticipants([]);
    setDraft(emptyRow(date, own));
    setRequestId(crypto.randomUUID());
    setProvenance(undefined);
    setError("");
    setNotice("");
  }
  function resolvePrivateConflict(useMine: boolean) {
    if (!privateConflict) return;
    if (useMine) void savePrivateDraft(date, capture, draft, true, privateConflict).then(row => { if (row) setError(""); });
    else {
      privateBases.current.set(requestId, privateConflict);
      setDraft(current => workflowDraftRow(current, privateConflict.values));
      clearPrivateConflict();
      setError("");
    }
  }
  function clipboardCopy(event: ClipboardEvent) {
    if (
      !copied ||
      (event.target instanceof HTMLInputElement && event.target.type !== "checkbox") ||
      window.getSelection()?.toString()
    )
      return;
    const data = encodeTimeRow(copied);
    event.clipboardData.setData("text/plain", data.plain);
    try {
      event.clipboardData.setData(timeRowMime, data.json);
    } catch {
      /* Some WebViews only accept text. */
    }
    event.preventDefault();
    setNotice(t("timesheets.ledger.copied"));
  }
  function clipboardPaste(event: ClipboardEvent) {
    const entry = decodeTimeRow(
      event.clipboardData.getData(timeRowMime),
      event.clipboardData.getData("text/plain"),
    );
    if (!entry) return;
    event.preventDefault();
    pasteEntry(entry);
  }
  function onKey(event: KeyboardEvent<HTMLInputElement>, row: string, column: RowColumn) {
    if (event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setError("");
      setNotice("");
      if (row === "new") resetComposer();
      else {
        setEdit(null);
        focus(row, column);
      }
    } else if (event.key === "Tab" && (event.shiftKey || column !== columns[columns.length - 1])) {
      const available = row === "new" ? columns : columns.filter(value => value !== "workers");
      const target = available[available.indexOf(column) + (event.shiftKey ? -1 : 1)];
      if (!target) return;
      event.preventDefault();
      if (row === "new") { savePrivateDraft(); focus(row, target); }
      else void save(row, false).then(saved => {
        if (!saved) return;
        requestAnimationFrame(() => {
          const latest = currentState.current.entries.find(entry => entry.id === row);
          if (latest) openEditor(latest);
          focus(row, target);
        });
      });
    } else if (
      event.key === "Enter" ||
      (event.key === "Tab" && !event.shiftKey && column === columns[columns.length - 1])
    ) {
      event.preventDefault();
      void save(row, true, event.key === "Tab");
    }
  }
  function editors(row: string, values: RowValues) {
    const options = row === "new" ? draftMatters : matters;
    const localMatter = matchMatter(options, values.matter);
    const catalog = resolveTimePolicy(
      state.policies,
      localMatter?.clientId ?? "",
      localMatter?.matterId ?? "",
      values.date,
      localMatter?.projectId,
    ).activityLabels;
    const activityName = (code: string) => catalog[code] || labelForCode(activityKeys, code);
    const choices: Partial<Record<RowColumn, string[]>> = {
      matter: options.map((m) => m.label),
      workers: people.map((p) => p.label),
      activity: Object.keys({ ...timeActivities, ...catalog }),
      product: values.createProduct ? [] : productOptions(state, localMatter?.matterId).map((p) => p.label),
    };
    const workerPrefix = values.workers.includes(" + ")
      ? values.workers.slice(0, values.workers.lastIndexOf(" + ") + 3)
      : "";
    return columns.map((column) => {
      const value = values[column],
        list = choices[column];
      return (
        <div role="gridcell" className="bo-grid-cell bo-time-input-cell" key={column}>
          <TimeEntryInput unstyled duration={isTimeAmountColumn(column)}
            data-column={column}
            aria-label={t(ledgerColumnKeys[column])}
            type={column === "date" ? "date" : "text"}
            disabled={busy || (column === "workers" && row !== "new")}
            readOnly={column === "charge" && !values.billable || column === "workers" && people.length <= 1}
            title={column === "workers" ? t(people.length <= 1 ? "timesheets.self_only" : "timesheets.ledger.worker_hint") : undefined}
            autoComplete="off"
            placeholder={
              column === "product" && values.createProduct
                ? t("timesheets.ledger.new_product_title")
                : t(placeholderKeys[column])
            }
            value={String(column === "charge" && !values.billable ? "0" : value)}
            list={list ? uid + row + column : undefined}
            inputMode={
              ["worked", "charge", "billableWork", "nonBillable"].includes(column) ? "numeric" : undefined
            }
            onValueChange={value => field(row, column, value)}
            onBlur={(e) => {
              const value = e.currentTarget.value;
              const destination = e.relatedTarget;
              const query = value.trim().toLocaleLowerCase();
              const matches = query && list && !list.includes(value)
                ? list.filter(choice => choice.toLocaleLowerCase().includes(query)) : [];
              let reviewed = values;
              if (
                matches.length === 1 &&
                (column === "matter" ||
                  column === "workers" ||
                  (column === "activity" && matches[0].toLowerCase() === query))
              ) {
                field(row, column, matches[0]);
                reviewed = { ...values, [column]: matches[0] };
                if (column === "matter") Object.assign(reviewed, { product: "", productId: undefined, createProduct: false });
              }
              if (row === "new") savePrivateDraft(date, capture, reviewed);
              const inside = destination instanceof Element &&
                (destination.closest("[data-time-row]")?.getAttribute("data-time-row") === row ||
                  row === "new" && destination.closest(".bo-time-participants"));
              const saveOnLeave = (capture && row === "new" && !provenance) || column === columns[columns.length - 1];
              if (saveOnLeave && !inside) {
                const normalized = valuesForSave(row, reviewed);
                const parsed = parseRow(normalized, state, options);
                if (!("error" in parsed)) void save(row, false, false, { values: normalized, parsed });
              }
            }}
            onFocus={(e) => {
              if (e.currentTarget.type === "text") e.currentTarget.select();
            }}
            onKeyDown={(e) => onKey(e, row, column)}
          />
          {column === "product" && (
            <button
              type="button"
              className="bo-time-new-product"
              aria-label={t("timesheets.ledger.new_product")}
              title={t("timesheets.ledger.new_product")}
              aria-pressed={!!values.createProduct}
              disabled={busy}
              onClick={() => toggleProductCreation(row, values, localMatter?.matterId)}
            >
              <Plus size={12} />
            </button>
          )}
          {list && (
            <datalist id={uid + row + column}>
              {list.map((choice) => (
                <option key={choice} value={column === "workers" ? workerPrefix + choice : choice}>
                  {column === "activity" ? activityName(choice) : choice}
                </option>
              ))}
            </datalist>
          )}
        </div>
      );
    });
  }
  function showValue(entry: TimeEntry, column: RowColumn, row: RowValues) {
    if (column === "date")
      return new Date(entry.date + "T12:00:00").toLocaleDateString(locale, {
        day: "2-digit",
        month: "2-digit",
      });
    if (column === "activity")
      return (
        <span
          title={
            entry.activityLabel ??
            (Object.hasOwn(timeActivities, entry.activity)
              ? labelForCode(activityKeys, entry.activity)
              : entry.activity)
          }
        >
          {entry.activity}
        </span>
      );
    return isTimeAmountColumn(column) && row[column] !== "" ? formatTimeDuration(Number(row[column]), durationFormat) : row[column];
  }
  const activeValues = edit?.values ?? draft,
    activeMatter = matters.find((m) => m.label === activeValues.matter);
  const activeCap =
    activeMatter && activeValues.billable
      ? capFor({
          ...activeMatter,
          date: activeValues.date,
          activity: activeValues.activity,
          billableMinutes: +activeValues.charge,
        })
      : null;
  function renderEntry(entry: TimeEntry) {
    const limit = capFor(entry),
      editing = edit?.entry.id === entry.id,
      row = fromDraft(entry, person(entry.workerId), date, state, matters);
    return (
      <div key={entry.id}>
        <div
          role="row"
          data-time-row={entry.id}
          className={"bo-grid-row" + (selected === entry.id ? " bo-row-selected" : "")}
          aria-selected={selected === entry.id}
          onClick={() => setSelected(entry.id)}
          onFocus={(event) => {
            if (!(event.target instanceof HTMLInputElement && event.target.type === "checkbox"))
              setSelected(entry.id);
          }}
        >
          <div className="bo-check-cell">
            <input
              type="checkbox"
              aria-label={t("timesheets.ledger.select_row", { name: entry.narrative })}
              checked={selected === entry.id}
              onClick={(event) => event.stopPropagation()}
              onChange={(e) => setSelected(e.currentTarget.checked ? entry.id : "")}
            />
          </div>
          {editing && edit
            ? editors(entry.id, edit.values)
            : columns.map((column) => (
                <div
                  key={column}
                  role="gridcell"
                  tabIndex={0}
                  className="bo-grid-cell bo-time-value"
                  data-column={column}
                  title={String(row[column])}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      startEdit(entry, column);
                    }
                  }}
                  onClick={() => startEdit(entry, column)}
                >
                  {showValue(entry, column, row)}
                </div>
              ))}
          <div role="gridcell" className="bo-grid-cell bo-time-state">
            {limit !== null && (
              <span
                className="bo-time-cap-icon"
                title={t("timesheets.ledger.cap_review", { minutes: limit })}
              >
                <AlertTriangle
                  size={13}
                  aria-label={t("timesheets.ledger.cap_review", { minutes: limit })}
                />
              </span>
            )}
            {editing ? (
              <>
                <span>{busy ? t("projects.saving") : t("timesheets.ledger.editing")}</span>
                <button
                  aria-label={t("timesheets.ledger.cancel")}
                  onClick={() => {
                    setEdit(null);
                    setError("");
                  }}
                >
                  <X size={14} />
                </button>
              </>
            ) : canEdit && entry.status === "pending" ? (
              <>
                <button
                  disabled={busy}
                  title={t("timesheets.ledger.by", { name: person(entry.authorId) })}
                  onClick={() =>
                    void run({
                      type: "confirm",
                      entries: [{ id: entry.id, revision: entry.revision }],
                    })
                  }
                >
                  {t("timesheets.ledger.confirm")}
                </button>
                <button
                  disabled={busy}
                  aria-label={t("timesheets.ledger.decline")}
                  onClick={async () => {
                    if (await removal.confirm([entry.narrative])) void run({
                      type: "decline",
                      entries: [{ id: entry.id, revision: entry.revision }],
                    });
                  }}
                >
                  <X size={13} />
                </button>
              </>
            ) : (
              <span>{t(entryStatusKeys[entry.status])}</span>
            )}
            {canEdit && <button type="button" title={t("timesheets.ledger.duplicate")} aria-label={t("timesheets.ledger.duplicate")}
              disabled={busy} onClick={() => pasteEntry(entry)}><CopyPlus size={13} /></button>}
            <button
              type="button"
              aria-expanded={history === entry.id}
              aria-label={t("timesheets.ledger.history")}
              onClick={() => setHistory(history === entry.id ? "" : entry.id)}
            >
              <History size={12} />
            </button>
          </div>
        </div>
        {history === entry.id && (
          <>
            {onOriginal &&
              entry.workerId === state.userId &&
              entry.source === "suggestion" &&
              entry.proposalDigest && (
                <PrivateOriginal key={entry.proposalDigest} entry={entry} load={onOriginal} />
              )}
            {changes(entry, person, locale)}
            {canEdit &&
              entry.workerId === state.userId &&
              ["approved", "invoiced"].includes(entry.status) && (
                <AdjustmentRequest entry={entry} adjustments={state.adjustments ?? []} submit={run} />
              )}
            <Link
              className="bo-time-original"
              to={"/back-office/timeEntries?record=" + encodeURIComponent(entry.id)}
            >
              {t("timesheets.ledger.signed_history")}
            </Link>
          </>
        )}
      </div>
    );
  }
  const showComposer = canEdit && (composerOpen || draftChanged || provenance);
  return (
    <div
      ref={host}
      style={{ ...layout, width: "100%" }}
      className="bo-record-grid bo-time-ledger"
      onCopy={clipboardCopy}
      onPaste={clipboardPaste}
    >
      {canEdit && <div className="time-entry-actions">
        {ready.length > 0 && <Button
          size="sm"
          variant="outline"
          disabled={busy || !ready.length}
          startIcon={<Send size={13} />}
          onClick={async () => {
            if (edit || draftChanged || provenance) {
              setError(t("timesheets.ledger.finish_edit"));
              return;
            }
            if (await run({
              type: "submit",
              entries: ready.map(e => ({ id: e.id, revision: e.revision })),
            })) setNotice(t("timesheets.ledger.submitted"));
          }}
        >
          {t("timesheets.ledger.submit")}
        </Button>}
        <Button size="sm" variant="solid" className="time-new-entry" startIcon={<Plus size={14} />} onClick={() => focus("new", "matter")}>
          {t("timesheets.ledger.new")}
        </Button>
      </div>}
      <div className="bo-view-toolbar bo-time-toolbar">
        {!capture && <><TimesheetPeriodSwitch period={period} onChange={value => {
          if (edit) return setError(t("timesheets.ledger.finish_edit"));
                setPeriod(value);
        }} />
        <div className="bo-time-date">
          <button
            type="button"
            title={t("timesheets.ledger.previous")}
            aria-label={t("timesheets.ledger.previous")}
            onClick={() => chooseDate(adjacentPeriod(date, period, -1))}
          >
            <ChevronLeft size={14} />
          </button>
          <input
            type="date"
            aria-label={t("timesheets.ledger.period_date")}
            value={date}
            onChange={(e) => chooseDate(e.currentTarget.value)}
          />
          <button
            type="button"
            title={t("timesheets.ledger.next")}
            aria-label={t("timesheets.ledger.next")}
            onClick={() => chooseDate(adjacentPeriod(date, period, 1))}
          >
            <ChevronRight size={14} />
          </button>
        </div>
        <button type="button" onClick={() => chooseDate(offsetDate(localDate(new Date()), -1))}>
          {t("timesheets.ledger.yesterday")}
        </button>
        <button type="button" onClick={() => chooseDate(localDate(new Date()))}>
          {t("timesheets.ledger.today")}
        </button>
        </>}
        <div className="bo-view-actions">
          <RecordSearchFilters object={filterObject} records={searchRecords} rows={searchRecords} finance={false}
            query={search} onQuery={setSearch} filters={filters} onFilters={setFilters} />
          {columnChooser}
        </div>
      </div>
      <RecordFilterChips object={filterObject} records={searchRecords} filters={filters} onFilters={setFilters} />
      <TimesheetWeekTotals dates={dates} date={date} totalsByDate={byDate} onDateChange={day => chooseDate(day, true)} />
      {activeCap !== null && (
        <div className="bo-time-cap" role="status">
          <AlertTriangle size={13} />
          {t("timesheets.ledger.cap_review", { minutes: activeCap })}
        </div>
      )}
      {(error || privateConflict) && (
        <div className="bo-error" role="alert">
          {error}
          {privateConflict && <>
            <div>{t("back_office.conflict.saved")}</div>
            {rowColumns.filter(column => Object.hasOwn(differentTimeValues(privateBases.current.get(requestId)?.values ?? {}, workflowDraftValues(draft)), column))
              .map(column => <div key={column}>{t(ledgerColumnKeys[column])} · {String(privateConflict.values[column] ?? "—")}</div>)}
            <Button type="button" size="sm" variant="outline" onClick={() => resolvePrivateConflict(false)}>{t("back_office.conflict.keep")}</Button>{" "}
            <Button type="button" size="sm" variant="outline" onClick={() => resolvePrivateConflict(true)}>{t("back_office.conflict.apply")}</Button>
          </>}
          {privateConflict === null && <Button type="button" size="sm" variant="outline" onClick={() => void resetComposer()}>
            {t("timesheets.sheet.edit_discard")}</Button>}
        </div>
      )}
      <div ref={gridScroll} role="grid" aria-label={t("timesheets.ledger.title")} className="bo-grid-scroll bo-time-scroll">
        <div role="row" className="bo-grid-header">
          <div role="columnheader" className="bo-check-cell">
            <span className="sr-only">{t("timesheets.ledger.select")}</span>
          </div>
          {columns.map((column) => (
            <div
              role="columnheader"
              className="bo-grid-heading"
              key={column}
              data-field={column}
              title={t(ledgerColumnKeys[column])}
            >
              {t(ledgerColumnKeys[column])}
            </div>
          ))}
          <div role="columnheader" className="bo-grid-heading">
            {t("timesheets.ledger.status")}
          </div>
        </div>
        {regularRows.map(renderEntry)}
        {showComposer && (
          <div role="row" className="bo-grid-row bo-time-new" data-time-row="new">
            <div className="bo-check-cell" title={t("timesheets.ledger.new")}>
              <button
                type="button"
                aria-label={t("timesheets.ledger.new")}
                onClick={() => focus("new", "matter")}
              >
                <Plus size={15} />
              </button>
            </div>
            {editors("new", draft)}
            <div role="gridcell" className="bo-grid-cell">
              {busy && <span>{t("projects.saving")}</span>}
              {!busy && draftChanged && <Button type="button" size="sm" variant="ghost" onClick={() => void save("new")}>
                {t("timeWorkspace.bookEntry")}
              </Button>}
              {(draftChanged || draft.activity || draft.narrative || draft.worked || provenance) && (
                <button
                  type="button"
                  disabled={busy}
                  aria-label={t("timesheets.ledger.cancel")}
                  onClick={resetComposer}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>
        )}
        {showComposer && (
          <div className="bo-time-participants">
            {participants.map((item) => (
              <div
                className="bo-time-participant"
                key={item.key}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    event.target instanceof HTMLInputElement &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    void save("new");
                  }
                }}
              >
                <label>
                  {t("timesheets.ledger.workers")}
                  <Select
                    disabled={busy}
                    value={item.workerId}
                    items={[{ value: "", label: t("timesheets.pick_person") }, ...people.map((p) => ({ value: p.id, label: p.label }))]}
                    onValueChange={(workerId) => {
                      if (workerId === null) return;
                      setParticipants((items) =>
                        items.map((p) => (p.key === item.key ? { ...p, workerId } : p)),
                      );
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={t("timesheets.ledger.workers")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="start">
                      <SelectItem value="">{t("timesheets.pick_person")}</SelectItem>
                      {people.map((p) => (
                        <SelectItem value={p.id} key={p.id}>
                          {p.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                {(["billableWork", "nonBillable", "charge"] as const).map((field) => (
                  <label key={field}>
                    {t(ledgerColumnKeys[field])}
                    <TimeEntryInput unstyled
                      disabled={busy}
                      readOnly={field === "charge" && !participantAmounts(item.amounts).billable}
                      inputMode="numeric"
                      placeholder="0"
                      value={field === "charge" && !participantAmounts(item.amounts).billable ? "0" : participantAmounts(item.amounts)[field]}
                      onValueChange={value => {
                        setParticipants((items) =>
                          items.map((p) =>
                            p.key === item.key
                              ? {
                                  ...p,
                                  amounts: changeAmounts(participantAmounts(p.amounts), field, value, policyFor(draft),
                                    stopwatchDraft ? (amounts) => stopwatchCharge({ ...draft, ...amounts }) : undefined),
                                }
                              : p,
                          ),
                        );
                      }}
                    />
                  </label>
                ))}
                <button
                  type="button"
                  disabled={busy}
                  aria-label={t("timesheets.remove_person")}
                  onClick={() => setParticipants((items) => items.filter((p) => p.key !== item.key))}
                >
                  <X size={14} />
                </button>
              </div>
            ))}
            {people.length > 1 && participants.length < people.length - 1 && (
              <button
                type="button"
                className="bo-time-add-person"
                disabled={busy}
                onClick={() => {
                  reveal("workers");
                  setDraftChanged(true);
                  const candidates = people.filter(
                    (p) =>
                      !draft.workers.split(" + ").includes(p.label) &&
                      !participants.some((item) => item.workerId === p.id),
                  );
                  setParticipants((items) => [
                    ...items,
                    { key: crypto.randomUUID(), workerId: candidates.length === 1 ? candidates[0].id : "" },
                  ]);
                }}
              >
                <UserRoundPlus size={14} />
                {t("timesheets.add_person")}
              </button>
            )}
          </div>
        )}
        {receipt(item => {
          const created = createdRows.filter(entry => entry.groupId === item.id);
          return created.length ? created.map(renderEntry) : undefined;
        }, item => state.entries.find(entry => entry.groupId === item.id && entry.workerId === state.userId)?.date ?? item.date, otherDayBookings)}
        {awaitingConfirmation.length > 0 && <details className="bo-time-delegated">
          <summary>{t("timeWorkspace.awaitingConfirmation")}</summary>
          {awaitingConfirmation.map(renderEntry)}
        </details>}
        <div className="bo-grid-summary bo-time-summary" aria-label={t("timesheets.ledger.totals")}>
          <div />
          {columns.map(column => <div key={column}>{column === "worked" || column === "charge"
            ? <span aria-label={t(ledgerColumnKeys[column])}>{formatTimeDuration(column === "worked" ? totals.worked : totals.charge, durationFormat)}</span> : null}</div>)}
        </div>
      </div>
      {delegated.length > 0 && (
        <details className="bo-time-delegated">
          <summary>
            {t("timesheets.delegated")} <span>{delegated.length}</span>
          </summary>
          <small>{t("timesheets.delegated_hint")}</small>
          <ul>
            {delegated.map((entry) => (
              <li key={entry.id}>
                <time>{entry.date}</time>
                <strong>{person(entry.workerId)}</strong>
                <span>{entry.narrative}</span>
                <span>
                  {entry.workedMinutes - nonBillableWork(entry)} / {nonBillableWork(entry)} min
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {removal.dialog}
      {notice && <div className="bo-time-footer" role="status">{notice}</div>}
    </div>
  );
}
