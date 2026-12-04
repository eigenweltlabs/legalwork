import type { AppContext, AppRecord, FieldDef, FieldType, ObjectDef, Value } from "../types";

// What travels over the bridge, as far as the kit reads it. The contract is
// @legalwork/types/apps; wire.test.ts holds these shapes to its schemas.

/** A Back Office record as the bridge carries it. It has more fields than the kit names here. */
export type WireRecord = {
  id: string;
  objectId: string;
  values: Record<string, Value>;
  revision: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  ownerId: string;
};
// Back Office fills these in when it reads its model; the kit does not depend on it.
export type WireField = { id: string; label: string; type: FieldType; required?: boolean; options?: string[]; target?: string; multiple?: boolean };
export type WireObject = { id: string; label: string; plural: string; description?: string; fields: WireField[] };
export type WireSchema = { directoryId: string; objects: WireObject[]; canEdit: boolean };
export type ToastTone = "neutral" | "success" | "warning" | "danger";

export type SaveParams = {
  objectId: string;
  id: string;
  create?: boolean;
  revision: number;
  values: Record<string, Value>;
  expectedValues?: Record<string, Value>;
  archived?: boolean;
};

export type BridgeParams = {
  "context.get": Record<string, never>;
  "db.schema": Record<string, never>;
  "db.list": { objectId: string; archived: boolean };
  "db.get": { objectId: string; id: string };
  "db.save": SaveParams;
  "ui.toast": { message: string; tone: ToastTone };
  "ui.openRecord": { objectId: string; id: string };
};
export type BridgeResults = {
  "context.get": AppContext;
  "db.schema": WireSchema;
  "db.list": { records: WireRecord[] };
  "db.get": { record: WireRecord | null };
  "db.save": { record: WireRecord };
  "ui.toast": null;
  "ui.openRecord": null;
};
export type BridgeMethod = keyof BridgeParams;

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isWireRecord(value: unknown): value is WireRecord {
  return isObject(value) && typeof value.id === "string" && typeof value.objectId === "string" && isObject(value.values)
    && typeof value.revision === "number" && typeof value.createdAt === "string" && typeof value.updatedAt === "string"
    && (value.archivedAt === null || typeof value.archivedAt === "string") && typeof value.ownerId === "string";
}

function isWireObject(value: unknown): value is WireObject {
  return isObject(value) && typeof value.id === "string" && typeof value.label === "string" && typeof value.plural === "string"
    && Array.isArray(value.fields)
    && value.fields.every((field) => isObject(field) && typeof field.id === "string" && typeof field.label === "string" && typeof field.type === "string");
}

export function isAppContext(value: unknown): value is AppContext {
  return isObject(value) && isObject(value.app) && typeof value.app.id === "string" && typeof value.locale === "string"
    && (value.theme === "light" || value.theme === "dark") && (value.surface === "page" || value.surface === "project")
    && (value.mode === "live" || value.mode === "check") && (value.project === null || isObject(value.project));
}

/** What a `conflict` error carries: the record as it is now and the fields that collided. */
export function conflictDetails(details: unknown): { record: WireRecord; fields: string[] } | null {
  if (!isObject(details) || !isWireRecord(details.record)) return null;
  const fields = Array.isArray(details.fields) ? details.fields.filter((field) => typeof field === "string") : [];
  return { record: details.record, fields };
}

class MalformedResult extends Error {
  constructor(method: string) {
    super(`LegalWork answered "${method}" with something the app cannot read.`);
  }
}

function checked<T>(method: string, result: unknown, valid: (result: unknown) => result is T): T {
  if (!valid(result)) throw new MalformedResult(method);
  return result;
}

/** A response's `result`, checked for the shape its method promises. */
export const readResult: { [M in BridgeMethod]: (result: unknown) => BridgeResults[M] } = {
  "context.get": (result) => checked("context.get", result, isAppContext),
  "db.schema": (result) => checked("db.schema", result, (value): value is WireSchema =>
    isObject(value) && Array.isArray(value.objects) && value.objects.every(isWireObject)),
  "db.list": (result) => checked("db.list", result, (value): value is { records: WireRecord[] } =>
    isObject(value) && Array.isArray(value.records) && value.records.every(isWireRecord)),
  "db.get": (result) => checked("db.get", result, (value): value is { record: WireRecord | null } =>
    isObject(value) && (value.record === null || isWireRecord(value.record))),
  "db.save": (result) => checked("db.save", result, (value): value is { record: WireRecord } => isObject(value) && isWireRecord(value.record)),
  "ui.toast": () => null,
  "ui.openRecord": () => null,
};

const appRecords = new WeakMap<WireRecord, AppRecord>();

/** The record as an app sees it. One wire record always gives the same object, so lists stay stable between renders. */
export function toAppRecord(wire: WireRecord): AppRecord {
  let record = appRecords.get(wire);
  if (!record) {
    record = {
      id: wire.id,
      objectId: wire.objectId,
      // A copy: an app that assigns into `values` must not change what the kit remembers having read.
      values: { ...wire.values },
      createdAt: wire.createdAt,
      updatedAt: wire.updatedAt,
      archived: wire.archivedAt !== null,
      ownerId: wire.ownerId,
    };
    appRecords.set(wire, record);
  }
  return record;
}

function toFieldDef(field: WireField): FieldDef {
  return {
    id: field.id,
    label: field.label,
    type: field.type,
    required: field.required === true,
    options: field.options ?? [],
    ...(field.target ? { target: field.target } : {}),
    multiple: field.multiple === true,
  };
}

const objectDefs = new WeakMap<WireObject, ObjectDef>();

export function toObjectDef(object: WireObject): ObjectDef {
  let definition = objectDefs.get(object);
  if (!definition) {
    definition = { id: object.id, label: object.label, plural: object.plural, description: object.description ?? "", fields: object.fields.map(toFieldDef) };
    objectDefs.set(object, definition);
  }
  return definition;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value))
    return `{${Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export function sameValue(left: Value | undefined, right: Value | undefined): boolean {
  return canonical(left ?? null) === canonical(right ?? null);
}

/** The entries of a patch that differ from what the app last read: a field passed back unchanged is not an edit. */
export function changedValues(base: Record<string, Value>, patch: Record<string, Value | undefined>): Record<string, Value> {
  const changes: Record<string, Value> = {};
  for (const [id, value] of Object.entries(patch)) if (value !== undefined && !sameValue(base[id], value)) changes[id] = value;
  return changes;
}

export function createParams(objectId: string, id: string, values: Record<string, Value | undefined>): SaveParams {
  return { objectId, id, create: true, revision: 0, values: changedValues({}, values) };
}

/**
 * A change of some fields of a record the app has read: its revision, and
 * what it read of exactly the fields it changes, so Back Office can merge
 * edits others made to the rest.
 */
export function updateParams(base: WireRecord, changes: Record<string, Value>): SaveParams {
  return {
    objectId: base.objectId,
    id: base.id,
    revision: base.revision,
    values: changes,
    expectedValues: Object.fromEntries(Object.keys(changes).map((id) => [id, base.values[id] ?? null])),
  };
}

export function archiveParams(base: WireRecord, archived: boolean): SaveParams {
  return { objectId: base.objectId, id: base.id, revision: base.revision, values: {}, archived };
}
