import { describe, expect, test } from "bun:test";
import type { AppRecord, FieldDef, Value, WhereCondition } from "../types";
import { money } from "./money";
import { applyList, compareByField, foldText, isEmptyValue, matchesCondition, matchesSearch, matchesWhere, valueEquals } from "./query";

const CLIENT_A = "8a1c3f52-2b6d-4c55-9b1e-1f0a6e2d3c41";
const CLIENT_B = "0b9e7d64-5a3c-4f21-8e6d-7c2b1a0f9e83";
const FILE = { id: "f1", name: "Engagement letter.pdf", size: 1200, contentType: "application/pdf" };

function record(id: string, values: Record<string, Value>, extra: Partial<AppRecord> = {}): AppRecord {
  return { id, objectId: "matters", values, createdAt: "2026-01-01T09:00:00.000Z", updatedAt: "2026-01-01T09:00:00.000Z", archived: false, ownerId: "u1", ...extra };
}

const field = (id: string, type: FieldDef["type"], extra: Partial<FieldDef> = {}): FieldDef => ({ id, label: id, type, required: false, options: [], multiple: false, ...extra });

const FIELDS: FieldDef[] = [
  field("name", "text"), field("email", "email"), field("hours", "number"), field("fee", "currency"), field("openedOn", "date"),
  field("dueAt", "datetime"), field("billable", "boolean"), field("status", "select"), field("areas", "multiselect"),
  field("notes", "textList"), field("links", "linkList"), field("client", "relation", { target: "clients" }),
  field("parties", "relation", { target: "clients", multiple: true }), field("files", "file"),
];
const NAMES: Record<string, string> = { [CLIENT_A]: "Müller GmbH", [CLIENT_B]: "Nordwind AG" };
const lookup = { fields: FIELDS, relatedName: (_objectId: string, id: string) => NAMES[id], locale: "de" };

const alpha = record("a", {
  name: "Alpha lease", email: "alpha@example.com", hours: 12.5, fee: money(1250.5, "EUR"), openedOn: "2026-03-02", dueAt: "2026-03-10T14:30:00.000Z",
  billable: true, status: "Open", areas: ["Real estate", "Tax"], notes: ["Call landlord", "Check §5"], links: [{ label: "Register", url: "https://register.example" }],
  client: CLIENT_A, parties: [CLIENT_A, CLIENT_B], files: [FILE],
});
const beta = record("b", {
  name: "Beta merger", email: null, hours: 3, fee: money(99, "USD"), openedOn: "2025-11-20", dueAt: null, billable: false, status: "Closed",
  areas: ["M&A"], notes: [], links: [], client: CLIENT_B, parties: [CLIENT_B], files: [],
}, { createdAt: "2025-11-20T08:00:00.000Z" });
const gamma = record("c", { name: "Éclair dispute", hours: 0, status: "", areas: null, client: null });
const all = [alpha, beta, gamma];
const ids = (records: AppRecord[]) => records.map((item) => item.id);
const where = (condition: Record<string, WhereCondition>) => ids(all.filter((item) => matchesWhere(item, condition)));

describe("isEmptyValue and valueEquals", () => {
  test("empty is null, missing, blank text or an empty list; false and 0 are values", () => {
    for (const value of [null, undefined, "", "  ", []]) expect(isEmptyValue(value)).toBe(true);
    for (const value of [false, 0, "x", ["x"], money(0)]) expect(isEmptyValue(value)).toBe(false);
  });

  test("an empty filter value matches empty fields", () => {
    expect(valueEquals(undefined, null)).toBe(true);
    expect(valueEquals([], "")).toBe(true);
    expect(valueEquals("x", null)).toBe(false);
  });

  test("an untouched switch counts as off", () => {
    expect(valueEquals(null, false)).toBe(true);
    expect(valueEquals(undefined, true)).toBe(false);
  });

  test("text against a multiple field is membership", () => {
    expect(valueEquals(["Tax", "M&A"], "Tax")).toBe(true);
    expect(valueEquals(["Tax"], "tax")).toBe(false);
  });

  test("a number against a currency compares the amount", () => {
    expect(valueEquals(money(1250.5), 1250.5)).toBe(true);
    expect(valueEquals(12.5, 12.5)).toBe(true);
    expect(valueEquals("12.5", 12.5)).toBe(false);
  });

  test("money equals money of the same amount and currency, also with an exact amount", () => {
    expect(valueEquals(money(10, "EUR"), money(10, "EUR"))).toBe(true);
    expect(valueEquals(money(10, "EUR"), money(10, "USD"))).toBe(false);
    expect(valueEquals(money(1.234, "KWD"), money(1.234, "KWD"))).toBe(true);
    expect(valueEquals(money(1.234, "KWD"), money(1.23, "KWD"))).toBe(false);
  });

  test("lists of text compare as sets; other lists by content", () => {
    expect(valueEquals(["a", "b"], ["b", "a"])).toBe(true);
    expect(valueEquals(["a", "b"], ["a"])).toBe(false);
    expect(valueEquals([{ label: "R", url: "https://r.example" }], [{ url: "https://r.example", label: "R" }])).toBe(true);
    expect(valueEquals([FILE], [{ ...FILE, size: 1 }])).toBe(false);
    expect(valueEquals("a", ["a"])).toBe(false);
  });
});

