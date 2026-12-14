// Billing read online (step 10c): what is read at the firm, and what is shown when it cannot be reached.
import { ensureFreshPlatformToken } from "../eigenwelt-refresh.js";
import { intakeRequest, requireIntakeClient, type IntakeClient } from "../eigenwelt-intake.js";
import type { ServerConfig } from "../types.js";
import { connectedBackOfficePrincipal, requireBackOfficePrincipal } from "./accounts.js";
import { queryBackOfficeRecords, readableRecordsById, readableRecordsOf } from "./record-query.js";
import { queryDirectoryRecords } from "./dashboard-query.js";
import type { BackOfficeDataQuery } from "@legalwork/types/views";
import { BACK_OFFICE_QUERY_MAX, type BackOfficeFilterCondition, BackOfficeRecordPageSchema, BackOfficeRecordQuerySchema, backOfficeRelationIds, type BackOfficeActor, type BackOfficeField, type BackOfficeObject, type BackOfficeRecord, type BackOfficeRecordPage, type BackOfficeRecordQuery } from "./schema.js";
import { backOfficeStore, type BackOfficeStore } from "./store.js";
import { syncBackOffice } from "./sync.js";
import { z } from "zod";
import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { scheduleOrgPolicySync } from "../org-policy.js";
import { ApiError } from "../errors.js";
import { BILLING_OFFLINE, ONLINE_BILLING_OBJECTS, billingOffline, isUnreachable } from "./billing-online.js";

export const firmBusy = () => new ApiError(429, "back_office_firm_busy", "Your firm's server is busy. Try again in a moment.");
/** A request to the firm; a 429 is asked once more after its Retry-After (at most 5 s), then answered as busy. */
export async function askFirm<T>(config: ServerConfig, ask: (client: IntakeClient) => Promise<T>): Promise<T> {
  const principal = await connectedBackOfficePrincipal(config);
  if (!principal) throw billingOffline();
  await ensureFreshPlatformToken(config);
  const client = requireIntakeClient(await requireBackOfficePrincipal(config, principal));
  const busy = (error: unknown) => error instanceof ApiError && error.status === 429;
  try {
    return await ask(client);
  } catch (error) {
    if (!busy(error)) throw error;
    const details = z.object({ retryAfter: z.number().nullable() }).safeParse(error instanceof ApiError ? error.details : null);
    await new Promise(resolve => setTimeout(resolve, Math.min(details.data?.retryAfter ?? 1, 5) * 1000));
    return await ask(client).catch((again: unknown) => { throw busy(again) ? firmBusy() : again; });
  }
}
/** How long a page read from the firm is reused. */
export const FIRM_READ_MS = 30_000;
const firmReads = new Map<string, { at: number; page: Promise<BackOfficeRecordPage> }>();
/** Forget every page read from the firm (tests; a sign-out). */
export const forgetFirmReads = () => firmReads.clear();
/**
 * One page of the firm's record query (POST /api/back-office/query), as the signed-in member reads it. The same query in
 * flight is asked once; its page is reused for FIRM_READ_MS, in memory only, for the same computer, member, directory,
 * replica and state of this computer's store: any write here (store.writes), another account or directory, or a sign-out
 * (no member) asks again.
 */
export async function firmRecordPage(config: ServerConfig, query: BackOfficeRecordQuery): Promise<BackOfficeRecordPage> {
  const principal = await connectedBackOfficePrincipal(config);
  if (!principal) { firmReads.clear(); throw billingOffline(); }
  const store = await backOfficeStore(config), scope = (await readEigenweltConnection(config)).account?.orgId ?? "";
  const key = JSON.stringify([config.configPath ?? "", principal, scope, store.replicaId(scope), store.writes, query]), now = Date.now();
  for (const [each, read] of firmReads) if (now - read.at >= FIRM_READ_MS) firmReads.delete(each);
  const known = firmReads.get(key);
  if (known) return known.page;
  const page = askFirm(config, client => intakeRequest(client, "POST", "/api/back-office/query", query)).then(answer => BackOfficeRecordPageSchema.parse(answer));
  firmReads.set(key, { at: now, page });
  page.catch(() => { if (firmReads.get(key)?.page === page) firmReads.delete(key); });
  return page;
}

