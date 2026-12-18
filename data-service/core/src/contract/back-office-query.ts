// Copied from LegalWork's packages/types/src/back-office-query.ts by data-service/scripts/sync-contract.mjs.
// One record query (docs/back-office.md, "Record query"): a page of one record
// type, filtered, searched and sorted as the record table does it, answered on
// the device (POST /back-office/query) and at the firm (POST /api/back-office/query).
// The functions here are the table's own: it imports them, so both give one answer.
import { z } from "zod";
import {
  BackOfficeFilesSchema,
  BackOfficeFilterConditionSchema,
  BackOfficeFilterCriteriaSchema,
  BackOfficeMoneySchema,
  BackOfficeRecordSchema,
  BackOfficeValueSchema,
  backOfficeFilterError,
  backOfficeMajorAmount,
  backOfficeViewFilters,
  compareBackOfficeMoney,
  compileBackOfficeFilters,
  type BackOfficeField,
  type BackOfficeFilterCondition,
  type BackOfficeObject,
  type BackOfficeRecord,
  type BackOfficeValue,
} from "./back-office.ts";

const identifier = z.string().min(1).max(100).regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/);
export const BACK_OFFICE_QUERY_LIMIT = 50;
export const BACK_OFFICE_QUERY_MAX = 200;

/**
 * A query names one type. `query`, `filters` and `filterCriteria` mean what they mean on a
 * saved view; `sortField`/`sortDirection` sort as the table does (ties by id); `ids` keeps
 * only those records; `groupField` (a select or single relation) also counts per value.
 * `and`: conditions that hold besides the filters, whatever their mode (a board's column, a
 * calendar's range); `createdAt`/`updatedAt` there are the record's own dates (gt/gte/lt/lte).
 * `sumFields`: currency fields to total over every matching record (a table's footer).
 */
export const BackOfficeRecordQuerySchema = z.object({
  objectId: identifier,
  archived: z.boolean().default(false),
  query: z.string().max(1000).default(""),
  filters: z.record(identifier, BackOfficeValueSchema).default({}),
  filterCriteria: BackOfficeFilterCriteriaSchema.nullable().default(null),
  sortField: identifier.default("name"),
  sortDirection: z.enum(["asc", "desc"]).default("asc"),
  ids: z.array(z.string().uuid()).min(1).max(1000).optional(),
  groupField: identifier.nullable().default(null),
  and: z.array(BackOfficeFilterConditionSchema).max(4).default([]),
  sumFields: z.array(identifier).max(20).default([]),
  limit: z.number().int().min(1).max(BACK_OFFICE_QUERY_MAX).default(BACK_OFFICE_QUERY_LIMIT),
  cursor: z.string().min(1).max(100_000).nullable().default(null),
}).strict();
export type BackOfficeRecordQuery = z.infer<typeof BackOfficeRecordQuerySchema>;
export type BackOfficeRecordQueryInput = z.input<typeof BackOfficeRecordQuerySchema>;

/** A readable record a returned record links to, so a row shows the link without loading its type. */
export const BackOfficeRecordLinkSchema = z.object({
  id: z.string().uuid(),
  objectId: identifier,
  title: z.string(),
  archived: z.literal(true).optional(),
});
export const BackOfficeRecordPageSchema = z.object({
  records: z.array(BackOfficeRecordSchema),
  /** Linked ids the reader may not read: shown as Restricted. */
  restricted: z.array(z.string()),
  links: z.array(BackOfficeRecordLinkSchema),
  /** Every matching record the reader may read. */
  total: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
  /** With `groupField`: matching records per value (`null`: none). */
  groups: z.array(z.object({ value: z.string().nullable(), count: z.number().int().nonnegative() })).optional(),
  /** With `sumFields`: per field and currency, the total (major units) over every matching record. */
  sums: z.array(z.object({ fieldId: identifier, currency: z.string(), amount: z.number() })).optional(),
  /** Linked billing records that could not be read because the firm could not be reached (not Restricted: "Not available offline"). */
  unavailable: z.array(z.string()).optional(),
  /** Billing is read online and the firm could not be reached: only what this computer holds (the reader's own time entries),
   * or links to billing records that are not available offline. */
  billingOffline: z.literal(true).optional(),
  /** With billingOffline: the firm answers but does not offer billing (a firm rolled back): "cannot show billing right now". */
  billingUnavailable: z.literal(true).optional(),
});
export type BackOfficeRecordPage = z.infer<typeof BackOfficeRecordPageSchema>;