describe("where: plain values", () => {
  test("text, email, select, date, datetime", () => {
    expect(where({ name: "Alpha lease" })).toEqual(["a"]);
    expect(where({ email: "alpha@example.com" })).toEqual(["a"]);
    expect(where({ status: "Closed" })).toEqual(["b"]);
    expect(where({ openedOn: "2025-11-20" })).toEqual(["b"]);
    expect(where({ dueAt: "2026-03-10T14:30:00.000Z" })).toEqual(["a"]);
  });

  test("number, currency, boolean", () => {
    expect(where({ hours: 3 })).toEqual(["b"]);
    expect(where({ hours: 0 })).toEqual(["c"]);
    expect(where({ fee: 99 })).toEqual(["b"]);
    expect(where({ fee: money(1250.5, "EUR") })).toEqual(["a"]);
    expect(where({ billable: true })).toEqual(["a"]);
    expect(where({ billable: false })).toEqual(["b", "c"]);
  });

  test("multiselect, text list, single and multiple relation", () => {
    expect(where({ areas: "Tax" })).toEqual(["a"]);
    expect(where({ areas: ["Tax", "Real estate"] })).toEqual(["a"]);
    expect(where({ notes: "Call landlord" })).toEqual(["a"]);
    expect(where({ client: CLIENT_B })).toEqual(["b"]);
    expect(where({ parties: CLIENT_B })).toEqual(["a", "b"]);
  });

  test("link and file lists by content", () => {
    expect(where({ links: [{ label: "Register", url: "https://register.example" }] })).toEqual(["a"]);
    expect(where({ files: [FILE] })).toEqual(["a"]);
  });

  test("null and empty values", () => {
    expect(where({ client: null })).toEqual(["c"]);
    expect(where({ email: null })).toEqual(["b", "c"]);
    expect(where({ notes: [] })).toEqual(["b", "c"]);
    expect(where({ status: "" })).toEqual(["c"]);
  });

  test("every field of the filter must match", () => {
    expect(where({ status: "Open", billable: true })).toEqual(["a"]);
    expect(where({ status: "Open", billable: false })).toEqual([]);
    expect(where({})).toEqual(["a", "b", "c"]);
  });
});

describe("where: operators", () => {
  test("not", () => {
    expect(where({ status: { not: "Open" } })).toEqual(["b", "c"]);
    expect(where({ areas: { not: "Tax" } })).toEqual(["b", "c"]);
    expect(where({ client: { not: null } })).toEqual(["a", "b"]);
    expect(where({ billable: { not: true } })).toEqual(["b", "c"]);
    expect(where({ fee: { not: money(99, "USD") } })).toEqual(["a", "c"]);
  });

  test("in", () => {
    expect(where({ status: { in: ["Open", "Closed"] } })).toEqual(["a", "b"]);
    expect(where({ hours: { in: [0, 3] } })).toEqual(["b", "c"]);
    expect(where({ areas: { in: ["M&A", "Tax"] } })).toEqual(["a", "b"]);
    expect(where({ client: { in: [CLIENT_A, null] } })).toEqual(["a", "c"]);
    expect(where({ status: { in: [] } })).toEqual([]);
  });

  test("contains: text in any value, case and accents ignored", () => {
    expect(where({ name: { contains: "LEASE" } })).toEqual(["a"]);
    expect(where({ name: { contains: "eclair" } })).toEqual(["c"]);
    expect(where({ email: { contains: "@example" } })).toEqual(["a"]);
    expect(where({ areas: { contains: "estate" } })).toEqual(["a"]);
    expect(where({ notes: { contains: "§5" } })).toEqual(["a"]);
    expect(where({ links: { contains: "register.example" } })).toEqual(["a"]);
    expect(where({ files: { contains: "engagement" } })).toEqual(["a"]);
    expect(where({ hours: { contains: "12" } })).toEqual(["a"]);
    expect(where({ fee: { contains: "1250" } })).toEqual(["a"]);
    expect(where({ name: { contains: "" } })).toEqual(["a", "b", "c"]);
  });

  test("ranges on numbers and amounts", () => {
    expect(where({ hours: { gt: 3 } })).toEqual(["a"]);
    expect(where({ hours: { gte: 3 } })).toEqual(["a", "b"]);
    expect(where({ hours: { lt: 3 } })).toEqual(["c"]);
    expect(where({ hours: { lte: 3, gte: 0 } })).toEqual(["b", "c"]);
    expect(where({ hours: { gt: "3" } })).toEqual(["a"]);
    expect(where({ fee: { gte: 100 } })).toEqual(["a"]);
    expect(where({ fee: { lt: 100 } })).toEqual(["b"]);
  });

  test("ranges on dates and date-times compare as ISO text", () => {
    expect(where({ openedOn: { gte: "2026-01-01" } })).toEqual(["a"]);
    expect(where({ openedOn: { lt: "2026-01-01" } })).toEqual(["b"]);
    expect(where({ openedOn: { gte: "2025-01-01", lte: "2026-12-31" } })).toEqual(["a", "b"]);
    expect(where({ dueAt: { gt: "2026-03-10" } })).toEqual(["a"]);
    expect(where({ dueAt: { lt: "2026-03-10T14:00:00.000Z" } })).toEqual([]);
  });

  test("a range never matches an empty value or one it cannot compare", () => {
    expect(where({ email: { gte: "a" } })).toEqual(["a"]);
    expect(where({ billable: { gte: 0 } })).toEqual([]);
    expect(where({ hours: { gt: "lots" } })).toEqual([]);
    expect(where({ hours: { gt: "" } })).toEqual([]);
    expect(where({ areas: { gte: "A" } })).toEqual([]);
  });

  test("empty", () => {
    expect(where({ client: { empty: true } })).toEqual(["c"]);
    expect(where({ client: { empty: false } })).toEqual(["a", "b"]);
    expect(where({ notes: { empty: true } })).toEqual(["b", "c"]);
    expect(where({ status: { empty: true } })).toEqual(["c"]);
    expect(where({ hours: { empty: true } })).toEqual([]);
    expect(where({ billable: { empty: true } })).toEqual(["c"]);
  });

  test("an unknown operator is an error that names the allowed ones", () => {
    // An app's filters are not type-checked when it is registered.
    expect(() => matchesCondition("x", JSON.parse('{ "eq": "x" }'))).toThrow(/"eq".*not, in, contains, empty/);
  });
});

