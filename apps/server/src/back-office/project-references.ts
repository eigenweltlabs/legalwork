import type { ProjectField } from "@legalwork/types/workspace";
import { matchesProjectReferenceFilters, projectReferenceFilterError } from "../project-schema.js";
import { ApiError } from "../errors.js";
import type { ServerConfig } from "../types.js";
import { backOfficeAccess, backOfficeDirectoryIdentity } from "./access.js";
import { backOfficeStore } from "./store.js";
import { BackOfficeRecordQuerySchema, backOfficeRecordUrl, backOfficeRelationIds, isInternalBackOfficeObject, type BackOfficeRecord } from "./schema.js";
import { queryBackOfficeRecords, readableRecordsById } from "./record-query.js";
import { firmBillingRecords, firmRecordPage } from "./firm-reads.js";
import { ONLINE_BILLING_OBJECTS, billingDown, billingDownMark, isUnreachable } from "./billing-online.js";

type ReferenceField = Extract<ProjectField, { type: "backoffice" }>;
function previousSelection(before: ProjectField[], field: ReferenceField) {
  const previous = before.find(previous => previous.id === field.id);
  return previous?.type === "backoffice" && previous.objectId === field.objectId && previous.value?.directoryId === field.value?.directoryId
    ? previous.value?.recordIds ?? [] : [];
}
export async function projectReferenceDirectory(config: ServerConfig, team?: boolean) {
  const { scope, actor } = await backOfficeAccess(config, team);
  const store = await backOfficeStore(config), directoryId = await backOfficeDirectoryIdentity(config, scope, store);
  const model = store.model(scope);
  store.requireAccount(scope, actor);
  const linked = (record: BackOfficeRecord) => ({ ...record, url: backOfficeRecordUrl(record) });
  // Read online (billing-reads.ts): billing records not held here, fetched from the firm for this context.
  const billing = new Map<string, ReturnType<typeof linked>>();
  let billingError: unknown = null;
  const context = {
    scope, actor, store, directoryId, model,
    /** The firm could not be reached for billing records this context needed. */
    billingOffline: false,
    /** Why (isUnreachable): offline, or billing not offered by the firm. */
    get billingError() { return billingError; },
    /** The active records of these ids the actor reads, with their url, as the whole directory lists them (and the firm's billing records fetched). */
    records: (ids: Iterable<string>) => {
      const all = [...ids], held = readableRecordsById(store, scope, actor, all).map(linked), found = new Set(held.map(record => record.id));
      return [...held, ...all.flatMap(id => found.has(id) ? [] : billing.get(id) ?? [])];
    },
    /** Read online: fetch these ids of these billing types from the firm, for `records`. */
    async fetchBilling(ids: Iterable<string>, types: readonly string[] = ONLINE_BILLING_OBJECTS) {
      const wanted = [...new Set(ids)].filter(id => !billing.has(id) && !store.raw(scope, id)), kinds = types.filter(type => ONLINE_BILLING_OBJECTS.includes(type));
      if (!store.billingOnline(scope) || !wanted.length || !kinds.length || (!actor.finance && !kinds.includes("timeEntries"))) return;
      try {
        for (const record of await firmBillingRecords(config, wanted, kinds)) if (!record.archivedAt) billing.set(record.id, linked(record));
      } catch (error) {
        if (!isUnreachable(error)) throw error;
        context.billingOffline = true;
        billingError = error;
      }
    },
    /** A type's active records the actor reads that the search and filters find, page by page (the record query). */
    *ofType(objectId: string, query = "", filterCriteria?: ReferenceField["filters"]) {
      let cursor: string | null = null;
      do {
        const page = queryBackOfficeRecords(store, scope, actor, { objectId, query, limit: 200, cursor, ...filterCriteria?.conditions.length ? { filterCriteria } : {} });
        for (const record of page.records) yield linked(record);
        cursor = page.nextCursor;
      } while (cursor);
    },
  };
  return context;
}
function referenceObject(context: Awaited<ReturnType<typeof projectReferenceDirectory>>, field: ReferenceField) {
  const object = context.model.objects.find(object => object.id === field.objectId && !object.archived && !isInternalBackOfficeObject(object.id, context.model));
  if (!object || (!context.actor.finance && ["feeAgreements", "billingItems", "invoices"].includes(object.id)))
    throw new ApiError(400, "project_reference_unavailable", "The selected Back Office object is unavailable.");
  const error = projectReferenceFilterError(object, field.filters);
  if (error) throw new ApiError(400, "invalid_project_reference_filter", error);
  return object;
}

/** New assignments must match. Keeping or removing an existing assignment never depends on its current type/status. */
export async function validateProjectReferences(config: ServerConfig, before: ProjectField[], after: ProjectField[]): Promise<void> {
  const changed = after.filter((field): field is ReferenceField => {
    if (field.type !== "backoffice") return false;
    const previous = before.find(previous => previous.id === field.id);
    // Empty definitions can initialize projects while Back Office is unavailable.
    if (!previous && !field.value) return false;
    const kept = previousSelection(before, field);
    return previous?.type !== "backoffice" || previous.objectId !== field.objectId || JSON.stringify(previous.filters) !== JSON.stringify(field.filters)
      || Boolean(field.value?.recordIds.some(id => !kept.includes(id)));
  });
  if (!changed.length) return;
  const context = await projectReferenceDirectory(config);
  for (const field of changed) {
    const object = referenceObject(context, field), kept = previousSelection(before, field);
    await context.fetchBilling((field.value?.recordIds ?? []).filter(id => !kept.includes(id)), [field.objectId]);
    if (context.billingOffline) throw billingDown(context.billingError);
    for (const id of field.value?.recordIds ?? []) {
      if (kept.includes(id)) continue;
      if (field.value?.directoryId !== context.directoryId)
        throw new ApiError(409, "project_reference_directory_changed", "Choose records from the current Back Office directory.");
      const record = context.records([id]).find(record => record.objectId === field.objectId);
      if (!record || !matchesProjectReferenceFilters(record, object, field.filters))
        throw new ApiError(400, "project_reference_filter_mismatch", `Choose an available record matching the filters for ${field.label}.`);
    }
  }
  context.store.requireAccount(context.scope, context.actor);
}

