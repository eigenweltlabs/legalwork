// Billing read online (step 10c): what is read at the firm, and what is shown when it cannot be reached.
import { BACK_OFFICE_QUERY_MAX, BackOfficeRecordPageSchema, BackOfficeRecordQuerySchema, type BackOfficeRecordPage, type BackOfficeRecordQuery } from "@legalwork/types/back-office-query";
import { ensureFreshPlatformToken } from "../eigenwelt-refresh.js";
import { intakeRequest, requireIntakeClient } from "../eigenwelt-intake.js";
import type { ServerConfig } from "../types.js";
import { connectedBackOfficePrincipal, requireBackOfficePrincipal } from "./accounts.js";
import { queryBackOfficeRecords } from "./record-query.js";
import { backOfficeRelationIds, type BackOfficeActor, type BackOfficeRecord } from "./schema.js";
import type { BackOfficeStore } from "./store.js";
import { syncBackOffice } from "./sync.js";
import { ApiError } from "../errors.js";
import { ONLINE_BILLING_OBJECTS, billingOffline, isUnreachable } from "./billing-online.js";

/** One page of the firm's record query (POST /api/back-office/query), as the signed-in member reads it. */
export async function firmRecordPage(config: ServerConfig, query: BackOfficeRecordQuery): Promise<BackOfficeRecordPage> {
  const principal = await connectedBackOfficePrincipal(config);
  if (!principal) throw billingOffline();
  await ensureFreshPlatformToken(config);
  return BackOfficeRecordPageSchema.parse(await intakeRequest(requireIntakeClient(await requireBackOfficePrincipal(config, principal)), "POST", "/api/back-office/query", query));
}

/** These records at the firm, of these billing types (default all): names other records link to. A type the member may not read has none. */
export async function firmBillingRecords(config: ServerConfig, ids: readonly string[], types = ONLINE_BILLING_OBJECTS) {
  const found = new Map<string, BackOfficeRecord>();
  for (const archived of [false, true])
    for (const objectId of types)
      for (let start = 0, rest = ids.filter(id => !found.has(id)); start < rest.length; start += BACK_OFFICE_QUERY_MAX) {
        const page = await firmRecordPage(config, BackOfficeRecordQuerySchema.parse({ objectId, archived, ids: rest.slice(start, start + BACK_OFFICE_QUERY_MAX), limit: BACK_OFFICE_QUERY_MAX }))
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
      return await firmRecordPage(config, query);
    } catch (error) {
      if (!isUnreachable(error)) throw error;
      if (query.objectId !== "timeEntries") throw billingOffline();
      return { ...queryBackOfficeRecords(store, scope, actor, query), billingOffline: true };
    }
  }
  const page = queryBackOfficeRecords(store, scope, actor, query);
  const fields = store.model(scope).objects.find(object => object.id === query.objectId)?.fields
    .filter(field => field.type === "relation" && field.target && ONLINE_BILLING_OBJECTS.includes(field.target)) ?? [];
  const named = new Set(page.records.flatMap(record => fields.flatMap(field => backOfficeRelationIds(record.values[field.id]))));
  const missing = page.restricted.filter(id => named.has(id) && !store.raw(scope, id));
  if (!missing.length) return page;
  const found = await firmBillingRecords(config, missing, [...new Set(fields.flatMap(field => field.target ?? []))]).catch((error: unknown) => {
    if (isUnreachable(error)) return [];
    throw error;
  });
  const ids = new Set(found.map(record => record.id));
  return { ...page, restricted: page.restricted.filter(id => !ids.has(id)), links: [...page.links, ...found.map(linkOf)] };
}
export const linkOf = (record: BackOfficeRecord) => ({ id: record.id, objectId: record.objectId,
  title: typeof record.values.name === "string" ? record.values.name : "", ...(record.archivedAt ? { archived: true as const } : {}) });
