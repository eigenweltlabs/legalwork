import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { strings } from "../i18n";
import type { AppRecord, CalendarEntry, CalendarRange, ListOptions, ObjectDef, Project, ProjectDetails, Task, TaskListOptions } from "../types";
import { useAppContext } from "./context";
import { knownLookup } from "./db";
import { AppError } from "./errors";
import { applyList } from "./query";
import { type Snapshot, indexOf, store, taskFilter } from "./store";
import { reportUsage } from "../issues";
import { type WireRecord, toAppRecord, toObjectDef } from "./wire";

const EMPTY: AppRecord[] = [];
const NO_TASKS: Task[] = [];
const NO_ENTRIES: CalendarEntry[] = [];
const NO_PROJECTS: Project[] = [];
const NOTHING: Snapshot<WireRecord | null> = { data: undefined, error: null };
const subscribeToNothing = () => () => undefined;
const nothing = () => NOTHING;
const swallow = () => undefined;

function sameRecords(left: AppRecord[], right: AppRecord[]): boolean {
  return left.length === right.length && left.every((record, index) => record === right[index]);
}

/** A filter given as an object is the same filter while it reads the same; a function only while it is the same function. */
function identityOf(value: unknown): unknown {
  return typeof value === "function" || value === undefined ? value : JSON.stringify(value);
}

/**
 * Live list of an object's records. The array is the same object from one
 * render to the next until the records it holds change, so it is safe as an
 * effect dependency even when `options` is written inline.
 */
export function useRecords(objectId: string, options: ListOptions = {}): { records: AppRecord[]; loading: boolean; error: AppError | null; reload(): void } {
  const { where, search, sort, limit } = options;
  const resource = store.list(objectId, options.archived === true);
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot, resource.getSnapshot);
  // Sorting and searching read the model and the locale when they are there.
  const model = useSyncExternalStore(store.schema.subscribe, store.schema.getSnapshot, store.schema.getSnapshot).data;
  const { locale } = useAppContext();
  const previous = useRef(EMPTY);
  const whereKey = identityOf(where), sortKey = identityOf(sort);
  const result = useMemo((): { records: AppRecord[]; error: AppError | null } => {
    if (!snapshot.data) return { records: EMPTY, error: null };
    try {
      const records = applyList(snapshot.data.map(toAppRecord), { where, search, sort, limit }, knownLookup(objectId));
      if (!sameRecords(previous.current, records)) previous.current = records;
      return { records: previous.current, error: null };
    } catch (error) {
      // A filter the kit cannot read is the app's mistake, not a missing record.
      const message = error instanceof Error ? error.message : String(error);
      reportUsage("kit_filter", `useRecords("${objectId}"): ${message}`);
      return { records: EMPTY, error: new AppError("bad_request", message) };
    }
    // `where` and `sort` are compared by what they say, not by which object says it.
  }, [snapshot.data, whereKey, search, sortKey, limit, objectId, model, locale]);
  const reload = useCallback(() => {
    resource.load().catch(swallow);
  }, [resource]);
  return {
    records: result.records,
    loading: snapshot.data === undefined && !snapshot.error,
    error: snapshot.error ?? result.error,
    reload,
  };
}

/** One live record; null while loading, for a null id, and when it does not exist. */
export function useRecord(objectId: string, id: string | null | undefined): { record: AppRecord | null; loading: boolean; error: AppError | null; reload(): void } {
  // Read through the object's list: a hundred names on screen are one read, not a hundred.
  const list = store.list(objectId, false);
  const listed = useSyncExternalStore(id ? list.subscribe : subscribeToNothing, list.getSnapshot, list.getSnapshot);
  const found = id && listed.data ? indexOf(listed.data).get(id) : undefined;
  // What the list does not hold may be archived, so it is asked for by itself.
  const single = id && listed.data && !found ? store.single(objectId, id) : null;
  const alone = useSyncExternalStore(single?.subscribe ?? subscribeToNothing, single?.getSnapshot ?? nothing, single?.getSnapshot ?? nothing);
  const wire = found ?? alone.data ?? null;
  const reload = useCallback(() => {
    list.load().catch(swallow);
    single?.load().catch(swallow);
  }, [list, single]);
  const error = listed.error ?? alone.error;
  return {
    record: id && wire ? toAppRecord(wire) : null,
    loading: Boolean(id) && !wire && !error && (listed.data === undefined || (single !== null && alone.data === undefined)),
    error: id ? error : null,
    reload,
  };
}

