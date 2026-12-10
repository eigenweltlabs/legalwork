import { request } from "../bridge";
import type { CalendarEntry, CalendarRange, DeadlineRule, Project, ProjectDetails, Task, TaskListOptions, TaskStatus } from "../types";
import { type AppError, toAppError } from "./errors";
import type { DataArea, WireRecord, WireSchema } from "./wire";

// What the app has read, shared by everything that shows it. Each list of
// records (one per object and archive), each single record, the model, each
// list of tasks and each span of a calendar are read once however many
// components ask, re-read when LegalWork says they changed and after every
// write of this app, and keep showing what they had while a re-read is under
// way.

export type Snapshot<T> = { data: T | undefined; error: AppError | null };

const noop = () => undefined;

export class Resource<T> {
  private snapshot: Snapshot<T> = { data: undefined, error: null };
  private readonly listeners = new Set<() => void>();
  private inflight: Promise<T> | null = null;
  private queued: Promise<T> | null = null;
  /** Nothing read yet, or changed since the last read began. */
  private stale = true;

  constructor(private readonly read: () => Promise<T>, private readonly settle: (fresh: T, previous: T | undefined) => T = (fresh) => fresh) {}

  getSnapshot = (): Snapshot<T> => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.stale) this.load().catch(noop);
    return () => this.listeners.delete(listener);
  };

  /** Reads now. A read under way is shared, unless something changed after it began: then one more follows it. */
  load(): Promise<T> {
    if (this.inflight) {
      if (!this.stale) return this.inflight;
      return this.queued ??= this.inflight.then(noop, noop).then(() => {
        this.queued = null;
        return this.load();
      });
    }
    this.stale = false;
    if (this.snapshot.data === undefined && this.snapshot.error) this.set({ data: undefined, error: null });
    const promise: Promise<T> = this.read().then(
      (fresh) => {
        this.inflight = null;
        const data = this.settle(fresh, this.snapshot.data);
        if (data !== this.snapshot.data || this.snapshot.error) this.set({ data, error: null });
        return data;
      },
      (reason: unknown) => {
        this.inflight = null;
        // Whoever looks next tries again.
        this.stale = true;
        const error = toAppError(reason);
        this.set({ data: this.snapshot.data, error });
        throw error;
      },
    );
    this.inflight = promise;
    return promise;
  }

  /** What is shown may be out of date: read again if anyone is looking, otherwise when someone next does. */
  invalidate(): void {
    this.stale = true;
    if (this.listeners.size) this.load().catch(noop);
  }

  /** Changes what is shown without reading, for a write whose result is already known. */
  change(next: (data: T) => T): void {
    if (this.snapshot.data === undefined) return;
    const data = next(this.snapshot.data);
    if (data !== this.snapshot.data) this.set({ data, error: this.snapshot.error });
  }

  private set(snapshot: Snapshot<T>): void {
    this.snapshot = snapshot;
    for (const listener of [...this.listeners]) listener();
  }
}

/** Last read of every record the app has seen, by id. */
const records = new Map<string, WireRecord>();
const lists = new Map<string, Resource<WireRecord[]>>();
const singles = new Map<string, Resource<WireRecord | null>>();
/** Writes of this app, numbered, so a list read that began before one does not undo it on screen. */
const writes = new Map<string, { at: number; record: WireRecord }>();
let writeCount = 0;
let readsUnderWay = 0;

function unchanged(left: WireRecord, right: WireRecord): boolean {
  return left.revision === right.revision && left.updatedAt === right.updatedAt && left.archivedAt === right.archivedAt;
}

/** Keeps the newest read of a record; an unchanged record keeps its object, so nothing re-renders for it. */
function remember(record: WireRecord): WireRecord {
  const known = records.get(record.id);
  if (known && (known.revision > record.revision || unchanged(known, record))) return known;
  records.set(record.id, record);
  return record;
}

function belongs(record: WireRecord, objectId: string, archived: boolean): boolean {
  return record.objectId === objectId && (record.archivedAt !== null) === archived;
}