/** The query's filter: its criteria, or a legacy view's equality map. */
export function backOfficeQueryFilters(query: Pick<BackOfficeRecordQuery, "filters" | "filterCriteria">) {
  return backOfficeViewFilters(query);
}

const allowed = (field: BackOfficeField | undefined, finance: boolean): field is BackOfficeField =>
  field !== undefined && field.visibility !== "private" && (field.visibility !== "finance" || finance);
/** Why the reader may not ask this (a field they cannot see, a malformed filter), or null. */
export function backOfficeQueryError(object: BackOfficeObject, query: BackOfficeRecordQuery, finance: boolean): string | null {
  const field = (id: string) => object.fields.find(item => item.id === id);
  const criteria = backOfficeQueryFilters(query);
  const error = backOfficeFilterError(object, criteria);
  if (error) return error;
  if (criteria.conditions.some(condition => !allowed(field(condition.fieldId), finance))) return "A filter uses an unavailable field.";
  if (!allowed(field(query.sortField), finance)) return "Sort by an available field.";
  const dates = query.and.filter(condition => backOfficeRecordDate(object, condition.fieldId));
  if (dates.some(condition => !["gt", "gte", "lt", "lte"].includes(condition.operator) || typeof condition.values[0] !== "string" || !Number.isFinite(Date.parse(condition.values[0]))))
    return "Compare a record's dates with a date and time.";
  const and = { mode: "all" as const, conditions: query.and.filter(condition => !dates.includes(condition)) };
  const andError = backOfficeFilterError(object, and);
  if (andError) return andError;
  if (and.conditions.some(condition => !allowed(field(condition.fieldId), finance))) return "A filter uses an unavailable field.";
  if (query.sumFields.some(id => { const sum = field(id); return !allowed(sum, finance) || sum.type !== "currency"; })) return "Total an available currency field.";
  if (query.groupField !== null) {
    const group = field(query.groupField);
    if (!allowed(group, finance) || !(group.type === "select" || group.type === "relation" && !group.multiple)) return "Group by an available select or single relation field.";
  }
  return null;
}

/** `createdAt`/`updatedAt` in `and`: the record's own dates, unless the type has a field of that id. */
export const backOfficeRecordDate = (object: BackOfficeObject, fieldId: string) =>
  (fieldId === "createdAt" || fieldId === "updatedAt") && !object.fields.some(field => field.id === fieldId);
const dateComparisons = { gt: (a: number, b: number) => a > b, gte: (a: number, b: number) => a >= b, lt: (a: number, b: number) => a < b, lte: (a: number, b: number) => a <= b };
/** Whether a record's own dates hold the query's date conditions (`and` on createdAt/updatedAt). */
export function backOfficeRecordDatesMatch(conditions: readonly BackOfficeFilterCondition[], dates: { createdAt: string; updatedAt: string }) {
  return conditions.every(condition => {
    const compare = condition.operator in dateComparisons ? dateComparisons[condition.operator as keyof typeof dateComparisons] : undefined;
    const actual = Date.parse(condition.fieldId === "createdAt" ? dates.createdAt : dates.updatedAt);
    return compare !== undefined && compare(actual, Date.parse(String(condition.values[0])));
  });
}
/** The query's `and` as one test of a record (the table's own filter for fields, the record's dates). */
export function backOfficeQueryAnd(object: BackOfficeObject, query: Pick<BackOfficeRecordQuery, "and">) {
  const dates = query.and.filter(condition => backOfficeRecordDate(object, condition.fieldId));
  const fields = query.and.filter(condition => !dates.includes(condition));
  const matches = fields.length ? compileBackOfficeFilters(object, { mode: "all", conditions: fields }) : null;
  return (record: BackOfficeRecord) => (!matches || matches(record)) && backOfficeRecordDatesMatch(dates, record);
}

