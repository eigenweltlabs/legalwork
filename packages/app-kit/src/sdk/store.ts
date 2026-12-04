import { request } from "../bridge";
import { type AppError, toAppError } from "./errors";
import type { WireRecord, WireSchema } from "./wire";

// What the app has read, shared by everything that shows it. Each list of
// records (one per object and archive), each single record and the model are
// read once however many components ask, re-read when LegalWork says records
// changed and after every write of this app, and keep showing what they had
// while a re-read is under way.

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
    if (model) store.schema.invalidate();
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
