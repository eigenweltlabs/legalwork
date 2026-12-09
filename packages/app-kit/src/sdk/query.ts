import type { AppRecord, FieldDef, ListOptions, Value, Where, WhereCondition, WhereRange } from "../types";
import { isMoney, moneyAmount } from "./money";

// Filtering, searching and sorting of records, in the frame: db.list() reads an
// object's records once and everything else happens here. Pure on purpose.

export type QueryLookup = {
  /** The object's fields, so a relation is searched and sorted as the name the user sees. */
  fields?: readonly FieldDef[];
  /** The name of the record a relation points at; undefined when it is not known. */
  relatedName?: (objectId: string, id: string) => string | undefined;
  locale?: string;
};

type Operator = { not: Value } | { in: Value[] } | { contains: string } | WhereRange | { empty: boolean };
const OPERATOR_KEYS = ["not", "in", "contains", "empty", "gt", "gte", "lt", "lte"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isOperator(condition: WhereCondition): condition is Operator {
  return typeof condition === "object" && condition !== null && !Array.isArray(condition) && !isMoney(condition);
}

/** Nothing there: no value, blank text, or an empty list. `false` and `0` are values. */
export function isEmptyValue(value: Value | undefined): boolean {
  return value === null || value === undefined || (typeof value === "string" && !value.trim()) || (Array.isArray(value) && !value.length);
}

function isStrings(value: readonly unknown[]): value is readonly string[] {
  return value.every((item) => typeof item === "string");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null)
    return `{${Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

/**
 * Whether a field's value equals what a filter asks for.
 * - null, "" or []: the field is empty.
 * - text: the same text; for a field holding several (multiselect, a multiple relation, a text list): one of them.
 * - a number: the same number; for a currency field: its amount.
 * - true/false: the same; a switch nobody touched counts as false.
 * - Money: the same amount in the same currency.
 * - a list of texts: the same members, in any order.
 */
export function valueEquals(value: Value | undefined, wanted: Value): boolean {
  if (isEmptyValue(wanted)) return isEmptyValue(value);
  if (value === null || value === undefined) return wanted === false;
  if (typeof wanted === "string") return Array.isArray(value) ? isStrings(value) && value.includes(wanted) : value === wanted;
  if (typeof wanted === "number") return isMoney(value) ? moneyAmount(value) === wanted : value === wanted;
  if (typeof wanted === "boolean") return value === wanted;
  if (isMoney(wanted)) return isMoney(value) && value.currency === wanted.currency && moneyAmount(value) === moneyAmount(wanted);
  if (!Array.isArray(value) || !Array.isArray(wanted)) return false;
  if (isStrings(wanted) && isStrings(value)) {
    const members = new Set(value);
    return new Set(wanted).size === members.size && wanted.every((item) => members.has(item));
  }
  return canonical(value) === canonical(wanted);
}

/** Text as people compare it: lower case, without accents. */
export function foldText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}+/gu, "").toLocaleLowerCase();
}

function contains(value: Value | undefined, needle: string): boolean {
  const wanted = foldText(needle);
  if (!wanted) return true;
  const texts: string[] = [];
  if (typeof value === "string") texts.push(value);
  else if (typeof value === "number") texts.push(String(value));
  else if (isMoney(value)) texts.push(String(moneyAmount(value)));
  else if (Array.isArray(value))
    for (const item of value) {
      if (typeof item === "string") texts.push(item);
      else if ("url" in item) texts.push(item.label, item.url);
      else texts.push(item.name);
    }
  return texts.some((text) => foldText(text).includes(wanted));
}

/**
 * A value against a bound. Numbers and amounts compare as numbers. Text
 * compares as text, which orders dates (YYYY-MM-DD) and date-times (ISO)
 * correctly. Null when the two cannot be compared.
 */
function compareToBound(value: Value | undefined, bound: number | string): number | null {
  const amount = isMoney(value) ? moneyAmount(value) : value;
  if (typeof amount === "number") {
    const limit = typeof bound === "number" ? bound : Number(bound);
    return Number.isFinite(limit) && bound !== "" ? amount - limit : null;
  }
  if (typeof amount !== "string" || !amount) return null;
  if (typeof bound === "string") return amount < bound ? -1 : amount > bound ? 1 : 0;
  const number = Number(amount);
  return Number.isFinite(number) ? number - bound : null;
}

function inRange(value: Value | undefined, range: WhereRange): boolean {
  const passes = (bound: number | string | undefined, test: (order: number) => boolean) => {
    if (bound === undefined) return true;
    const order = compareToBound(value, bound);
    return order !== null && test(order);
  };
  return passes(range.gt, (order) => order > 0) && passes(range.gte, (order) => order >= 0)
    && passes(range.lt, (order) => order < 0) && passes(range.lte, (order) => order <= 0);
}

export function matchesCondition(value: Value | undefined, condition: WhereCondition): boolean {
  if (!isOperator(condition)) return valueEquals(value, condition);
  const unknown = Object.keys(condition).filter((key) => !OPERATOR_KEYS.includes(key));
  if (unknown.length) throw new TypeError(`A filter uses "${unknown[0]}", which is not one of: ${OPERATOR_KEYS.join(", ")}.`);
  if ("not" in condition) return !valueEquals(value, condition.not);
  if ("in" in condition) return Array.isArray(condition.in) && condition.in.some((wanted) => valueEquals(value, wanted));
  if ("contains" in condition) return contains(value, String(condition.contains));
  if ("empty" in condition) return isEmptyValue(value) === Boolean(condition.empty);
  return inRange(value, condition);
}

/** Every field of the filter has to match. */
export function matchesWhere(record: AppRecord, where: Where): boolean {
  return Object.entries(where).every(([field, condition]) => matchesCondition(record.values[field], condition));
}

/** What a value reads as on screen, for searching and for sorting by text. */
function valueTexts(value: Value | undefined, field: FieldDef | undefined, lookup: QueryLookup): string[] {
  if (value === null || value === undefined || typeof value === "boolean") return [];
  if (field?.type === "relation") {
    const ids = typeof value === "string" ? [value] : Array.isArray(value) && isStrings(value) ? value : [];
    return ids.flatMap((id) => lookup.relatedName?.(field.target ?? "", id) ?? []);
  }
  // Without the field's definition an ID cannot be told from text by its type, only by its shape.
  const readable = (text: string) => Boolean(field) || !UUID.test(text);
  if (typeof value === "string") return readable(value) ? [value] : [];
  if (typeof value === "number") return [String(value)];
  if (isMoney(value)) return [String(moneyAmount(value))];
  const texts: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      if (readable(item)) texts.push(item);
    } else if ("url" in item) texts.push(item.label, item.url);
    else texts.push(item.name);
  }
  return texts;
}

/** A test for "every word of the search appears somewhere in the record's fields". */
export function searchMatcher(search: string, lookup: QueryLookup = {}): (record: AppRecord) => boolean {
  const words = foldText(search).split(/\s+/).filter(Boolean);
  if (!words.length) return () => true;
  const fields = new Map(lookup.fields?.map((field) => [field.id, field]));
  return (record) => {
    const text = foldText(Object.entries(record.values).flatMap(([id, value]) => valueTexts(value, fields.get(id), lookup)).join("\n"));
    return words.every((word) => text.includes(word));
  };
}

export function matchesSearch(record: AppRecord, search: string, lookup: QueryLookup = {}): boolean {
  return searchMatcher(search, lookup)(record);
}

type SortKey = string | number | null;

function sortKey(record: AppRecord, fieldId: string, field: FieldDef | undefined, lookup: QueryLookup): SortKey {
  const value = Object.hasOwn(record.values, fieldId) ? record.values[fieldId]
    : fieldId === "createdAt" ? record.createdAt : fieldId === "updatedAt" ? record.updatedAt : undefined;
  if (isEmptyValue(value)) return null;
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return Number(value);
  if (isMoney(value)) return moneyAmount(value);
  const text = valueTexts(value, field, lookup).join(", ");
  return text || null;
}

/**
 * Orders records by a field: numbers and amounts by size, switches off before
 * on, everything else as text the way the locale sorts it (which also orders
 * dates). Records without a value come last in both directions.
 */
export function compareByField(fieldId: string, descending: boolean, lookup: QueryLookup = {}): (left: AppRecord, right: AppRecord) => number {
  const field = lookup.fields?.find((candidate) => candidate.id === fieldId);
  const collator = new Intl.Collator(lookup.locale, { numeric: true, sensitivity: "base" });
  return (left, right) => {
    const a = sortKey(left, fieldId, field, lookup), b = sortKey(right, fieldId, field, lookup);
    if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
    const order = typeof a === "number" && typeof b === "number" ? a - b : collator.compare(String(a), String(b));
    return descending ? -order : order;
  };
}

/** "openedOn" ascending, "-openedOn" descending. */
export function sortComparator(sort: NonNullable<ListOptions["sort"]>, lookup: QueryLookup = {}): (left: AppRecord, right: AppRecord) => number {
  if (typeof sort === "function") return sort;
  const descending = sort.startsWith("-");
  return compareByField(descending ? sort.slice(1) : sort, descending, lookup);
}

/** `where`, then `search`, then `sort`, then `limit`. The given array is left as it is. */
export function applyList(records: readonly AppRecord[], options: ListOptions = {}, lookup: QueryLookup = {}): AppRecord[] {
  const { where, search, sort, limit } = options;
  let result = [...records];
  if (typeof where === "function") result = result.filter((record) => where(record));
  else if (where) result = result.filter((record) => matchesWhere(record, where));
  if (search?.trim()) result = result.filter(searchMatcher(search, lookup));
  if (sort) result.sort(sortComparator(sort, lookup));
  return typeof limit === "number" && Number.isFinite(limit) && limit >= 0 ? result.slice(0, Math.floor(limit)) : result;
}
