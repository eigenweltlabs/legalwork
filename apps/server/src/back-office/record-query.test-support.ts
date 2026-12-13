// Generated directories and queries for the record query, and the answer it must give:
// every record of the type the reader may read, filtered, searched and sorted with the
// record table's own functions (record-query.test.ts on this computer, record-query.fixture.ts
// against the firm's data service).
import {
  BackOfficeObjectSchema,
  BackOfficeRecordQuerySchema,
  backOfficeCollator,
  backOfficeDisplay,
  backOfficeFilterOperators,
  backOfficeQueryAnd,
  backOfficeQueryFilters,
  backOfficeSearchMatches,
  backOfficeSearchTerm,
  compareBackOfficeDisplay,
  compileBackOfficeFilters,
  sumBackOfficeMoney,
  BackOfficeMoneySchema,
  type BackOfficeField,
  type BackOfficeFilterCondition,
  type BackOfficeModel,
  type BackOfficeObject,
  type BackOfficeRecord,
  type BackOfficeRecordQuery,
  type BackOfficeRecordQueryInput,
  type BackOfficeSharing,
  type BackOfficeValue,
} from "./schema.js";
import type { BackOfficeActor } from "./schema.js";
import { PROJECT_CONTENT_TYPES, type BackOfficeStore } from "./store.js";