/**
 * These records at the firm, of these billing types (default all): names other records link to. A type the member may not
 * read has none. One request per type and archive state asked (`archived`: only that state), stopping once all are found:
 * the firm's query takes one archive state, so a record of a known type costs at most 2 requests, one of an unknown type 8
 * (4 when the state is known). A firm that took `archived: "any"` with `ids` would halve both.
 */
export async function firmBillingRecords(config: ServerConfig, ids: readonly string[], types = ONLINE_BILLING_OBJECTS, archived?: boolean) {
  const found = new Map<string, BackOfficeRecord>();
  for (const state of archived === undefined ? [false, true] : [archived])
    for (const objectId of types)
      for (let start = 0, rest = ids.filter(id => !found.has(id)); start < rest.length; start += BACK_OFFICE_QUERY_MAX) {
        const page = await firmRecordPage(config, BackOfficeRecordQuerySchema.parse({ objectId, archived: state, ids: rest.slice(start, start + BACK_OFFICE_QUERY_MAX), limit: BACK_OFFICE_QUERY_MAX }))
          .catch((error: unknown) => { if (error instanceof ApiError && error.status === 403) return null; throw error; });
        for (const record of page?.records ?? []) found.set(record.id, record);
      }
  return [...found.values()];
}

/**
 * A record query in a directory that reads billing online: a billing type at the firm (offline: time entries as held
 * here, the member's own, marked `billingOffline`; the other billing types refused); any other type here, with the
 * names of the billing records it links to from the firm (offline: shown as records this computer does not hold).
 */
export async function onlineRecordQuery(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor, query: BackOfficeRecordQuery): Promise<BackOfficeRecordPage> {
  if (ONLINE_BILLING_OBJECTS.includes(query.objectId)) {
    // A time entry just made here reaches the firm first, so its list shows it.
    if (store.billingWaiting(scope)) await syncBackOffice(config);
    try {
      // A record with a change waiting to be sent shows as changed here: the firm's other rows as the firm has them.
      const page = await firmRecordPage(config, query), waiting = store.billingWaitingIds(scope);
      const changed = new Map(readableRecordsById(store, scope, actor, page.records.map(record => record.id).filter(id => waiting.has(id)), { archived: true }).map(record => [record.id, record]));
      return changed.size ? { ...page, records: page.records.map(record => changed.get(record.id) ?? record) } : page;
    } catch (error) {
      if (!isUnreachable(error)) throw error;
      if (query.objectId !== "timeEntries") throw billingOffline();
      return { ...unavailableOffline(store, scope, queryBackOfficeRecords(store, scope, actor, query), billingTargets(store, scope, query.objectId)), billingOffline: true };
    }
  }
  const page = queryBackOfficeRecords(store, scope, actor, query), fields = billingTargets(store, scope, query.objectId);
  const missing = missingBilling(store, scope, page, fields);
  if (!missing.length) return page;
  const found = await firmBillingRecords(config, missing, [...new Set(fields.flatMap(field => field.target ?? []))]).catch((error: unknown) => {
    if (isUnreachable(error)) return null;
    throw error;
  });
  if (!found) return { ...unavailableOffline(store, scope, page, fields), billingOffline: true };
  const ids = new Set(found.map(record => record.id));
  return { ...page, restricted: page.restricted.filter(id => !ids.has(id)), links: [...page.links, ...found.map(linkOf)] };
}
/** A type's relation fields to billing types. */
const billingTargets = (store: BackOfficeStore, scope: string, objectId: string) => store.model(scope).objects.find(object => object.id === objectId)?.fields
  .filter(field => field.type === "relation" && field.target && ONLINE_BILLING_OBJECTS.includes(field.target)) ?? [];
/** The billing records a page's rows link to that this computer does not hold. */
function missingBilling(store: BackOfficeStore, scope: string, page: BackOfficeRecordPage, fields: readonly BackOfficeField[]) {
  const named = new Set(page.records.flatMap(record => fields.flatMap(field => backOfficeRelationIds(record.values[field.id]))));
  return page.restricted.filter(id => named.has(id) && !store.raw(scope, id));
}
/** Without the firm, links to billing records not held are not Restricted: they are not available offline. */
function unavailableOffline(store: BackOfficeStore, scope: string, page: BackOfficeRecordPage, fields: readonly BackOfficeField[]): BackOfficeRecordPage {
  const missing = new Set(missingBilling(store, scope, page, fields));
  return missing.size ? { ...page, restricted: page.restricted.filter(id => !missing.has(id)), unavailable: [...missing] } : page;
}
export const linkOf = (record: BackOfficeRecord) => ({ id: record.id, objectId: record.objectId,
  title: typeof record.values.name === "string" ? record.values.name : "", ...(record.archivedAt ? { archived: true as const } : {}) });