describe("search", () => {
  test("every word somewhere in the record, folded", () => {
    expect(matchesSearch(alpha, "alpha TAX", lookup)).toBe(true);
    expect(matchesSearch(alpha, "alpha merger", lookup)).toBe(false);
    expect(matchesSearch(gamma, "ECLAIR", lookup)).toBe(true);
    expect(matchesSearch(alpha, "   ", lookup)).toBe(true);
  });

  test("relations are found by the related record's name, never by their ID", () => {
    expect(matchesSearch(alpha, "müller", lookup)).toBe(true);
    expect(matchesSearch(beta, "nordwind", lookup)).toBe(true);
    expect(matchesSearch(alpha, CLIENT_A.slice(0, 8), lookup)).toBe(false);
  });

  test("without the model, ID-shaped text is skipped", () => {
    expect(matchesSearch(alpha, CLIENT_A.slice(0, 8))).toBe(false);
    expect(matchesSearch(alpha, "register.example")).toBe(true);
    expect(matchesSearch(alpha, "engagement")).toBe(true);
  });

  test("foldText drops accents and case", () => {
    expect(foldText("Éclair Müller")).toBe("eclair muller");
  });
});

describe("sort", () => {
  const sorted = (sort: string) => ids(applyList(all, { sort }, lookup));

  test("numbers and amounts by size, empty last both ways", () => {
    expect(sorted("hours")).toEqual(["c", "b", "a"]);
    expect(sorted("-hours")).toEqual(["a", "b", "c"]);
    expect(sorted("fee")).toEqual(["b", "a", "c"]);
    expect(sorted("-fee")).toEqual(["a", "b", "c"]);
  });

  test("text in the locale's order, dates, switches", () => {
    expect(sorted("name")).toEqual(["a", "b", "c"]);
    expect(sorted("-name")).toEqual(["c", "b", "a"]);
    expect(sorted("openedOn")).toEqual(["b", "a", "c"]);
    expect(sorted("billable")).toEqual(["b", "a", "c"]);
  });

  test("relations by the related name; record dates", () => {
    expect(sorted("client")).toEqual(["a", "b", "c"]);
    expect(sorted("-client")).toEqual(["b", "a", "c"]);
    expect(sorted("createdAt")).toEqual(["b", "a", "c"]);
  });

  test("numbers inside text sort naturally", () => {
    const files = [record("x", { name: "File 10" }), record("y", { name: "File 9" })];
    expect(ids([...files].sort(compareByField("name", false)))).toEqual(["y", "x"]);
  });
});

describe("applyList", () => {
  test("where, then search, then sort, then limit; the input stays as it is", () => {
    const input = [...all];
    const result = applyList(input, { where: { hours: { gte: 0 } }, search: "e", sort: "-hours", limit: 2 }, lookup);
    expect(ids(result)).toEqual(["a", "b"]);
    expect(input).toEqual(all);
  });

  test("a function filter and a function sort", () => {
    expect(ids(applyList(all, { where: (item) => item.id !== "a", sort: (left, right) => right.id.localeCompare(left.id) }))).toEqual(["c", "b"]);
  });

  test("limit takes whole, non-negative numbers only", () => {
    expect(applyList(all, { limit: 0 })).toEqual([]);
    expect(applyList(all, { limit: 1.7 }).length).toBe(1);
    expect(applyList(all, { limit: -1 }).length).toBe(3);
    expect(applyList(all, { limit: Number.NaN }).length).toBe(3);
  });
});
