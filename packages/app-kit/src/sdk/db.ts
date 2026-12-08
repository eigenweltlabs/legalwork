import { request } from "../bridge";
import { strings } from "../i18n";
import type { AppRecord, ListOptions, ObjectDef, Value } from "../types";
import { appLocale } from "./context";
import { AppError, ConflictError } from "./errors";
import { type QueryLookup, applyList } from "./query";
import { store } from "./store";
import { uuid } from "./uuid";
import { type SaveParams, type WireRecord, archiveParams, changedValues, conflictDetails, createParams, toAppRecord, toObjectDef, updateParams } from "./wire";

/** The record as the app last read it, read now if it never was. */
async function baseOf(objectId: string, id: string): Promise<WireRecord> {
  const known = store.known(id) ?? (await store.single(objectId, id).load());
  if (!known || known.objectId !== objectId) throw new AppError("not_found", strings().notFound);
  return known;
}

async function save(params: SaveParams): Promise<AppRecord> {
  try {
    const { record } = await request("db.save", params);
    return toAppRecord(store.absorb(record));
  } catch (error) {
    // The other side of a conflict is the record as it is now: later edits start from it.
    const conflict = error instanceof ConflictError ? conflictDetails(error.details) : null;
    if (conflict) store.absorb(conflict.record);
    throw error;
  }
}

/**
 * The patch as a change of `base`: its revision, and what it held in exactly the fields that change. Back Office
 * merges edits of other fields made since and refuses only when one of these changed too. Fields passed
 * back unchanged are no edit.
 */
export function saveChanges(base: WireRecord, patch: Record<string, Value>): Promise<AppRecord> {
  const changes = changedValues(base.values, patch);
  if (!Object.keys(changes).length) return Promise.resolve(toAppRecord(store.known(base.id) ?? base));
  return save(updateParams(base, changes));
}

/** What is known without reading anything more: the object's fields if the model was read, and the names of records already seen. */
export function knownLookup(objectId: string): QueryLookup {
  const object = store.schema.getSnapshot().data?.objects.find((candidate) => candidate.id === objectId);
  return {
    fields: object && toObjectDef(object).fields,
    relatedName: (_objectId, id) => {
      const name = store.known(id)?.values.name;
      return typeof name === "string" ? name : undefined;
    },
    locale: appLocale(),
  };
}

function table(objectId: string) {
  return {
    async list(options: ListOptions = {}): Promise<AppRecord[]> {
      const records = await store.list(objectId, options.archived === true).load();
      return applyList(records.map(toAppRecord), options, knownLookup(objectId));
    },
    async get(id: string): Promise<AppRecord | null> {
      const record = await store.single(objectId, id).load();
      return record ? toAppRecord(record) : null;
    },
    /** The app chooses the new record's ID, so asking twice after a lost answer creates it once. */
    create(values: Record<string, Value>): Promise<AppRecord> {
      return save(createParams(objectId, uuid(), values));
    },
    async update(id: string, patch: Record<string, Value>): Promise<AppRecord> {
      return saveChanges(await baseOf(objectId, id), patch);
    },
    async archive(id: string): Promise<AppRecord> {
      return save(archiveParams(await baseOf(objectId, id), true));
    },
    async restore(id: string): Promise<AppRecord> {
      return save(archiveParams(await baseOf(objectId, id), false));
    },
  };
}

async function schema(): Promise<ObjectDef[]> {
  return (await store.schema.load()).objects.map(toObjectDef);
}

/** The Back Office adapter. */
export const db = {
  table,
  schema,
  async object(objectId: string): Promise<ObjectDef> {
    const object = (await schema()).find((candidate) => candidate.id === objectId);
    if (!object) throw new AppError("scope", strings().noAccess(objectId));
    return object;
  },
};