/** At most this many entries of a billing type are read for one report. */
export const REPORT_CAP = 5000;
// Report filters (eq, ne, contains, in, exists) have no date range, so the cap names what does narrow a report.
export const reportTooLarge = () => new ApiError(422, "back_office_report_too_large", "This report covers too many entries. Narrow it to one matter or one person.");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** No record has this id: a filter by a name no record has keeps nothing. */
const NO_RECORD = "00000000-0000-0000-0000-000000000000";
/**
 * The report's filters the firm's query applies, as its conditions. Each keeps at least every entry the report keeps,
 * and the report filters the rows again as before:
 * - `eq` and `in` as "is" on text, email, select, status, number, date, datetime, boolean and relation fields (a relation by
 *   a record's id, or by a linked record's name, first resolved to ids here: `ids`);
 * - `contains` on text and email; `exists: false` as "empty".
 * Not applied at the firm: `ne`, `exists: true`, currency fields and fields the member cannot filter.
 */
export async function firmReportConditions(object: BackOfficeObject, query: BackOfficeDataQuery, ids: (target: string, names: string[]) => Promise<string[]>) {
  const conditions: BackOfficeFilterCondition[] = [];
  for (const filter of query.filters ?? []) {
    const field = object.fields.find(item => item.id === filter.field);
    if (!field || field.type === "currency") continue;
    const operands = filter.op === "in" ? (Array.isArray(filter.value) ? filter.value : []) : [filter.value].flat();
    const scalars = operands.filter((value): value is string | number | boolean => ["string", "number", "boolean"].includes(typeof value));
    if ((filter.op === "eq" || filter.op === "in") && scalars.length === operands.length && scalars.length && scalars.length <= 1000) {
      if (field.type === "relation" && field.target) {
        const strings = scalars.filter((value): value is string => typeof value === "string");
        const named = strings.filter(value => !UUID.test(value));
        const resolved = [...strings.filter(value => UUID.test(value)), ...named.length ? await ids(field.target, named) : []];
        conditions.push({ fieldId: field.id, operator: "is", values: resolved.length ? [...new Set(resolved)].slice(0, 1000) : [NO_RECORD] });
      } else if (["text", "email", "select", "number", "date", "datetime", "boolean"].includes(field.type))
        conditions.push({ fieldId: field.id, operator: "is", values: scalars });
    } else if (filter.op === "contains" && ["text", "email"].includes(field.type) && typeof filter.value === "string" && filter.value)
      conditions.push({ fieldId: field.id, operator: "contains", values: [filter.value] });
    else if (filter.op === "exists" && filter.value === false) conditions.push({ fieldId: field.id, operator: "empty", values: [] });
  }
  return conditions;
}
/**
 * A report's rows of a billing type, read at the firm page by page with the filters it applies (firmReportConditions);
 * above REPORT_CAP none are read.
 */
async function firmReportRows(config: ServerConfig, object: BackOfficeObject, query: BackOfficeDataQuery, ids: (target: string, names: string[]) => Promise<string[]>) {
  const conditions = await firmReportConditions(object, query, ids);
  const base = { objectId: object.id, filterCriteria: conditions.length ? { mode: "all" as const, conditions } : null };
  const states = query.includeArchived ? [false, true] : [false];
  const totals = await Promise.all(states.map(archived => firmRecordPage(config, BackOfficeRecordQuerySchema.parse({ ...base, archived, limit: 1 }))));
  if (totals.reduce((sum, page) => sum + page.total, 0) > REPORT_CAP) throw reportTooLarge();
  const walk = async () => {
    const rows: BackOfficeRecord[] = [];
    for (const archived of states)
      for (let cursor: string | null = null, first = true; first || cursor; first = false) {
        const page = await firmRecordPage(config, BackOfficeRecordQuerySchema.parse({ ...base, archived, limit: BACK_OFFICE_QUERY_MAX, cursor }));
        rows.push(...page.records);
        if (rows.length > REPORT_CAP) throw reportTooLarge();
        cursor = page.nextCursor;
      }
    return rows;
  };
  // A cursor from before a finance or model change: the walk starts again, once.
  return walk().catch((error: unknown) => {
    if (error instanceof ApiError && error.code === "back_office_query_cursor") return walk();
    throw error;
  });
}