/**
 * A field's value as the record table shows, searches and sorts it: a relation's linked
 * names (`name` of each linked record, "" for one the reader cannot see), files' names,
 * links' labels and URLs, a money's major amount.
 */
export function backOfficeDisplay(field: BackOfficeField | undefined, value: BackOfficeValue | undefined, name: (id: string) => unknown): string | number {
  if (field?.type === "linkList" && Array.isArray(value))
    return value.map(item => typeof item === "object" && "url" in item ? item.label + " " + item.url : "").join(" ");
  if (field?.type === "file") {
    const files = BackOfficeFilesSchema.safeParse(value);
    return files.success ? files.data.map(file => file.name).join(" ") : "";
  }
  if (field?.type === "relation")
    return (Array.isArray(value) ? value : [value]).map(id => typeof id === "string" ? name(id) ?? "" : "").join(" ");
  return typeof value === "object" && value !== null && !Array.isArray(value) ? backOfficeMajorAmount(value) : String(value ?? "");
}

/** The search text as the table matches it. */
export const backOfficeSearchTerm = (query: string) => query.trim().toLocaleLowerCase();
/** Whether any field of the record, as shown, contains the term. */
export function backOfficeSearchMatches(object: BackOfficeObject, term: string, display: (fieldId: string) => string | number) {
  return object.fields.some(field => String(display(field.id)).toLocaleLowerCase().includes(term));
}

/** The table's collation. */
export const backOfficeCollator = () => new Intl.Collator(undefined, { numeric: true });
/** The table's order of two values: amounts by amount, everything else as shown. */
export function compareBackOfficeDisplay(collator: Intl.Collator, left: string | number, right: string | number, leftValue: BackOfficeValue | undefined, rightValue: BackOfficeValue | undefined) {
  return leftValue && typeof leftValue === "object" && !Array.isArray(leftValue) && rightValue && typeof rightValue === "object" && !Array.isArray(rightValue)
    ? compareBackOfficeMoney(leftValue, rightValue) : collator.compare(String(left), String(right));
}

const money = z.object({ amountMinor: z.number().int().safe(), currency: z.string(), exactAmount: z.object({ amountMinor: z.number().int().safe(), minorUnitScale: z.literal([1, 10, 100, 1000, 10000]) }).optional() });
/** What a record sorts by: its value as shown, and the amount for money. */
export const BackOfficeSortKeySchema = z.object({ d: z.string(), m: money.optional() });
export type BackOfficeSortKey = z.infer<typeof BackOfficeSortKeySchema>;
export function backOfficeSortKey(display: string | number, value: BackOfficeValue | undefined): BackOfficeSortKey {
  const amount = value && typeof value === "object" && !Array.isArray(value) ? money.safeParse(value) : null;
  return amount?.success ? { d: String(display), m: amount.data } : { d: String(display) };
}
type Ranked = { id: string; key: BackOfficeSortKey };
/** The query's order: the table's, ties by id (also descending). */
export function backOfficeQueryOrder(collator: Intl.Collator, direction: "asc" | "desc") {
  return (a: Ranked, b: Ranked) => {
    const order = compareBackOfficeDisplay(collator, a.key.d, b.key.d, a.key.m ?? null, b.key.m ?? null);
    return (direction === "asc" ? order : -order) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  };
}

/**
 * What a cursor belongs to: the query without its page, who reads, the model revision.
 * Each side hashes it into the cursor and refuses a cursor of anything else.
 */
