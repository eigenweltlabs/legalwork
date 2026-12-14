// Reads at the firm (step 10c): its record query, as the signed-in member reads it. Low level: nothing here syncs.
import { ensureFreshPlatformToken } from "../eigenwelt-refresh.js";
import { intakeRequest, requireIntakeClient, type IntakeClient } from "../eigenwelt-intake.js";
import type { ServerConfig } from "../types.js";
import { connectedBackOfficePrincipal, requireBackOfficePrincipal } from "./accounts.js";
import { BACK_OFFICE_QUERY_MAX, BackOfficeRecordPageSchema, BackOfficeRecordQuerySchema, type BackOfficeRecord, type BackOfficeRecordPage, type BackOfficeRecordQuery } from "./schema.js";
import { backOfficeStore } from "./store.js";
import { z } from "zod";
import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { ApiError } from "../errors.js";
import { timeMemberContactId } from "./time-member-identity.js";
import { ONLINE_BILLING_OBJECTS, billingDown, billingOffline, isUnreachable } from "./billing-online.js";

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

/** Ids asked of the firm in one request. */
const FIRM_IDS = 100;
/**
 * These records at the firm, of these billing types (default all): names other records link to. A type the member may not
 * read has none. One request per type and archive state asked (`archived`: only that state), stopping once all are found:
 * the firm's query takes one archive state, so a record of a known type costs at most 2 requests, one of an unknown type 8
 * (4 when the state is known), for up to 100 ids. A firm that took `archived: "any"` with `ids` would halve both.
 */
export async function firmBillingRecords(config: ServerConfig, ids: readonly string[], types = ONLINE_BILLING_OBJECTS, archived?: boolean) {
  const found = new Map<string, BackOfficeRecord>();
  for (const state of archived === undefined ? [false, true] : [archived])
    for (const objectId of types)
      for (let start = 0, rest = ids.filter(id => !found.has(id)); start < rest.length; start += FIRM_IDS) {
        const page = await firmRecordPage(config, BackOfficeRecordQuerySchema.parse({ objectId, archived: state, ids: rest.slice(start, start + FIRM_IDS), limit: FIRM_IDS }))
          .catch((error: unknown) => { if (error instanceof ApiError && error.status === 403) return null; throw error; });
        for (const record of page?.records ?? []) found.set(record.id, record);
      }
  return [...found.values()];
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
    throw isUnreachable(error) ? billingDown(error) : error;
  }
  return taken;
}

/** All records of a type at the firm in one archive state, page by page (an import checks its rows against them). */
export async function firmRecordsOf(config: ServerConfig, objectId: string, archived: boolean) {
  const records: BackOfficeRecord[] = [];
  let cursor: string | null = null;
  do {
    const page: BackOfficeRecordPage = await firmRecordPage(config, BackOfficeRecordQuerySchema.parse({ objectId, archived, limit: BACK_OFFICE_QUERY_MAX, cursor }));
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

/**
 * Read online: a member's time entries of a day at the firm whose timekeeper is their own contact, those a colleague
 * recorded for them included (this computer holds only those the firm echoes).
 */
export async function firmOwnTime(config: ServerConfig, scope: string, userId: string, date: string) {
  const records: BackOfficeRecord[] = [];
  let cursor: string | null = null;
  do {
    const page: BackOfficeRecordPage = await firmRecordPage(config, BackOfficeRecordQuerySchema.parse({ objectId: "timeEntries", limit: BACK_OFFICE_QUERY_MAX, cursor,
      filterCriteria: { mode: "all", conditions: [{ fieldId: "timekeeper", operator: "is", values: [timeMemberContactId(scope, userId)] }, { fieldId: "serviceDate", operator: "is", values: [date] }] } }));
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}