/**
 * A report (/dashboard-query) in a directory that reads billing online: calculated here as before (queryDirectoryRecords),
 * with the rows of a billing type and the billing records others link to read at the firm. Offline: time entries as held
 * here (the member's own), with the sentence in `billingOffline`; the other billing types refused with it.
 */
export async function onlineReport(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor, query: BackOfficeDataQuery, links: boolean) {
  const model = store.model(scope), object = model.objects.find(item => item.id === query.objectId && !item.archived);
  const here = (objectId: string) => [...readableRecordsOf(store, scope, actor, objectId), ...query.includeArchived ? readableRecordsOf(store, scope, actor, objectId, { archived: true }) : []];
  let rows: BackOfficeRecord[] | null = null, offline = false;
  // The type's own checks first (finance, an internal or unknown type), before anything is read at the firm.
  queryDirectoryRecords(model, actor, () => [], { ...query, filters: [], metrics: [] });
  if (object && ONLINE_BILLING_OBJECTS.includes(object.id)) {
    // /dashboard-query synced before (a time entry made here is at the firm).
    // A linked record's name: the ids of the records of that name (held here, or at the firm for a billing type).
    const ids = async (target: string, names: string[]) => {
      const wanted = new Set(names);
      if (store.billingOnline(scope) && ONLINE_BILLING_OBJECTS.includes(target)) return [...(await firmNamesTaken(config, target, names, true)).values()];
      return [...readableRecordsOf(store, scope, actor, target), ...readableRecordsOf(store, scope, actor, target, { archived: true })]
        .filter(record => typeof record.values.name === "string" && wanted.has(record.values.name)).map(record => record.id);
    };
    rows = await firmReportRows(config, object, query, ids).catch((error: unknown) => {
      if (!isUnreachable(error)) throw error;
      if (object.id !== "timeEntries") throw billingOffline();
      offline = true;
      return here(object.id);
    });
  }
  // The billing records the rows link to: named from the firm by id; without the firm they are not available offline.
  // What is wanted, by the type the field links to: only those types are asked.
  const firm = new Map<string, BackOfficeRecord>(), wanted = new Map<string, string>();
  let unreachable = offline;
  const run = () => queryDirectoryRecords(model, actor, objectId => objectId === query.objectId && rows ? rows : here(objectId), query, links, id => {
    const target = store.raw(scope, id);
    return !target || !store.canRead(scope, target, actor, model);
  }, (objectId, ids) => {
    if (!ONLINE_BILLING_OBJECTS.includes(objectId)) return readableRecordsById(store, scope, actor, ids, { archived: query.includeArchived }).filter(record => record.objectId === objectId);
    for (const id of ids) if (!firm.has(id) && !store.raw(scope, id)) wanted.set(id, objectId);
    return [...ids].flatMap(id => firm.get(id) ?? readableRecordsById(store, scope, actor, [id], { archived: query.includeArchived }))
      .filter(record => record.objectId === objectId && (query.includeArchived || !record.archivedAt));
  }, id => unreachable && wanted.has(id));
  let result = run();
  if (wanted.size && !offline) {
    const found = await firmBillingRecords(config, [...wanted.keys()], [...new Set(wanted.values())], query.includeArchived ? undefined : false)
      .catch((error: unknown) => { if (isUnreachable(error)) return null; throw error; });
    for (const record of found ?? []) firm.set(record.id, record);
    unreachable = !found;
    if (found?.length || unreachable) result = run();
  }
  return unreachable ? { ...result, billingOffline: BILLING_OFFLINE } : result;
}

