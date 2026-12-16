import { RecordFolders, provisionAfterCreate } from "./record-folders";
import { isLoopbackLegalworkServerUrl } from "@/app/lib/legalwork-server";
import { timePage } from "./time-routes";
import { timeTrackingProfile } from "./time-tracking-profile";
import { TimesheetWorkspace, type InvoiceRegister } from "./timesheet-workspace";
import { formerDeadlineViews, formerTaskViews } from "./native-model";
import { useShowTasksPane } from "../../shell/show-tasks-pane";
import { NativeBacklinks } from "./native-backlinks";
import { RecordProjects } from "./record-projects";
import { addsFollowedMatter, useMatterAddition } from "./matter-addition";
import { RecordShareButton } from "./record-sharing";
import { toast } from "@/components/ui/sonner";
import { RecordCreationProvider } from "./record-creation-context";
import { RecordFilesProvider } from "./record-files";
import { workspaceCalendarRoute } from "../../shell/workspace-routes";
import { requestCalendarItem } from "../calendar/calendar-item-request";
import { Fragment, useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { useBackOfficeLocation, useBackOfficeNavigate, useBackOfficeSearchParams } from "./back-office-navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { folderFields, z } from "@legalwork/types/back-office";
import {
  Archive,
  ArrowDownToLine,
  ArrowUpRight,
  ChevronDown,
  Cloud,
  Database,
  MoreHorizontal,
  Plus,
  RefreshCw,
  X,
} from "lucide-react";
import { Dropdown } from "twenty-ui/components/navigation";
import { Button } from "twenty-ui/primitives/input";
import type {
  BackOfficeModel,
  BackOfficeObject,
  BackOfficeRecord,
  BackOfficeValue,
  BackOfficeView,
} from "@legalwork/types/back-office";
import {
  BackOfficeRecordSchema,
  BackOfficeViewSchema,
  backOfficeHistoryMode,
  backOfficeMajorAmount,
  isOrderedListField,
  defaultBackOfficeValues,
  validateBackOfficeValues,
  isInternalBackOfficeObject,
  BACK_OFFICE_CALENDAR_SCREEN_FIELDS,
  BACK_OFFICE_ITEM_SCREEN_FIELDS,
  backOfficeExternalFields,
  externalOf,
  BACK_OFFICE_PLUMBING_FIELDS,
  BACK_OFFICE_TASK_SCREEN_FIELDS,
} from "@legalwork/types/back-office";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { onSyncPoke } from "@/react-app/kernel/sync-events";
import { calendarClientScope } from "../calendar/calendar-cache";
import { applySavedRecord, backOfficeReadFailure, BackOfficeDirectorySchema, loadBackOfficeDirectory, writeBackOfficeRecord, type BackOfficeDirectory, ModelPreviewSchema } from "./api";
import { allRecordPages, recordsPrefix, RecordSourceContext, useLoadedRecords, useRecord, useRecordPages, type RecordSource } from "./record-pages";
import { RecordPageEnd } from "./record-views";
import { billingErrorText } from "./billing-errors";
import { ObjectIcon, primaryObjectIcons } from "./object-icon";
import { RecordGrid } from "./record-grid";
import { RecordChip, ValueDisplay } from "./record-values";
import { RecordDetail } from "./record-detail";
import { ExternalRecordDetails } from "./external-details";
import { creatableRecordObject } from "./record-creation-values";
import { ModelEditor } from "./model-editor";
import { MovedObjectsNotice } from "./moved-objects-notice";
import { ProjectItemLinks } from "./project-item-links";
import {
  DirectoryDialog,
  DirectoryDialogContainer,
  DirectoryMenu,
  DirectorySelect,
  BackOfficeTheme,
} from "./twenty-controls";
import { t } from "@/i18n";
import { useOrgPolicyStore } from "../connections/org-policy";
import { useLocale } from "@/i18n/use-locale";
import { displayBackOfficeObject, backOfficeObjectLabel } from "./labels";
import "./back-office.css";

const projectsSchema = z.object({
  projects: z.array(z.object({ id: z.string(), name: z.string() })),
});
const pendingChangesSchema = z.object({
  changes: z.array(z.object({
    id: z.string(),
    summary: z.string(),
    error: z.string().nullable(),
    currentRevision: z.number().nullable(),
    comparison: z.array(z.object({
      field: z.string(),
      proposed: z.string(),
      current: z.string().nullable(),
    })),
  })),
});

/** A type's fields as Back Office offers them: never those for sync, the API and the agent only (BACK_OFFICE_PLUMBING_FIELDS). */
const offeredObject = (object: BackOfficeObject): BackOfficeObject => Object.hasOwn(BACK_OFFICE_PLUMBING_FIELDS, object.id)
  ? { ...object, fields: object.fields.filter(field => !BACK_OFFICE_PLUMBING_FIELDS[object.id].includes(field.id)) } : object;
/** A task's or calendar entry's fields its screen and the firm write, in its record panel only when they hold a value. */
const WHEN_SET: Record<string, readonly string[]> = {
  tasks: BACK_OFFICE_TASK_SCREEN_FIELDS,
  calendarEntries: ["provenance", "provenanceSource", "overrideReason", "verified", "timeZone", "reminders", "end"],
};
function withoutEmptyScreenFields(object: BackOfficeObject, record: BackOfficeRecord): BackOfficeObject {
  const empty = (value: BackOfficeValue | undefined) => value == null || value === "" || value === false || (Array.isArray(value) && !value.length);
  const fields = Object.hasOwn(WHEN_SET, object.id) ? WHEN_SET[object.id] : [];
  return { ...object, fields: object.fields.filter(field => !fields.includes(field.id) || !empty(record.values[field.id])) };
}
/** A project's notes and Tabular Reviews: made, archived and restored in their project only. */
const projectItem = (objectId: string) => objectId === "notes" || objectId === "reviews";
/** Tasks, calendar entries, notes and reviews: any member writes them, through their own screens' stores, never shared by hand. */
const memberWritten = (objectId: string) => objectId === "tasks" || objectId === "calendarEntries" || projectItem(objectId);
/** What the Tasks screen, the Calendar or a project writes: shown, not changed in Back Office. */
const screenFields = (objectId: string) =>
  objectId === "tasks" ? [...BACK_OFFICE_TASK_SCREEN_FIELDS] : objectId === "calendarEntries" ? [...BACK_OFFICE_CALENDAR_SCREEN_FIELDS]
    : projectItem(objectId) ? [...BACK_OFFICE_ITEM_SCREEN_FIELDS[objectId]] : undefined;
/** In the table, what another system fills is changed there (its panel tells which records come from it). */
const tableReadOnly = (model: BackOfficeModel, object: BackOfficeObject) =>
  object.external ? [...screenFields(object.id) ?? [], ...backOfficeExternalFields(model, object)] : screenFields(object.id);

/** The time entries of an invoice, a page at a time (Show more). */
function InvoicedEntries({ source, invoice, onOpen }: { source: RecordSource; invoice: BackOfficeRecord; onOpen: (record: BackOfficeRecord) => void }) {
  const entries = useRecordPages(source, { objectId: "timeEntries", filterCriteria: { mode: "all", conditions: [{ fieldId: "invoice", operator: "is", values: [invoice.id] }] }, limit: 20 });
  if (!entries.rows.length && !entries.error) return null;
  return <div className="bo-property">
    <label><ObjectIcon id="timeEntries" size={13} />{t("back_office.timeEntries.plural")}</label>
    <div className="bo-relation-values">
      {entries.rows.map(entry => <RecordChip key={entry.id} record={entry} onOpen={onOpen} />)}
    </div>
    <RecordPageEnd paged={entries} manual />
  </div>;
}

function canEditDirectoryRecord(record: BackOfficeRecord, team: boolean, userId: string) {
  return !team || record.objectId !== "timeEntries" || record.revision === 0 ||
    (record.ownerId === userId && !["Submitted", "Approved", "Invoiced", "Written off"].includes(String(record.values.status)));
}

export function BackOfficePage({ client, embeddedObject, billingSettings, invoiceRegister, active = true, onTitleChange }: {
  client: LegalworkServerClient;
  embeddedObject?: "timeEntries" | "invoices";
  billingSettings?: boolean;
  invoiceRegister?: InvoiceRegister;
  active?: boolean;
  onTitleChange?: (title: string) => void;
}) {
  const locale = useLocale();
  const parentDialogContainer = useContext(DirectoryDialogContainer);
  const [recordPane, setRecordPane] = useState<HTMLDivElement | null>(null);
  const location = useBackOfficeLocation(),
    navigate = useBackOfficeNavigate(),
    cache = useQueryClient();
  const timesheet = billingSettings ? "billing-settings" : embeddedObject ? undefined : timePage(location.pathname);
  const DirectoryTheme = timesheet ? Fragment : BackOfficeTheme;
  const showTask = useShowTasksPane();
  const selected = embeddedObject ?? timesheet ?? location.pathname.split("/")[2] ?? "matters";
  const moreSelected = !timesheet && !primaryObjectIcons.has(selected) && selected !== "data-model";
  const [params, setParams] = useBackOfficeSearchParams();
  const recordParam = params.get("record");
  const archivedParam = params.get("archived") === "true";
  const [detailId, setDetailId] = useState<string | null>(recordParam),
    [error, setError] = useState("");
  // The open record's type, when known (a row or link opened it; from the address, the page's type to begin with).
  const [detailType, setDetailType] = useState<string | undefined>(selected);
  const [draft, setDraft] = useState<BackOfficeRecord | null>(null);
  const [focusNameId, setFocusNameId] = useState<string | null>(null);
  const creations = useRef(new Map<string, Promise<BackOfficeRecord>>());
  const matterAddition = useMatterAddition();
  const [collision, setCollision] = useState<{
    current: BackOfficeRecord; fields: string[]; proposed: Record<string, BackOfficeValue>;
    decide: (useMine: boolean) => void;
  } | null>(null);
  const [viewConflict, setViewConflict] = useState<{ name: string; decide: (mine: boolean) => void } | null>(null);
  const conflictDecision = useRef<((mine: boolean) => void) | undefined>(undefined);
  const [detailWidth, setDetailWidth] = useState(400);
  const [syncDetailsOpen, setSyncDetailsOpen] = useState(false);
  const [discardChange, setDiscardChange] = useState<string | null>(null);
  const [menu, setMenu] = useState(false),
    [more, setMore] = useState(false),
    [archived, setArchived] = useState(archivedParam);
  const changeLinkedRecord = (id: string | null) => {
    if (!recordParam || recordParam === id) return;
    setParams(current => {
      const next = new URLSearchParams(current);
      if (id) next.set("record", id);
      else next.delete("record");
      if (archived) next.set("archived", "true");
      else next.delete("archived");
      return next;
    }, { replace: true });
  };
  const openRecord = (record: BackOfficeRecord) => {
    setDetailId(record.id);
    setDetailType(record.objectId);
    changeLinkedRecord(record.id);
  };
  // A link to the former virtual Tasks table (`@tasks`, a row `task["",<id>]`) opens the Tasks table.
  useEffect(() => {
    if (selected !== "@tasks") return;
    const record = recordParam?.match(/^task\["","([0-9a-f-]{36})"\]$/)?.[1] ?? recordParam;
    navigate("/back-office/tasks" + (record ? "?record=" + encodeURIComponent(record) : ""));
  }, [selected, recordParam]);
  // A link to the former virtual Deadlines table (`@deadlines`, a row `deadline[<project>,<id>]`) opens Deadlines, the calendar entries.
  useEffect(() => {
    if (selected !== "@deadlines") return;
    const record = recordParam?.match(/^deadline\["[^"]*","([^"]+)"\]$/)?.[1] ?? recordParam;
    navigate("/back-office/calendarEntries" + (record ? "?record=" + encodeURIComponent(record) : ""));
  }, [selected, recordParam]);
  const directoryView = timesheet ? "timesheets" : selected;
  const protectedDirectory = Boolean(timesheet || embeddedObject);
  const credential = protectedDirectory ? calendarClientScope(client)[1] : undefined;
  const key = ["back-office", client.baseUrl, "auto", protectedDirectory ? [directoryView, credential] : directoryView];
  const query = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      try {
        // The directory without its records: screens read those by query (record-pages.ts).
        return await loadBackOfficeDirectory(client, timesheet ? undefined : selected);
      } catch (error) {
        signal.throwIfAborted();
        if (!protectedDirectory) throw error;
        const failure = backOfficeReadFailure(error);
        if (timesheet) cache.removeQueries({ queryKey: ["back-office", client.baseUrl, credential, "timesheet"] });
        return failure;
      }
    },
    refetchInterval: active ? 30_000 : false,
  });
  const outcome = query.data;
  const data = outcome && "model" in outcome && (protectedDirectory || !query.isError) ? outcome : undefined;
  const source = useMemo((): RecordSource | undefined => data && { client, directory: data }, [client, data]);
  const known = useLoadedRecords(source);
  // A sync that brought something new: the loaded pages are read again (the directory itself is re-read every 30 seconds).
  const syncCursor = useRef(data?.sync.cursor);
  useEffect(() => {
    if (source && syncCursor.current !== undefined && syncCursor.current !== data?.sync.cursor)
      void cache.invalidateQueries({ queryKey: recordsPrefix(source) }, { cancelRefetch: false });
    syncCursor.current = data?.sync.cursor;
  }, [data?.sync.cursor, source]);

  const directoryError = query.error ?? (outcome && "loadError" in outcome ? outcome.loadError : undefined);
  useEffect(() => () => { conflictDecision.current?.(false); }, [selected, data?.directoryId, data?.permissions.principalKey, data?.permissions.replicaId, data?.permissions.finance, data?.permissions.model]);
  const team = Boolean(data && data.scope !== "local");
  // Forms and pickers: the directory, and the linked ids the loaded pages say this user may not read.
  const creationState = useMemo(() => data && { ...data, restricted: known.restricted, unavailable: known.unavailable }, [data, known.restricted, known.unavailable]);
  // Signed in to a firm that keeps no records of this member: why they stay here.
  const backOfficeSync = useOrgPolicyStore((state) => state.view?.recordSync?.backOffice ?? "on");
  const pendingChanges = useQuery({
    queryKey: [...key, "pending", data?.directoryId, data?.permissions.principalKey, data?.permissions.replicaId, data?.sync.pending, data?.sync.cursor],
    enabled: syncDetailsOpen && team && !!data?.sync.pending,
    queryFn: async () => pendingChangesSchema.parse(await client.backOffice("/sync/pending", { team: true })).changes,
  });
  const projects = useQuery({
    queryKey: ["back-office-projects", client.baseUrl],
    queryFn: async () =>
      projectsSchema.parse(await client.backOffice("/projects")),
  });
  useEffect(
    () =>
      onSyncPoke((poke) => {
        if (poke.policy) {
          setDraft(null);
          setSyncDetailsOpen(false);
          setDiscardChange(null);
          setError("");
        }
      }),
    [],
  );
  useEffect(() => {
    setDraft(null);
    setFocusNameId(null);
    setDetailId(recordParam);
    setDetailType(selected);
    setArchived(archivedParam);
    setError("");
  }, [selected, team, recordParam, archivedParam]);
  const rawObject = data?.model.objects.find(
    (object) =>
      object.id === selected &&
      !object.archived &&
      !isInternalBackOfficeObject(object.id, data?.model),
  );
  const object = useMemo(() => rawObject && offeredObject(displayBackOfficeObject(rawObject)), [rawObject, locale]);
  const tabTitle = selected === "data-model" ? t("back_office.data_model") : object?.plural;
  useEffect(() => {
    if (tabTitle) onTitleChange?.(tabTitle);
  }, [tabTitle, onTitleChange]);
  // In the archive, this computer's own archived records not at the firm yet (first sync).
  const archivedLocal = useQuery({
    queryKey: [...key, "archive", selected, data?.scope, data?.permissions.principalKey, data?.permissions.replicaId, data?.permissions.finance, data?.permissions.model],
    enabled: archived && team && Boolean(object && (data?.firstSync?.unassigned || data?.firstSync?.waiting)),
    queryFn: async () => BackOfficeDirectorySchema.pick({ directoryId: true, localRows: true, localChoices: true })
      .parse(await client.backOffice(`?manifest=1&schema=1&archivedObject=${encodeURIComponent(selected)}&pendingLocalObject=${encodeURIComponent(selected)}`)),
  });
  // Names of linked records: what the loaded pages hold (record-pages.ts).
  const records = known.records;
  const localDirectory = archived ? (archivedLocal.data?.directoryId === data?.directoryId ? archivedLocal.data : undefined) : data;
  const fetchedDetail = useRecord(timesheet || draft?.id === detailId ? undefined : source, detailId, detailType);
  const sharedDetail = [fetchedDetail.data?.records.find(record => record.id === detailId), detailId ? known.rows.get(detailId) : undefined]
    .filter(record => record !== undefined).sort((a, b) => b.revision - a.revision)[0];
  // Wait for the first lookup of this id, but keep the open local panel and its dialogs during background refreshes.
  const pendingDetail = team && !sharedDetail && !fetchedDetail.isLoading && !fetchedDetail.isPlaceholderData
    ? localDirectory?.localRows?.find(record => record.id === detailId) : undefined;
  const detail = timesheet ? undefined : draft && draft.id === detailId ? draft : sharedDetail ?? pendingDetail,
    detailObject = data?.model.objects.find(
      (object) =>
        object.id === detail?.objectId &&
        !isInternalBackOfficeObject(object.id, data?.model),
    );
  const localCopy = Boolean(pendingDetail);
  const hasFolderFields = Boolean(data && detail && detailObject && detail.revision > 0 && !detail.archivedAt &&
    data.model.templateVersion >= 14 && data.directoryId && folderFields(detailObject).length > 0);
  const detailRecords = localCopy ? localDirectory?.localChoices ?? [] : records;
  const billingTarget = detail?.objectId === "matters" ? "matter" : detail?.objectId === "clients" ? "client" : undefined;
  const timeTracking = useQuery(timeTrackingProfile(billingTarget || billingSettings ? client : null));
  const request = (path: string, body: unknown, method = "POST") =>
    client.backOffice(path, { method, body, team });
  // A calendar entry opens in its project's Calendar, in its dialog.
  const openInCalendar = async (id: string) => {
    try {
      const { workspaceId } = z.object({ workspaceId: z.string() }).parse(await client.backOffice(`/calendar-entries/${encodeURIComponent(id)}/project`, { team }));
      requestCalendarItem(workspaceId, id);
      navigate(workspaceCalendarRoute(workspaceId));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const refresh = async () => {
    await cache.invalidateQueries({
      queryKey: ["back-office", client.baseUrl],
    });
  };
  const newForFiling = useRef(new Set<string>());
  const [filingReview, setFilingReview] = useState<{ recordId: string; fieldId: string }>();
  useEffect(() => {
    newForFiling.current.clear();
    setFilingReview(undefined);
  }, [data?.directoryId, data?.permissions.userId]);
  const fileCreated = async (record: BackOfficeRecord) => {
    if (!data || !newForFiling.current.delete(record.id)) return;
    const complete = await provisionAfterCreate(client, data, record, fieldId => setFilingReview({ recordId: record.id, fieldId }), cache);
    if (!complete) {
      newForFiling.current.add(record.id);
      return;
    }
    void cache.invalidateQueries({ queryKey: ["back-office", client.baseUrl, "folder-fields"] });
    void cache.invalidateQueries({ queryKey: ["storage-children"] });
  };
  const createRow = (record: BackOfficeRecord) => {
    const existing = creations.current.get(record.id);
    if (existing) return existing;
    if (!data) throw new Error(t("back_office.create.unavailable"));
    const pending = writeBackOfficeRecord(client, data, {
      id: record.id, create: true, objectId: record.objectId, revision: 0, values: record.values,
    }).then(async response => {
      const { record: saved } = z.object({ record: BackOfficeRecordSchema }).parse(response);
      // The draft stays until the pages are read again, which bring the new record.
      await (await applySavedRecord(cache, client.baseUrl, data, saved)).read;
      setDraft(current => current?.id === saved.id ? null : current);
      newForFiling.current.add(saved.id);
      void fileCreated(saved);
      return saved;
    }).finally(() => creations.current.delete(record.id));
    creations.current.set(record.id, pending);
    return pending;
  };
  const save = async (
    record: BackOfficeRecord,
    values: Record<string, BackOfficeValue>,
    archived?: boolean,
    filing: "automatic" | "manual" = "automatic",
  ) => {
    if (!data) return;
    if (!canEditDirectoryRecord(record, team, data.permissions.userId)) throw new Error(t("back_office.update_failed"));
    const localCopy = localDirectory?.localRows?.some(row => row.id === record.id) && !known.rows.has(record.id);
    let base = record;
    if (record.revision === 0) {
      const creating = creations.current.get(record.id);
      const saved = creating ? await creating : known.rows.get(record.id);
      if (saved) base = saved;
      else {
        const next = { ...(draft?.id === record.id ? draft : record), values: { ...(draft?.id === record.id ? draft.values : record.values), ...values } };
        setDraft(next);
        const definition = data.model.objects.find(item => item.id === record.objectId);
        if (!definition) return;
        validateBackOfficeValues(definition, next.values);
        await createRow(next);
        return;
      }
    }
    if (addsFollowedMatter(base, values.matters) && !await matterAddition.confirm()) { void refresh(); return; }
    for (;;) {
      const expectedValues = Object.fromEntries(Object.keys(values).map(id => [id, base.values[id] ?? null]));
      try {
        const result = z.object({ record: BackOfficeRecordSchema, localCopy: z.boolean().optional() }).parse(await writeBackOfficeRecord(client, data, {
          id: record.id, objectId: record.objectId, revision: base.revision, values, archived, expectedValues, localCopy,
        }));
        await applySavedRecord(cache, client.baseUrl, data, result.record, result.localCopy);
        // The folder picker still needs confirmation, even for a matter just created here.
        if (filing === "manual") newForFiling.current.delete(record.id);
        else if (!result.localCopy && ("clients" in values || "name" in values)) void fileCreated(result.record);
        return;
      } catch (error) {
        if (!(error instanceof LegalworkServerError) || error.code !== "back_office_field_conflict") throw error;
        const conflict = z.object({ record: BackOfficeRecordSchema, fields: z.array(z.string()) }).parse(error.details);
        const mine = await new Promise<boolean>(resolve => {
          conflictDecision.current?.(false);
          const decide = (apply: boolean) => { conflictDecision.current = undefined; setCollision(null); resolve(apply); };
          conflictDecision.current = decide;
          setCollision({ current: conflict.record, fields: conflict.fields, proposed: values, decide });
        });
        if (!mine) { void refresh(); return; }
        base = conflict.record;
      }
    }
  };
  const beginCreate = (values: Record<string, BackOfficeValue> = {}) => {
    if (!object || !data || !creatableRecordObject(data, object.id)) return;
    setError("");
    const now = new Date().toISOString();
    const newRecord = BackOfficeRecordSchema.parse({
      id: crypto.randomUUID(),
      objectId: object.id,
      values: { ...defaultBackOfficeValues(object), name: t("back_office.untitled"), ...values },
      revision: 0,
      schemaRevision: data.model.revision,
      ownerId: data.permissions.userId,
      access: "org",
      members: [],
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    });
    setDraft(newRecord);
    setDetailId(newRecord.id);
    setFocusNameId(newRecord.id);
    setArchived(false);
    try { validateBackOfficeValues(object, newRecord.values); } catch { return; }
    void createRow(newRecord).catch(error => toast.error(error instanceof Error ? error.message : t("back_office.create.failed")));

  };
  const saveView = async (view: BackOfficeView, expected: BackOfficeView | null) => {
    let base = expected, candidate = view;
    for (let attempt = 0; ; attempt++) {
      try {
        const result = z.object({ view: BackOfficeViewSchema }).parse(await request("/views", { ...candidate, expected: base }));
        await refresh();
        return result.view;
      } catch (reason) {
        if (!(reason instanceof LegalworkServerError) || reason.code !== "back_office_view_conflict" || !base || attempt >= 3) throw reason;
        const state = BackOfficeDirectorySchema.pick({ directoryId: true, permissions: true, views: true }).parse(await client.backOffice("?schema=1"));
        if (!data || state.directoryId !== data.directoryId || state.permissions.userId !== data.permissions.userId ||
            state.permissions.principalKey !== data.permissions.principalKey || !state.permissions.edit)
          throw new Error(t("back_office.write.account_unavailable"));
        const latest = state.views.find(item => item.id === view.id && !item.archived);
        if (!latest) throw reason;
        const original = base;
        const edits = Object.entries(candidate).filter(([key, value]) => JSON.stringify(Reflect.get(original, key)) !== JSON.stringify(value));
        const overlaps = edits.some(([key, value]) => JSON.stringify(Reflect.get(latest, key)) !== JSON.stringify(Reflect.get(original, key)) &&
          JSON.stringify(Reflect.get(latest, key)) !== JSON.stringify(value));
        if (overlaps) {
          const mine = await new Promise<boolean>(resolve => {
            conflictDecision.current?.(false);
            const decide = (keep: boolean) => { conflictDecision.current = undefined; setViewConflict(null); resolve(keep); };
            conflictDecision.current = decide;
            setViewConflict({ name: latest.name, decide });
          });
          if (!mine) { await refresh(); return latest; }
        }
        base = latest;
        candidate = BackOfficeViewSchema.parse({ ...latest, ...Object.fromEntries(edits) });
      }
    }
  };
  // The views saved on the former virtual Tasks and Deadlines tables, in this browser, become views of their types once.
  useEffect(() => {
    if ((object?.id !== "tasks" && object?.id !== "calendarEntries") || !data?.permissions.edit) return;
    const key = JSON.stringify(["native-views", client.baseUrl, data.directoryId, data.permissions.userId, object.id === "tasks" ? "task" : "deadline"]);
    const stored = localStorage.getItem(key);
    if (!stored) return;
    const views = (object.id === "tasks" ? formerTaskViews : formerDeadlineViews)(stored).filter(view => !data.views.some(item => item.id === view.id));
    void Promise.all(views.map(view => saveView(view, null))).then(() => localStorage.removeItem(key), () => undefined);
  }, [object?.id, data?.directoryId, data?.permissions.userId]);
  const [exporting, setExporting] = useState(false);
  // Every record of the type, page after page (and the archived ones when the archive is shown), as before.
  const exportCsv = async () => {
    if (!object || !source || exporting) return;
    setMore(false);
    setExporting(true);
    let records: BackOfficeRecord[];
    try {
      records = [...(await allRecordPages(source, { objectId: object.id })).records,
        ...archived ? (await allRecordPages(source, { objectId: object.id, archived: true })).records : []];
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("back_office.load_failed"));
      return;
    } finally { setExporting(false); }
    const columns = object.fields.filter(
      (field) => field.visibility !== "finance" || data?.permissions.finance,
    );
    const escape = (value: unknown) =>
      '"' + String(value ?? "").replaceAll('"', '""') + '"';
    const text = [
      columns
        .map((field) => field.label)
        .map(escape)
        .join(","),
      ...records
        .map((record) =>
          columns
            .map((field) => {
              const value = record.values[field.id];
              if (isOrderedListField(field.type) && Array.isArray(value)) return escape(JSON.stringify(value));
              return escape(
                Array.isArray(value)
                  ? value
                      .map((item) =>
                        typeof item === "string" ? item : "name" in item ? item.name : item.label,
                      )
                      .join("|")
                  : typeof value === "object" && value !== null
                    ? backOfficeMajorAmount(value)
                    : value,
              );
            })
            .join(","),
        ),
    ].join("\r\n");
    const url = URL.createObjectURL(
        new Blob([text], { type: "text/csv;charset=utf-8" }),
      ),
      anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = object.id + ".csv";
    anchor.click();
    URL.revokeObjectURL(url);
  };
  const show = (id: string) => {
    navigate("/back-office/" + id);
    setMenu(false);
  };
  const tabName = (id: string) => {
    const object = data?.model.objects.find((object) => object.id === id);
    return object
      ? displayBackOfficeObject(object).plural
      : backOfficeObjectLabel(id);
  };
  const directoryStyle: CSSProperties & { "--bo-detail-width": string } = {
    "--bo-detail-width": `${detailWidth}px`,
  };
  if (billingSettings && timeTracking.isLoading) return <p role="status">{t("timesheets.loading")}</p>;
  if (billingSettings && timeTracking.data?.enabled === false) return <div className="space-y-3 p-4 text-sm">
    <p>{t("timeWorkspace.trackingOff")}</p>
    <Link className="underline" to="/settings/time-tracking">{t("timesheets.ai_settings")}</Link>
  </div>;
  return (
    <DirectoryTheme>
      <DirectoryDialogContainer.Provider value={embeddedObject ? recordPane : parentDialogContainer}>
      <RecordSourceContext.Provider value={source}>
      <RecordCreationProvider client={client} state={creationState}>
      <RecordFilesProvider
        key={data?.scope}
        records={draft ? [...records, draft] : records}
        client={client}
        projects={projects.data?.projects ?? []}
      >
        <div
          ref={embeddedObject ? setRecordPane : undefined}
          className={billingSettings ? "flex w-full min-w-0 max-w-3xl flex-col" : timesheet ? "relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden" : `bo ${detail ? "bo-has-detail" : ""}`}
          style={directoryStyle}
        >
          {!timesheet && !embeddedObject && <nav className="bo-tabs" aria-label="Back Office">
            {Array.from(primaryObjectIcons.keys(), id => (
              <Button
                key={id}
                size="sm"
                variant={selected === id ? "soft" : "ghost"}
                onClick={() => show(id)}
                startIcon={<ObjectIcon id={id} size={16} />}
                aria-current={selected === id ? "page" : undefined}
              >
                {tabName(id)}
              </Button>
            ))}
            <DirectoryMenu
              open={menu}
              onOpenChange={setMenu}
              trigger={
                <Button
                  size="sm"
                  variant="ghost"
                  aria-pressed={moreSelected}
                  endIcon={<ChevronDown size={13} />}
                >
                  {moreSelected
                    ? (object?.plural ?? t("back_office.more"))
                    : t("back_office.more")}
                </Button>
              }
            >
              {data?.model.objects
                .filter(
                  (object) =>
                    !object.archived &&
                    !isInternalBackOfficeObject(object.id, data?.model) &&
                    !primaryObjectIcons.has(object.id),
                )
                .map((object) => (
                  <Dropdown.ActionItem
                    key={object.id}
                    onClick={() => show(object.id)}
                    startIcon={<ObjectIcon id={object.id} size={14} />}
                  >
                    {displayBackOfficeObject(object).plural}
                  </Dropdown.ActionItem>
                ))}
            </DirectoryMenu>
            <Button
              size="sm"
              variant={selected === "data-model" ? "soft" : "ghost"}
              onClick={() => show("data-model")}
              startIcon={<Database size={16} />}
            >
              {t("back_office.data_model")}
            </Button>
          </nav>}
          {!timesheet && !embeddedObject && <MovedObjectsNotice moves={data?.movedObjects} onSeen={() => void client.backOffice("/moved-objects/seen", { method: "POST", body: {} }).then(refresh)} />}
          {!data && (
            <div className="bo-loading">
              {directoryError ? (
                <>
                  <strong>{directoryError.message}</strong>
                  {protectedDirectory && <Button size="sm" variant="ghost" disabled={query.isFetching} onClick={() => void query.refetch()}>
                    {t("timesheets.retry")}
                  </Button>}
                </>
              ) : (
                <>
                  <RefreshCw size={18} className="animate-spin" />
                  {timesheet ? t("timesheets.loading") : t("back_office.loading")}
                </>
              )}
            </div>
          )}
          {data && timesheet && <TimesheetWorkspace key={[client.baseUrl,credential,data.scope,data.directoryId,data.captureProfileId,data.permissions.userId,data.permissions.model,data.permissions.principalKey,data.permissions.replicaId,data.permissions.finance,data.permissions.edit].join(":")}
            onSaveView={saveView} client={client} directory={data} page={timesheet}
            directoryRefresh={directoryError ? { error: directoryError, fetching: query.isFetching, retry: () => void query.refetch() } : undefined}
            renderRecords={(objectId, invoiceRegister) => <BackOfficePage key={objectId} client={client} embeddedObject={objectId} invoiceRegister={invoiceRegister} />}/>}
          {data && selected === "data-model" && (
            <ModelEditor
              client={client}
              team={team}
              onRuleChanged={refresh}
              model={data.model}
              orderedListFields={data.orderedListFields === true}
              editable={data.permissions.model}
              onPreview={async (model) =>
                ModelPreviewSchema.parse(
                  await request("/model/preview", {
                    model,
                    revision: model.revision,
                  }),
                )
              }
              onSave={async (model) => {
                await request(
                  "/model",
                  { model, revision: model.revision },
                  "PUT",
                );
                await refresh();
              }}
              onRecords={show}
            />
          )}
          {data && object && !timesheet && (
            <>
              {!invoiceRegister && <header className="bo-object-header">
                <h1>
                  <ObjectIcon id={object.id} size={16} />
                  {object.plural}
                </h1>
                <div className="bo-object-actions">
                  {/* A project's record comes with its project, a calendar entry is made in the project's Calendar, a note or review in its project. */}
                  {/* Records from another system are added there: no Create (the empty table says so). */}
                  {object.id !== "projects" && object.id !== "calendarEntries" && !projectItem(object.id) && !object.external && <Button
                    size="sm"
                    variant="solid"
                    color="accent"
                    startIcon={<Plus size={14} />}
                    onClick={() => void beginCreate()}
                    disabled={!data.permissions.edit && object.id !== "tasks"}
                  >
                    {embeddedObject === "invoices" ? t("timesheets.invoice_record_add") : t("welcome.project_create")}
                  </Button>}
                  <DirectoryMenu
                    open={more}
                    onOpenChange={setMore}
                    trigger={
                      <Button
                        size="sm"
                        aria-label={t("integrations.more_actions")}
                        startIcon={<MoreHorizontal size={16} />}
                      />
                    }
                  >
                    <Dropdown.ActionItem
                      onClick={() => void exportCsv()}
                      disabled={exporting}
                      startIcon={<ArrowDownToLine size={14} />}
                    >
                      {t("review.export")}
                    </Dropdown.ActionItem>
                    {team && (
                      <Dropdown.ActionItem startIcon={<Cloud size={14} />} onClick={() => {
                        setError("");
                        setSyncDetailsOpen(true);
                      }}>
                        {t("back_office.team_sync")}
                      </Dropdown.ActionItem>
                    )}
                    <Dropdown.Separator />
                    <Dropdown.ActionItem
                      onClick={() => setArchived(!archived)}
                      startIcon={<Archive size={14} />}
                    >
                      {archived ? t("back_office.show_active") : t("back_office.show_archive")}
                    </Dropdown.ActionItem>
                    <Dropdown.ActionItem
                      onClick={() => show("data-model")}
                      startIcon={<Database size={14} />}
                    >
                      {t("back_office.edit_model")}
                    </Dropdown.ActionItem>
                  </DirectoryMenu>
                </div>
              </header>}
              {!team && backOfficeSync !== "on" && <p className="bo-muted">{t(backOfficeSync === "off" ? "back_office.sync_off" : "back_office.needs_subscription")}</p>}
              <RecordGrid
                key={JSON.stringify([object.id, client.baseUrl, data.directoryId, data.permissions.userId, data.permissions.principalKey, team])}
                source={source}
                columnScope={JSON.stringify([client.baseUrl, data.scope, data.directoryId, data.permissions.userId, data.permissions.principalKey])}
                object={object}
                records={records}
                draft={draft} localChoices={localDirectory?.localChoices}
                localRows={team ? localDirectory?.localRows : undefined}
                views={data.views}
                editable={data.permissions.edit || memberWritten(object.id)}
                readOnlyFields={tableReadOnly(data.model, object)}
                canEditRecord={record => canEditDirectoryRecord(record, team, data.permissions.userId)}
                finance={data.permissions.finance}
                userId={data.permissions.userId}
                onSave={save}
                onOpen={openRecord}
                // A project's record comes and goes with its project: New project and the project list.
                // Records from another system are added there.
                onCreate={object.id === "projects" || object.id === "calendarEntries" || projectItem(object.id) || object.external ? undefined : (values) => void beginCreate(values)}
                emptyHint={object.id === "calendarEntries" ? { text: t("back_office.deadlines_empty"), action: t("back_office.open_calendar"), onAction: () => navigate("/calendar") }
                  : object.external ? { text: t("back_office.external.empty", { plural: object.plural, system: object.external.system }) } : undefined}
                onSaveView={saveView}
                archived={archived}
                onArchivedChange={setArchived}

              />
            </>
          )}
          {viewConflict && <DirectoryDialog title={t("back_office.conflict.title")} onClose={() => viewConflict.decide(false)}>
            <p>{t("back_office.conflict.view", { name: viewConflict.name })}</p>
            <div className="bo-modal-footer">
              <Button size="sm" onClick={() => viewConflict.decide(false)}>{t("back_office.conflict.keep")}</Button>
              <Button size="sm" variant="solid" onClick={() => viewConflict.decide(true)}>{t("back_office.conflict.apply")}</Button>
            </div>
          </DirectoryDialog>}
          {matterAddition.dialog}
          {collision && data && (
            <DirectoryDialog title={t("back_office.conflict.title")} onClose={() => collision.decide(false)}>
              <div className="bo-form">
                {collision.fields.map(id => {
                  const field = data.model.objects.find(o => o.id === collision.current.objectId)?.fields.find(f => f.id === id);
                  if (!field) return null;
                  const display = (value: BackOfficeValue | undefined) => value == null || value === "" ? "∅" :
                    <ValueDisplay objectId={collision.current.objectId} field={field} value={value} records={records} onOpen={openRecord} />;
                  return <section key={id}><strong>{field.label}</strong><dl>
                    <dt>{t("back_office.conflict.saved")}</dt><dd>{display(collision.current.values[id])}</dd>
                    <dt>{t("back_office.conflict.yours")}</dt><dd>{display(collision.proposed[id])}</dd>
                  </dl></section>;
                })}
                <div className="bo-modal-footer">
                  <Button size="sm" onClick={() => collision.decide(false)}>{t("back_office.conflict.keep")}</Button>
                  <Button size="sm" variant="solid" onClick={() => collision.decide(true)}>{t("back_office.conflict.apply")}</Button>
                </div>
              </div>
            </DirectoryDialog>
          )}
          {detailId && !detail && billingErrorText(fetchedDetail.error) && <p role="alert" className="bo-error">{billingErrorText(fetchedDetail.error)}</p>}
          {data && detail && detailObject && (
            <RecordDetail
              client={client}
              team={team}
              historyAccessKey={`${data.permissions.principalKey ?? data.permissions.userId}:${data.permissions.replicaId ?? "local"}:${data.permissions.model}:${data.permissions.finance}`}
              historyMode={backOfficeHistoryMode(data.model, detail.objectId)}
              key={detail.id}
              record={detail}
              focusName={focusNameId === detail.id}
              width={detailWidth}
              onWidthChange={setDetailWidth}
              object={withoutEmptyScreenFields(offeredObject(displayBackOfficeObject(detailObject)), detail)}
              records={detailRecords}
              editable={(data.permissions.edit || memberWritten(detail.objectId)) && canEditDirectoryRecord(detail, team, data.permissions.userId)}
              readOnlyFields={screenFields(detail.objectId)}
              source={detailObject.external && externalOf(detailObject, detail) ? { system: detailObject.external.system, fields: backOfficeExternalFields(data.model, detailObject) } : undefined}
              onReviewLocal={pendingDetail ? () => { setError(""); setSyncDetailsOpen(true); } : undefined}
              finance={data.permissions.finance}
              userId={data.permissions.userId}
              onClose={() => { setDetailId(null); setDraft(null); setFocusNameId(null); changeLinkedRecord(null); }}
              onSave={save}
              onOpen={openRecord}
              // Tasks and other project-managed records can share links without editing their audience.
              share={hasFolderFields || (!pendingDetail && detail.revision > 0 && !memberWritten(detail.objectId)) ?
                <RecordShareButton key={JSON.stringify([data.directoryId, data.permissions.userId, localCopy])} client={client} team={team} record={detail} object={displayBackOfficeObject(detailObject)}
                  model={data.model} userId={data.permissions.userId} directoryId={data.directoryId ?? undefined} localCopy={localCopy} foldersOnly={localCopy || memberWritten(detail.objectId) || (!team && hasFolderFields)} /> : undefined}
            >
              {detail.revision > 0 && !detail.archivedAt && <>
                {hasFolderFields && data.directoryId && <RecordFolders key={localCopy ? "pending" : "active"} localCopy={localCopy} client={client} object={detailObject} record={detail}
                  directoryId={data.directoryId} userId={data.permissions.userId} editable={canEditDirectoryRecord(detail,team,data.permissions.userId)}
                  records={detailRecords}
                  reviewField={filingReview?.recordId === detail.id ? filingReview.fieldId : undefined}
                  onReviewed={() => setFilingReview(undefined)}
                  linkClient={detail.objectId === "matters" && data.permissions.edit &&
                    !(detailObject.external && externalOf(detailObject, detail) && backOfficeExternalFields(data.model, detailObject).includes("clients"))
                    ? clients => save(detail, { clients }, undefined, "manual") : undefined} />}
                {["matters", "clients"].includes(detail.objectId) && <RecordProjects client={client} state={data} record={detail} localCopy={localCopy} saveProject={save} confirmMatter={matterAddition.confirm} />}
                {detail.objectId !== "matters" && !memberWritten(detail.objectId) &&
                  <NativeBacklinks client={client} state={data} record={detail} localCopy={localCopy} onOpen={openRecord} />}
              </>}
              {detailObject.external && externalOf(detailObject, detail) && !pendingDetail && <ExternalRecordDetails client={client} team={team} record={detail} source={detailObject.external} />}
              {detail.objectId === "invoices" && !pendingDetail && source && <InvoicedEntries source={source} invoice={detail} onOpen={openRecord} />}
              {!pendingDetail && detail.revision > 0 && !detail.archivedAt && <>
                {timeTracking.data?.enabled !== false && billingTarget && data.directoryId && (
                  // Two inline links: keep them apart ("Reviewer and billing rules" / "Billing guidelines").
                  <div className="flex flex-wrap gap-x-4 gap-y-1"><Link className="bo-time-secondary" to={"/settings/billing?" + new URLSearchParams({
                    [billingTarget]: detail.id,
                    directory: data.directoryId,
                  })}>{t("timesheets.review_rules")}</Link>
                  {isLoopbackLegalworkServerUrl(client.baseUrl) && <Link className="bo-time-secondary" to={"/settings/billing?" + new URLSearchParams({
                    tab: "guidelines",
                    [billingTarget]: detail.id,
                    directory: data.directoryId,
                  })}>{t("timeWorkspace.guidelines")}</Link>}</div>
                )}
                {detail.objectId === "projects" && <RecordProjects client={client} state={data} record={detail} />}
                {detail.objectId === "tasks" ? <div className="bo-native-links">
                  <Button size="sm" variant="ghost" startIcon={<ArrowUpRight size={14} />} onClick={() => showTask(detail.id)}>{t("back_office.open_task")}</Button>
                </div> : detail.objectId === "calendarEntries" ? <div className="bo-native-links">
                  <Button size="sm" variant="ghost" startIcon={<ArrowUpRight size={14} />} onClick={() => void openInCalendar(detail.id)}>{t("back_office.open_in_calendar")}</Button>
                </div> : projectItem(detail.objectId) ? <ProjectItemLinks client={client} team={team} record={detail} /> : null}
              </>}
            </RecordDetail>
          )}
          {syncDetailsOpen && data && team && (
            <DirectoryDialog title={t("back_office.team_sync")} onClose={() => { setSyncDetailsOpen(false); setError(""); }}>
              <div className="bo-form">
                {data.firstSync && data.firstSync.unassigned > 0 && data.permissions.edit && (
                  <div className="bo-sync-assignment">
                    <p>{t("back_office.assign_local", { count: data.firstSync.unassigned, firm: data.firstSync.firm })}</p>
                    <Button size="sm" onClick={() => void request("/sync/assign-local", {
                      directoryId: data.directoryId, selection: data.firstSync?.selection,
                    }).then(refresh).catch(err => setError(err.message))}>{t("back_office.share_with", { firm: data.firstSync.firm })}</Button>
                  </div>
                )}
                {!!data.firstSync?.waiting && <p>{t("back_office.first_sync_waiting", { count: data.firstSync.waiting, firm: data.firstSync.firm })}</p>}
                {error && <p role="alert">{error}</p>}
                {data.sync.error && <div>
                  <p>{t("back_office.sync_retry_hint")}</p>
                </div>}
                {!data.sync.error && !data.sync.pending && !data.firstSync?.unassigned && !data.firstSync?.waiting &&
                  <p>{t("back_office.sync_current")}</p>}
                {pendingChanges.isError && !!data.sync.pending && <p role="alert">{t("back_office.sync_retry_hint")}</p>}
                {(data.sync.pending ? pendingChanges.data ?? [] : []).map((change) => (
                  <div key={change.id} className="bo-pending-change">
                    <strong>{change.summary}</strong>
                    <p className="bo-muted">
                      {change.error ?? t("back_office.waiting_sync")}
                    </p>
                    <dl className="bo-conflict-comparison">
                      {change.comparison.map((item) => (
                        <div key={item.field}>
                          <dt>{item.field}</dt>
                          <dd>
                            <span className="bo-muted">
                              {t("back_office.sync_team_value", { value: item.current ?? t("back_office.offline_value") })}
                            </span>
                            <br />
                            {t("back_office.sync_your_value", { value: item.proposed })}
                          </dd>
                        </div>
                      ))}
                    </dl>
                    {change.error && change.currentRevision !== null && (
                      <Button
                        size="sm"
                        variant="solid"
                        color="accent"
                        onClick={() =>
                          void request("/sync/resolve", {
                            id: change.id,
                            revision: change.currentRevision,
                          })
                            .then(() => {
                              setSyncDetailsOpen(false);
                              return refresh();
                            })
                            .catch((error) => setError(error.message))
                        }
                      >
                        {t("back_office.apply_changes")}
                      </Button>
                    )}
                    {change.error && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setDiscardChange(change.id)}
                      >
                        {t("back_office.discard_queued")}
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </DirectoryDialog>
          )}
          {discardChange && (
            <DirectoryDialog
              title={t("back_office.discard_title")}
              onClose={() => setDiscardChange(null)}
            >
              <div className="bo-form">
                <p>
                  {t("back_office.discard_hint")}
                </p>
                <div className="bo-modal-footer">
                  <Button size="sm" onClick={() => setDiscardChange(null)}>
                    {t("back_office.files.cancel")}
                  </Button>
                  <Button
                    size="sm"
                    variant="solid"
                    color="danger"
                    onClick={() =>
                      void request("/sync/discard", { id: discardChange })
                        .then(() => {
                          setDiscardChange(null);
                          setSyncDetailsOpen(false);
                          return refresh();
                        })
                        .catch((error) => setError(error.message))
                    }
                  >
                    {t("back_office.discard")}
                  </Button>
                </div>
              </div>
            </DirectoryDialog>
          )}

        </div>
      </RecordFilesProvider>
      </RecordCreationProvider>
      </RecordSourceContext.Provider>
      </DirectoryDialogContainer.Provider>
    </DirectoryTheme>
  );
}