export type Random = () => number;
/** A seeded generator (mulberry32). */
export function seeded(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(random: Random, items: readonly T[]): T => items[Math.floor(random() * items.length)];
const some = <T>(random: Random, items: readonly T[], most = 3) => [...new Set(Array.from({ length: Math.floor(random() * (most + 1)) }, () => pick(random, items)))];
/** A UUID from the generator, so a seed always makes the same directory. */
const uuid = (random: Random) => {
  const hex = Array.from({ length: 32 }, () => Math.floor(random() * 16).toString(16));
  hex[12] = "4";
  hex[16] = "89ab"[Math.floor(random() * 4)];
  return `${hex.slice(0, 8).join("")}-${hex.slice(8, 12).join("")}-${hex.slice(12, 16).join("")}-${hex.slice(16, 20).join("")}-${hex.slice(20).join("")}`;
};

/** A type with a field of every kind, private and finance ones too, and a `matter` (readable only with its matter). */
export function withProbes(model: BackOfficeModel): BackOfficeModel {
  const field = (id: string, type: BackOfficeField["type"], extra: Partial<BackOfficeField> = {}) => ({ id, label: id, type, ...extra });
  const probes = BackOfficeObjectSchema.parse({ id: "probes", label: "Probe", plural: "Probes", fields: [
    field("name", "text", { required: true }), field("email", "email"), field("amount", "number"), field("fee", "currency", { visibility: "finance" }),
    field("day", "date"), field("at", "datetime"), field("done", "boolean"), field("stage", "select", { options: ["Neu", "Laufend", "Fertig"] }),
    field("tags", "multiselect", { options: ["A", "B", "C"] }), field("notes", "textList"), field("links", "linkList"),
    field("matter", "relation", { target: "matters" }), field("clients", "relation", { target: "clients", multiple: true }),
    field("files", "file", { multiple: true }), field("secret", "text", { visibility: "private" }), field("internal", "text", { visibility: "finance" }),
  ] });
  return { ...model, objects: [...model.objects, probes] };
}

export const QUERY_USERS = ["owner", "ada", "tim"] as const;
const NAMES = ["Akte 2", "akte 10", "Akte 10", "Äkte 9", "Zeta", "zeta", "Müller", "Mueller", " Space", "10", "9", "a-b", "Ölberg", "éclair", "Eclair", "Akte 2"];
const TEXTS = ["Akte", "zeta", "ÄKTE", "Müller", "x", "10", "", "  padded  "];
const NUMBERS = [-10, -5, 0, 1.25, 1.5, 2, 10];
const DATES = ["2023-12-31", "2024-01-05", "2024-01-10", "2024-02-29"];
const TIMES = ["2024-01-05T09:00:00.000Z", "2024-01-05T10:00:00+01:00", "2024-01-06T00:00:00.000Z", "2023-12-31T23:59:59.000Z"];
const SEARCHES = ["akte", "ZETA", "ä", "10", "a", "@x", "  akte 1 ", "eclair", "ü", "neu", "https"];

export type GeneratedDirectory = { model: BackOfficeModel; records: BackOfficeRecord[] };
/**
 * A directory of every type the query is asked for: shared with the firm, only with their owner,
 * with one person (to view or edit), with a group (nobody), following; archived ones; links to
 * records others may not read and (unless `firm`) to records that are not there. `firm`: what a
 * firm accepts from its members (links only to active records the writer reads, no files, no time entries,
 * every owner's records sent by them).
 */
export function generateDirectory(random: Random, base: BackOfficeModel, options: { firm?: boolean; users?: readonly string[]; scale?: number } = {}): GeneratedDirectory {
  const model = withProbes(base), users = options.users ?? QUERY_USERS, scale = options.scale ?? 1;
  const at = "2024-01-01T00:00:00.000Z";
  const records: BackOfficeRecord[] = [];
  const firmWide: BackOfficeSharing = { entries: [{ kind: "firm", role: "edit" }], follows: false };
  const sharingOf = (owner: string, objectId: string): BackOfficeSharing => {
    const roll = random(), other = pick(random, users.filter(user => user !== owner));
    if (roll < 0.55) return firmWide;
    if (roll < 0.65) return { entries: [], follows: objectId === "projects" };
    if (roll < 0.75) return { entries: [{ kind: "user", id: other, role: "view" }], follows: false };
    if (roll < 0.85) return { entries: [{ kind: "user", id: other, role: "edit" }], follows: false };
    if (roll < 0.9) return { entries: [{ kind: "group", id: "partners", role: "edit" }], follows: false };
    return { entries: [], follows: true };
  };
  /** Targets the record's owner reads (at the firm the writer must), or anything (and, on a computer, missing records). */
  const target = (objectId: string, owner: string) => {
    const candidates = records.filter(record => record.objectId === objectId && (!options.firm || !record.archivedAt && (record.ownerId === owner || record.sharing?.entries.some(entry => entry.kind === "firm"))));
    return !options.firm && random() < 0.08 ? uuid(random) : candidates.length ? pick(random, candidates).id : undefined;
  };
  const add = (objectId: string, count: number, values: (owner: string) => Record<string, BackOfficeValue | undefined>) => {
    for (let index = 0; index < Math.round(count * scale); index++) {
      const owner = options.firm && random() < 0.6 ? users[0] : pick(random, users);
      const sharing = sharingOf(owner, objectId);
      const defined = Object.fromEntries(Object.entries(values(owner)).filter((entry): entry is [string, BackOfficeValue] => entry[1] !== undefined));
      records.push({
        id: uuid(random), objectId, values: defined, sourceId: null, revision: 1, schemaRevision: model.revision, ownerId: owner, createdAt: at, updatedAt: at,
        archivedAt: random() < 0.2 ? at : null, sharing, access: sharing.entries.some(entry => entry.kind === "firm") ? "org" : "members",
        members: sharing.entries.flatMap(entry => entry.kind === "user" ? [entry.id] : []),
      });
    }
  };
  const name = () => pick(random, NAMES) + (random() < 0.3 ? ` ${Math.floor(random() * 30)}` : "");
  const maybe = <T>(value: () => T, chance = 0.7) => random() < chance ? value() : undefined;
  const ids = (objectId: string, owner: string) => some(random, [0, 1, 2]).flatMap(() => target(objectId, owner) ?? []);
  add("people", 12, () => ({ name: name(), email: maybe(() => pick(random, ["a@x.de", "B@x.de", "c@y.de"])), active: maybe(() => random() < 0.5) }));
  add("companies", 6, () => ({ name: name(), domain: maybe(() => pick(random, TEXTS)) }));
  add("clients", 15, owner => ({ name: name(), company: maybe(() => target("companies", owner)), person: maybe(() => target("people", owner)), clientNumber: maybe(() => pick(random, ["10", "9", "K-1"])) }));
  add("matters", 40, owner => ({
    name: name(), fileNumber: maybe(() => pick(random, ["2024/10", "2024/9", "A 1"])), clients: maybe(() => ids("clients", owner)),
    status: maybe(() => pick(random, ["Intake", "Active", "Closed"])), leadLawyer: maybe(() => target("people", owner)), openedOn: maybe(() => pick(random, DATES)),
    claimValue: maybe(() => ({ amountMinor: pick(random, [-500, 0, 125, 150, 1000]), currency: pick(random, ["EUR", "USD"]) })), tags: options.firm ? undefined : maybe(() => some(random, ["Kartell", "Arbeit", "IT"])),
  }));
  add("projects", 10, owner => ({ name: name(), matters: maybe(() => ids("matters", owner)), clients: maybe(() => ids("clients", owner)) }));
  if (!options.firm) add("timeEntries", 25, owner => ({ name: name(), matter: maybe(() => target("matters", owner)), recordedMinutes: maybe(() => pick(random, [15, 30, 90])),
    hourlyRate: maybe(() => ({ amountMinor: 20000, currency: "EUR" })), privateNote: maybe(() => pick(random, TEXTS)) }));
  add("probes", 70, owner => ({
    name: name(), email: maybe(() => pick(random, ["a@x.de", "A@X.DE", "b@x.de"])), amount: maybe(() => pick(random, NUMBERS)),
    fee: maybe(() => ({ amountMinor: pick(random, [-250, 0, 125, 150, 1000]), currency: pick(random, ["EUR", "USD"]) })), day: maybe(() => pick(random, DATES)), at: maybe(() => pick(random, TIMES)),
    done: maybe(() => random() < 0.5), stage: maybe(() => pick(random, ["Neu", "Laufend", "Fertig"])), tags: maybe(() => some(random, ["A", "B", "C"])),
    notes: maybe(() => some(random, ["eins", "Zwei", "10"])), links: maybe(() => some(random, [{ label: "Akte", url: "https://x.de/1" }, { label: "Web", url: "https://y.de" }])),
    matter: maybe(() => target("matters", owner), 0.5), clients: maybe(() => ids("clients", owner)),
    secret: maybe(() => pick(random, TEXTS)), internal: maybe(() => pick(random, TEXTS)),
  }));
  if (!options.firm) for (const record of records) {
    if (record.objectId !== "probes" || random() < 0.7) continue;
    record.values.files = [{ id: uuid(random), recordId: record.id, fieldId: "files", name: pick(random, ["Vertrag.pdf", "akte.txt"]), size: 10, sha256: "a".repeat(64), contentType: "application/pdf" }];
  }
  return { model, records };
}

const TYPES = ["matters", "probes", "clients", "projects", "timeEntries"];
/** A query a reader may ask (no field they cannot see), of `objects` (default: every queried type). */
export function randomQuery(random: Random, model: BackOfficeModel, records: readonly BackOfficeRecord[], finance: boolean, objects = TYPES): BackOfficeRecordQueryInput {
  const objectId = pick(random, objects), object = model.objects.find(item => item.id === objectId)!;
  const fields = object.fields.filter(field => field.visibility === "normal" || field.visibility === "finance" && finance);
  const of = (objectId: string) => records.filter(record => record.objectId === objectId).map(record => record.id);
  const value = (field: BackOfficeField): BackOfficeFilterCondition["values"][number] => {
    if (field.type === "number") return pick(random, NUMBERS);
    if (field.type === "currency") return { amountMinor: pick(random, [-250, 0, 125, 150, 1000]), currency: pick(random, ["EUR", "USD"]) };
    if (field.type === "date") return pick(random, DATES);
    if (field.type === "datetime") return pick(random, TIMES);
    if (field.type === "boolean") return random() < 0.5;
    if (field.type === "select" || field.type === "multiselect") return pick(random, field.options) ?? "x";
    if (field.type === "relation") return pick(random, of(field.target ?? "").concat("00000000-0000-4000-8000-000000000000"));
    return pick(random, ["akte", "Zeta", "x", "ü", "10", "https", ".pdf", "eins", "@x"]);
  };
  const condition = (): BackOfficeFilterCondition => {
    const field = pick(random, fields), operator = pick(random, backOfficeFilterOperators(field));
    const empty = operator === "empty" || operator === "not_empty", several = operator === "is" || operator === "is_not";
    return { fieldId: field.id, operator, values: empty ? [] : Array.from({ length: several && random() < 0.3 ? 2 : 1 }, () => value(field)) };
  };
  const groups = fields.filter(field => field.type === "select" || field.type === "relation" && !field.multiple);
  const typeIds = of(object.id);
  return {
    objectId: object.id,
    archived: random() < 0.25,
    query: random() < 0.3 ? pick(random, SEARCHES) : "",
    ...(random() < 0.6 ? { filterCriteria: { mode: random() < 0.7 ? "all" : "any", conditions: Array.from({ length: 1 + Math.floor(random() * 3) }, condition) } }
      : random() < 0.1 ? { filters: { [pick(random, fields).id]: null } } : {}),
    sortField: random() < 0.4 ? "name" : pick(random, fields).id,
    sortDirection: random() < 0.5 ? "asc" : "desc",
    ...(random() < 0.1 && typeIds.length ? { ids: some(random, typeIds, 8).concat("00000000-0000-4000-8000-000000000001") } : {}),
    ...(random() < 0.25 && groups.length ? { groupField: pick(random, groups).id } : {}),
    limit: pick(random, [1, 2, 5, 13, 50]),
  };
}

/**
 * What the table shows for this query: `readable` is every record the reader may read, trimmed
 * (store.records, or what the firm serves them), of every type, active and archived.
 */
export function referenceQuery(object: BackOfficeObject, readable: readonly BackOfficeRecord[], input: BackOfficeRecordQueryInput) {
  const query: BackOfficeRecordQuery = BackOfficeRecordQuerySchema.parse(input);
  const named = new Map(readable.filter(record => !record.archivedAt || query.archived && record.objectId === object.id).map(record => [record.id, record]));
  const fields = new Map(object.fields.map(field => [field.id, field]));
  const display = (record: BackOfficeRecord, fieldId: string) => backOfficeDisplay(fields.get(fieldId), record.values[fieldId], id => named.get(id)?.values.name);
  const criteria = backOfficeQueryFilters(query), matches = compileBackOfficeFilters(object, criteria), term = backOfficeSearchTerm(query.query), and = backOfficeQueryAnd(object, query);
  const collator = backOfficeCollator();
  const rows = readable.filter(record => record.objectId === object.id && Boolean(record.archivedAt) === query.archived)
    .sort((a, b) => a.id < b.id ? -1 : 1)
    .filter(record => (!query.ids || query.ids.includes(record.id)) && (!criteria.conditions.length || matches(record)) && and(record)
      && (!term || backOfficeSearchMatches(object, term, id => display(record, id))))
    .sort((a, b) => {
      const order = compareBackOfficeDisplay(collator, display(a, query.sortField), display(b, query.sortField), a.values[query.sortField], b.values[query.sortField]);
      return query.sortDirection === "asc" ? order : -order;
    });
  const groups = new Map<string | null, number>();
  if (query.groupField) for (const record of rows) {
    const value = record.values[query.groupField];
    const key = typeof value === "string" && value ? value : value ? undefined : null;
    if (key !== undefined) groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const sums = query.sumFields.flatMap(fieldId => {
    const amounts = rows.flatMap(record => { const money = BackOfficeMoneySchema.safeParse(record.values[fieldId]); return money.success ? [money.data] : []; });
    return [...new Set(amounts.map(amount => amount.currency))].sort().map(currency => ({ fieldId, currency, amount: sumBackOfficeMoney(amounts.filter(amount => amount.currency === currency)) }));
  }).sort((a, b) => a.fieldId < b.fieldId ? -1 : a.fieldId > b.fieldId ? 1 : 0);
  return { ids: rows.map(record => record.id), groups: query.groupField ? Object.fromEntries([...groups].map(([key, count]) => [String(key), count])) : undefined, sums };
}

/** Every page of a query put together. */
export async function allPages(input: BackOfficeRecordQueryInput, ask: (input: BackOfficeRecordQueryInput) => Promise<{ records: { id: string }[]; nextCursor: string | null; total: number; groups?: { value: string | null; count: number }[]; sums?: { fieldId: string; currency: string; amount: number }[] }>) {
  const ids: string[] = [];
  let cursor: string | null = null, total = -1, groups: Record<string, number> | undefined, pages = 0, sums: { fieldId: string; currency: string; amount: number }[] | undefined;
  do {
    const page = await ask({ ...input, cursor });
    ids.push(...page.records.map(record => record.id));
    if (total >= 0 && page.total !== total) throw new Error("The total changed between pages.");
    total = page.total;
    groups = page.groups && Object.fromEntries(page.groups.map(group => [String(group.value), group.count]));
    sums = page.sums;
    cursor = page.nextCursor;
    if (++pages > 1000) throw new Error("Too many pages.");
  } while (cursor);
  return { ids, total, groups, sums };
}

/** Every record this reader may read, type by type (store.records reads one type: no code reads a whole directory at once). */
export function everyRecord(store: Pick<BackOfficeStore, "model" | "records">, scope: string, actor: BackOfficeActor, archived = false) {
  // Tasks and calendar entries are the app's content, not directory records.
  return store.model(scope).objects.filter(object => !PROJECT_CONTENT_TYPES.includes(object.id)).flatMap(object => store.records(scope, actor, object.id, archived));
}