const BillingMembersSchema = z.object({ revision: z.number().int().min(0), members: z.array(z.string()).nullable() });
/**
 * Who sees billing (the firm's `backOffice.billing`), for the billing settings: `admin: false` for a member who is not
 * a firm administrator (the setting is not shown); for an administrator the firm's revision and members (null: everyone).
 */
export async function firmBillingMembers(config: ServerConfig, scope: string, change?: unknown) {
  const connection = await readEigenweltConnection(config);
  if (scope === "local" || connection.account?.orgId !== scope || connection.account.orgRole !== "org:admin") {
    if (change === undefined) return { admin: false as const };
    throw new ApiError(403, "back_office_billing_admin_only", "Only a firm administrator can choose who sees billing.");
  }
  const answer = BillingMembersSchema.parse(await askFirm(config, client => change === undefined ? intakeRequest(client, "GET", "/api/back-office/billing-members")
    : intakeRequest(client, "PUT", "/api/back-office/billing-members", BillingMembersSchema.parse(change))));
  // Who has finance changed: this computer's grant and copy follow.
  if (change !== undefined) await scheduleOrgPolicySync(config, { force: true }).then(() => syncBackOffice(config)).catch(() => undefined);
  return { admin: true as const, ...answer };
}

/**
 * Read online, a billing record is written here as any record is: it is fetched from the firm first and held
 * (store.holdBilling), the normal save path writes it, and it goes once no change of it waits and the firm has it.
 * `ids` not held here, of `types` when the caller knows them. Offline: 503 back_office_billing_offline, never a 404 or a
 * change queued blind. A record the firm does not have (or the member may not read) is not held: the save path answers.
 */
export async function holdBilling(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor, ids: readonly unknown[], types: readonly string[] = ONLINE_BILLING_OBJECTS) {
  if (!store.billingOnline(scope)) return;
  const wanted = [...new Set(ids.filter((id): id is string => typeof id === "string" && UUID.test(id) && !store.raw(scope, id)))];
  const billing = types.filter(type => ONLINE_BILLING_OBJECTS.includes(type));
  if (!wanted.length || !billing.length) return;
  const found = await firmBillingRecords(config, wanted, billing).catch((error: unknown) => {
    throw isUnreachable(error) ? billingOffline() : error;
  });
  store.holdBilling(scope, actor, found);
}
/** The billing records a save links to anew (a link it already has needs nothing): held first. */
export async function holdLinkedBilling(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor, body: unknown) {
  if (!store.billingOnline(scope)) return;
  const draft = z.object({ id: z.string().optional(), objectId: z.string(), values: z.record(z.string(), z.unknown()).optional() }).safeParse(body);
  if (!draft.success || !draft.data.values) return;
  const existing = draft.data.id ? store.raw(scope, draft.data.id) : null;
  for (const field of billingTargets(store, scope, draft.data.objectId)) {
    const kept = new Set(backOfficeRelationIds(existing?.values[field.id]));
    const added = backOfficeRelationIds(draft.data.values[field.id]).filter(id => !kept.has(id));
    if (added.length && field.target) await holdBilling(config, store, scope, actor, added, [field.target]);
  }
}

/**
 * Read online: which of these names records of a billing type at the firm have (active ones; `archived` too), by id.
 * Offline: said so. The firm compares names loosely: only exact matches are kept.
 */
export async function firmNamesTaken(config: ServerConfig, objectId: string, names: readonly string[], archived = false) {
  const taken = new Map<string, string>(), all = [...new Set(names)].filter(name => name.length > 0 && name.length <= 16000), wanted = new Set(all);
  try {
    for (const state of archived ? [false, true] : [false])
      for (let start = 0; start < all.length; start += 1000) {
        let cursor: string | null = null;
        do {
          const page = await firmRecordPage(config, BackOfficeRecordQuerySchema.parse({ objectId, archived: state, limit: BACK_OFFICE_QUERY_MAX, cursor,
            filterCriteria: { mode: "all", conditions: [{ fieldId: "name", operator: "is", values: all.slice(start, start + 1000) }] } }));
          for (const record of page.records) if (typeof record.values.name === "string" && wanted.has(record.values.name)) taken.set(record.id, record.values.name);
          cursor = page.nextCursor;
        } while (cursor);
      }
  } catch (error) {
    throw isUnreachable(error) ? billingOffline() : error;
  }
  return taken;
}