function upsert(list: WireRecord[], record: WireRecord, objectId: string, archived: boolean): WireRecord[] {
  const index = list.findIndex((item) => item.id === record.id);
  if (!belongs(record, objectId, archived)) return index < 0 ? list : list.filter((item) => item.id !== record.id);
  if (index < 0) return [...list, record];
  if (list[index] === record) return list;
  const next = [...list];
  next[index] = record;
  return next;
}

function readList(objectId: string, archived: boolean): Promise<WireRecord[]> {
  const startedAt = writeCount;
  readsUnderWay++;
  return request("db.list", { objectId, archived }).then(({ records: fresh }) => {
    let list = fresh.map(remember);
    for (const { at, record } of writes.values()) if (at > startedAt) list = upsert(list, remember(record), objectId, archived);
    return list;
  }).finally(() => {
    if (--readsUnderWay === 0) writes.clear();
  });
}

function sameList(left: WireRecord[], right: WireRecord[]): boolean {
  return left.length === right.length && left.every((record, index) => record === right[index]);
}

/** A fresh read with what did not change kept: an item that reads the same keeps its object, a list of the same items its array. */
function settled<T extends { id: string }>(fresh: T[], previous: T[] | undefined): T[] {
  if (!previous) return fresh;
  const known = new Map(previous.map((item) => [item.id, item]));
  const next = fresh.map((item) => {
    const before = known.get(item.id);
    return before && JSON.stringify(before) === JSON.stringify(item) ? before : item;
  });
  return next.length === previous.length && next.every((item, index) => item === previous[index]) ? previous : next;
}

/** Which tasks a list holds: a project's or everyone's, of some statuses or all. */
export type TaskFilter = { projectId?: string; statuses?: TaskStatus[] };

export function taskFilter(options: TaskListOptions): TaskFilter {
  const statuses = options.status === undefined ? [] : [...new Set(Array.isArray(options.status) ? options.status : [options.status])].sort();
  return { ...(options.projectId ? { projectId: options.projectId } : {}), ...(statuses.length ? { statuses } : {}) };
}

function taskBelongs(task: Task, filter: TaskFilter): boolean {
  return (!filter.projectId || task.projectId === filter.projectId) && (!filter.statuses || filter.statuses.includes(task.status));
}

const taskLists = new Map<string, { filter: TaskFilter; resource: Resource<Task[]> }>();
const calendars = new Map<string, Resource<CalendarEntry[]>>();