/** The object's definition in the firm's model, as it is now. */
export function useObject(objectId: string): { object: ObjectDef | null; loading: boolean; error: AppError | null } {
  const snapshot = useSyncExternalStore(store.schema.subscribe, store.schema.getSnapshot, store.schema.getSnapshot);
  const wire = snapshot.data?.objects.find((candidate) => candidate.id === objectId);
  const missing = useMemo(() => new AppError("scope", strings().noAccess(objectId)), [objectId]);
  return {
    object: wire ? toObjectDef(wire) : null,
    loading: snapshot.data === undefined && !snapshot.error,
    error: snapshot.error ?? (snapshot.data && !wire ? missing : null),
  };
}

/** Live list of the member's tasks: all of them, a project's with `projectId`, of some statuses with `status`. */
export function useTasks(options: TaskListOptions = {}): { tasks: Task[]; loading: boolean; error: AppError | null; reload(): void } {
  const statusKey = identityOf(options.status);
  // The same filter gives the same list, however the options object was written.
  const resource = useMemo(() => store.tasks(taskFilter(options)), [options.projectId, statusKey]);
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot, resource.getSnapshot);
  const reload = useCallback(() => {
    resource.load().catch(swallow);
  }, [resource]);
  return { tasks: snapshot.data ?? NO_TASKS, loading: snapshot.data === undefined && !snapshot.error, error: snapshot.error, reload };
}

/**
 * Live list of what a calendar holds from `from` up to, not including, `to`
 * (days as YYYY-MM-DD, a year at most): entries, deadlines and due tasks.
 */
export function useCalendar(range: CalendarRange): { entries: CalendarEntry[]; loading: boolean; error: AppError | null; reload(): void } {
  const resource = useMemo(
    () => store.calendar({ from: range.from, to: range.to, ...(range.scope ? { scope: range.scope } : {}), ...(range.projectId ? { projectId: range.projectId } : {}) }),
    [range.from, range.to, range.scope, range.projectId],
  );
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot, resource.getSnapshot);
  const reload = useCallback(() => {
    resource.load().catch(swallow);
  }, [resource]);
  return { entries: snapshot.data ?? NO_ENTRIES, loading: snapshot.data === undefined && !snapshot.error, error: snapshot.error, reload };
}

/** Live list of the member's projects, for letting them choose one. */
export function useProjects(): { projects: Project[]; loading: boolean; error: AppError | null } {
  const snapshot = useSyncExternalStore(store.projects.subscribe, store.projects.getSnapshot, store.projects.getSnapshot);
  return { projects: snapshot.data ?? NO_PROJECTS, loading: snapshot.data === undefined && !snapshot.error, error: snapshot.error };
}

/** The project the app is open in, with what the member filled in about it; null on a page of its own. Live. */
export function useProject(): { project: ProjectDetails | null; loading: boolean; error: AppError | null } {
  const snapshot = useSyncExternalStore(store.project.subscribe, store.project.getSnapshot, store.project.getSnapshot);
  return { project: snapshot.data ?? null, loading: snapshot.data === undefined && !snapshot.error, error: snapshot.error };
}

/**
 * The records of an object that the project of the app's tab is assigned to:
 * its matter with "matters", its client with "clients". Empty on a page of
 * its own, which belongs to no project.
 */
export function useProjectRecords(objectId: string): { records: AppRecord[]; loading: boolean; error: AppError | null } {
  const assigned = useSyncExternalStore(store.projectRecords.subscribe, store.projectRecords.getSnapshot, store.projectRecords.getSnapshot);
  // An object the app may not read is refused, never shown as "nothing assigned".
  const { object, loading: modelLoading, error: modelError } = useObject(objectId);
  const previous = useRef(EMPTY);
  const records = useMemo(() => {
    const found = object && assigned.data ? assigned.data.filter((record) => record.objectId === objectId).map(toAppRecord) : EMPTY;
    if (!sameRecords(previous.current, found)) previous.current = found;
    return previous.current;
  }, [assigned.data, object, objectId]);
  const error = modelError ?? assigned.error;
  return { records, loading: !error && (modelLoading || assigned.data === undefined), error };
}