export function backOfficeQueryFingerprint(query: BackOfficeRecordQuery, reader: unknown, modelRevision: number) {
  const { limit: _limit, cursor: _cursor, ids, ...rest } = query;
  return JSON.stringify([1, rest.objectId, rest.archived, rest.query, backOfficeQueryFilters(rest), rest.sortField, rest.sortDirection, ids ? [...ids].sort() : null, rest.groupField, reader, modelRevision,
    ...rest.and.length ? [rest.and] : []]);
}
const CursorSchema = z.object({ v: z.literal(1), f: z.string(), k: BackOfficeSortKeySchema, id: z.string().uuid() });
const toBase64Url = (text: string) => {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
/** The cursor after this row (by sort key and id, never an offset). */
export function backOfficeQueryCursor(fingerprint: string, last: Ranked) {
  return toBase64Url(JSON.stringify({ v: 1, f: fingerprint, k: last.key, id: last.id }));
}
/** The row a cursor continues after; null for a cursor of another query, reader or model. */
export function readBackOfficeQueryCursor(cursor: string, fingerprint: string): Ranked | null {
  try {
    const binary = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    const parsed = CursorSchema.safeParse(JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, char => char.charCodeAt(0)))));
    return parsed.success && parsed.data.f === fingerprint ? { id: parsed.data.id, key: parsed.data.k } : null;
  } catch {
    return null;
  }
}

/**
 * The page of a query, from its matching readable records in any order: counts them (and
 * per group), and keeps only the rows of the page after the cursor (limit + 1, to know
 * whether there is more), so no side holds more than a page.
 */
export class BackOfficeQueryPager {
  total = 0;
  private readonly rows: Ranked[] = [];
  private readonly groups = new Map<string | null, number>();
  /** Per field and currency: the total at the largest minor-unit scale seen. */
  private readonly sums = new Map<string, { fieldId: string; currency: string; total: bigint; scale: number }>();
  private readonly order: (a: Ranked, b: Ranked) => number;
  constructor(private readonly query: BackOfficeRecordQuery, collator: Intl.Collator, private readonly after: Ranked | null) {
    this.order = backOfficeQueryOrder(collator, query.sortDirection);
  }
  /** `values`: the record's readable values, for `sumFields`. */
  add(id: string, key: BackOfficeSortKey, group?: unknown, values?: Record<string, BackOfficeValue>) {
    this.total++;
    for (const fieldId of this.query.sumFields) {
      const money = BackOfficeMoneySchema.safeParse(values?.[fieldId]);
      if (!money.success) continue;
      const scale = money.data.exactAmount?.minorUnitScale ?? 100, amount = BigInt(money.data.exactAmount?.amountMinor ?? money.data.amountMinor);
      const name = JSON.stringify([fieldId, money.data.currency]);
      const sum = this.sums.get(name) ?? { fieldId, currency: money.data.currency, total: 0n, scale };
      if (scale > sum.scale) { sum.total *= BigInt(scale / sum.scale); sum.scale = scale; }
      sum.total += amount * BigInt(sum.scale / scale);
      this.sums.set(name, sum);
    }
    if (this.query.groupField !== null) {
      const value = typeof group === "string" && group ? group : group ? undefined : null;
      if (value !== undefined) this.groups.set(value, (this.groups.get(value) ?? 0) + 1);
    }
    const row = { id, key };
    if (this.after && this.order(row, this.after) <= 0) return;
    const keep = this.query.limit + 1;
    if (this.rows.length === keep && this.order(row, this.rows[keep - 1]) >= 0) return;
    let low = 0, high = this.rows.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.order(this.rows[middle], row) < 0) low = middle + 1;
      else high = middle;
    }
    this.rows.splice(low, 0, row);
    if (this.rows.length > keep) this.rows.pop();
  }
  /** The page's ids in order, and the row the next page continues after (null: no more). */
  page() {
    const more = this.rows.length > this.query.limit;
    const rows = this.rows.slice(0, this.query.limit);
    return {
      ids: rows.map(row => row.id),
      last: more ? rows[rows.length - 1] : null,
      groups: this.query.groupField === null ? undefined
        : [...this.groups].map(([value, count]) => ({ value, count })).sort((a, b) => a.value === null ? 1 : b.value === null ? -1 : a.value < b.value ? -1 : 1),
      sums: this.query.sumFields.length ? [...this.sums.values()].sort((a, b) => a.fieldId < b.fieldId ? -1 : a.fieldId > b.fieldId ? 1 : a.currency < b.currency ? -1 : 1)
        .map(sum => ({ fieldId: sum.fieldId, currency: sum.currency, amount: Number(sum.total) / sum.scale })) : undefined,
    };
  }
}