export const store = {
  list(objectId: string, archived: boolean): Resource<WireRecord[]> {
    const key = `${archived ? "archived" : "active"}:${objectId}`;
    let resource = lists.get(key);
    if (!resource) {
      resource = new Resource(() => readList(objectId, archived), (fresh, previous) => (previous && sameList(previous, fresh) ? previous : fresh));
      lists.set(key, resource);
    }
    return resource;
  },

  single(objectId: string, id: string): Resource<WireRecord | null> {
    const key = `${objectId}:${id}`;
    let resource = singles.get(key);
    if (!resource) {
      resource = new Resource(() => request("db.get", { objectId, id }).then(({ record }) => (record ? remember(record) : null)));
      singles.set(key, resource);
    }
    return resource;
  },

  schema: new Resource<WireSchema>(() => request("db.schema", {})),

  /** The Back Office records the project of the app's tab is assigned to. */
  projectRecords: new Resource<WireRecord[]>(
    () => request("project.records", {}).then(({ records: assigned }) => assigned.map(remember)),
    (fresh, previous) => (previous && sameList(previous, fresh) ? previous : fresh),
  ),

  tasks(filter: TaskFilter): Resource<Task[]> {
    const key = JSON.stringify([filter.projectId ?? null, filter.statuses ?? null]);
    let list = taskLists.get(key);
    if (!list) {
      list = { filter, resource: new Resource(() => request("tasks.list", filter).then(({ tasks }) => tasks), settled) };
      taskLists.set(key, list);
    }
    return list.resource;
  },

  /** A task as LegalWork just returned it from a save: shown at once in every list it belongs to, then tasks and calendars are read again. */
  absorbTask(task: Task): Task {
    for (const { filter, resource } of taskLists.values()) {
      resource.change((list) => {
        const rest = list.filter((item) => item.id !== task.id);
        if (!taskBelongs(task, filter)) return rest.length === list.length ? list : rest;
        const index = list.findIndex((item) => item.id === task.id);
        return index < 0 ? [...list, task] : list.map((item, at) => (at === index ? task : item));
      });
    }
    store.changed(["tasks", "calendar"]);
    return task;
  },

  calendar(range: CalendarRange): Resource<CalendarEntry[]> {
    const key = JSON.stringify([range.from, range.to, range.scope ?? null, range.projectId ?? null]);
    let resource = calendars.get(key);
    if (!resource) {
      const params = { from: range.from, to: range.to, ...(range.scope ? { scope: range.scope } : {}), ...(range.projectId ? { projectId: range.projectId } : {}) };
      resource = new Resource(() => request("calendar.list", params).then(({ entries }) => entries), settled);
      calendars.set(key, resource);
    }
    return resource;
  },

  /** The project the app is open in, with its fields; null on a page of its own. */
  project: new Resource<ProjectDetails | null>(
    () => request("project.details", {}).then(({ project }) => project),
    (fresh, previous) => (previous !== undefined && JSON.stringify(previous) === JSON.stringify(fresh) ? previous : fresh),
  ),

  /** The member's projects, for an app that lets them choose one. */
  projects: new Resource<Project[]>(() => request("projects.list", {}).then(({ projects }) => projects), settled),

  /** The rules the deadline calculator knows. They change with LegalWork, not while an app runs. */
  deadlineRules: new Resource<DeadlineRule[]>(() => request("deadlines.rules", {}).then(({ rules }) => rules)),

  known(id: string): WireRecord | undefined {
    return records.get(id);
  },

  /**
   * A record as LegalWork just returned it, from a save or as the current
   * side of a conflict: shown at once wherever it belongs, then everything on
   * screen is read again.
   */
  absorb(record: WireRecord): WireRecord {
    const current = remember(record);
    writes.set(current.id, { at: ++writeCount, record: current });
    for (const [key, resource] of lists) {
      const archived = key.startsWith("archived:");
      const objectId = key.slice(key.indexOf(":") + 1);
      if (objectId === current.objectId) resource.change((list) => upsert(list, current, objectId, archived));
    }
    singles.get(`${current.objectId}:${current.id}`)?.change(() => current);
    store.invalidate(false);
    return current;
  },

  /** Records changed, here or through sync. The model is read again only when LegalWork says so, not after the app's own writes. */
  invalidate(model = true): void {
    for (const resource of lists.values()) resource.invalidate();
    for (const resource of singles.values()) resource.invalidate();
    store.projectRecords.invalidate();
    if (model) store.schema.invalidate();
  },

  /** What LegalWork says changed, or this app just wrote: what is on screen of it is read again. */
  changed(areas: readonly DataArea[]): void {
    if (areas.includes("records")) store.invalidate();
    else if (areas.includes("project")) store.projectRecords.invalidate();
    // A record a field names may have been renamed.
    if (areas.includes("project") || areas.includes("records")) store.project.invalidate();
    if (areas.includes("project")) store.projects.invalidate();
    if (areas.includes("tasks")) for (const { resource } of taskLists.values()) resource.invalidate();
    if (areas.includes("calendar")) for (const resource of calendars.values()) resource.invalidate();
  },
};

const indexes = new WeakMap<WireRecord[], Map<string, WireRecord>>();

/** A list's records by id, built once per read. */
export function indexOf(list: WireRecord[]): Map<string, WireRecord> {
  let index = indexes.get(list);
  if (!index) {
    index = new Map(list.map((record) => [record.id, record]));
    indexes.set(list, index);
  }
  return index;
}