export async function projectReferenceOptions(config: ServerConfig, field: ReferenceField, query: string) {
  const context = await projectReferenceDirectory(config), object = referenceObject(context, field);
  const records = [], term = query.toLocaleLowerCase();
  await context.fetchBilling(field.value?.directoryId === context.directoryId ? field.value.recordIds : [], [field.objectId]);
  for (const record of await referenceCandidates(config, context, field, query.trim()))
    if (matchesProjectReferenceFilters(record, object, field.filters) && String(record.values.name ?? "").toLocaleLowerCase().includes(term)) records.push(record);
  return {
    directoryId: context.directoryId,
    field,
    records,
    selectedRecords: field.value?.directoryId === context.directoryId ? context.records(field.value.recordIds).filter(record => record.objectId === field.objectId) : [],
  };
}

/** A type's active records the search and filters find: read online, a billing type's from the firm (offline: said so). */
async function referenceCandidates(config: ServerConfig, context: Awaited<ReturnType<typeof projectReferenceDirectory>>, field: ReferenceField, query: string) {
  if (!context.store.billingOnline(context.scope) || !ONLINE_BILLING_OBJECTS.includes(field.objectId)) return [...context.ofType(field.objectId, query, field.filters)];
  const found = [];
  let cursor: string | null = null;
  try {
    do {
      const page = await firmRecordPage(config, BackOfficeRecordQuerySchema.parse({ objectId: field.objectId, archived: false, query, limit: 200, cursor,
        ...field.filters?.conditions.length ? { filterCriteria: field.filters } : {} }));
      found.push(...page.records.map(record => ({ ...record, url: backOfficeRecordUrl(record) })));
      cursor = page.nextCursor;
    } while (cursor);
  } catch (error) {
    throw isUnreachable(error) ? billingDown(error) : error;
  }
  return found;
}

/**
 * Read online, the billing records a project's fields name and its records link to are fetched from the firm first
 * (`billingOffline` when it cannot be reached; those are left out).
 */
export async function projectBackOfficeReferencesOnline(config: ServerConfig, context: Awaited<ReturnType<typeof projectReferenceDirectory>>, projectFields: ProjectField[], projectId?: string) {
  for (const field of projectFields)
    if (field.type === "backoffice" && field.value?.directoryId === context.directoryId) await context.fetchBilling(field.value.recordIds, [field.objectId]);
  let references = projectBackOfficeReferences(context, projectFields, projectId);
  // What those records link to of billing, then once more with it.
  const linkedIds = references.records.flatMap(record => context.model.objects.find(object => object.id === record.objectId)?.fields
    .filter(field => field.type === "relation" && field.target && ONLINE_BILLING_OBJECTS.includes(field.target))
    .flatMap(field => backOfficeRelationIds(record.values[field.id])) ?? []);
  if (linkedIds.length && context.store.billingOnline(context.scope)) {
    await context.fetchBilling(linkedIds);
    references = projectBackOfficeReferences(context, projectFields, projectId);
  }
  return context.billingOffline ? { ...references, ...billingDownMark(context.billingError) } : references;
}

/**
 * Resolve identities with current directory permissions, never copied record names.
 * With the project's record id, its record (`project`) and what its relations link
 * to (its matters, clients and any relation the firm added) are part of it.
 */
export function projectBackOfficeReferences(context: Pick<Awaited<ReturnType<typeof projectReferenceDirectory>>, "scope" | "actor" | "store" | "directoryId" | "model" | "records">, projectFields: ProjectField[], projectId?: string) {
  context.store.requireAccount(context.scope, context.actor);
  const fields = projectFields.flatMap(field => field.type === "backoffice" && field.value?.directoryId === context.directoryId && !isInternalBackOfficeObject(field.objectId, context.model)
    ? [{ id: field.id, label: field.label, objectId: field.objectId, records: context.records(field.value.recordIds).filter(record => record.objectId === field.objectId) }] : []);
  const project = (projectId ? context.records([projectId]) : []).find(record => record.objectId === "projects") ?? null;
  const records = [...new Map(fields.flatMap(field => field.records).map(record => [record.id, record])).values()];
  // What they link to, read by id as they are followed.
  const available = { get: (id: string) => context.records([id])[0] };
  const seen = new Set([...records.map(record => record.id), ...(project ? [project.id] : [])]);
  const follow = (record: (typeof records)[number]) => {
    const object = context.model.objects.find(object => object.id === record.objectId);
    for (const field of object?.fields ?? []) {
      if (field.type !== "relation" || !field.target || isInternalBackOfficeObject(field.target, context.model)
        || !context.model.objects.some(object => object.id === field.target && !object.archived)
        || !context.actor.finance && ["feeAgreements", "billingItems", "invoices"].includes(field.target)) continue;
      const value = record.values[field.id];
      for (const id of Array.isArray(value) ? value : [value]) {
        if (typeof id !== "string" || seen.has(id)) continue;
        const related = available.get(id);
        if (!related || related.objectId !== field.target) continue;
        seen.add(id); records.push(related);
      }
    }
  };
  if (project) follow(project);
  for (const record of records) follow(record);
  return { directoryId: context.directoryId, project, fields, records, matters: records.filter(record => record.objectId === "matters"), clients: records.filter(record => record.objectId === "clients") };
}
