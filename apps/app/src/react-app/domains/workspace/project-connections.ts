import { t } from "@/i18n";
import { projectFieldLabel } from "./project-defaults-store";
import { defaultBackOfficeModel, type BackOfficeField, type BackOfficeObject, type BackOfficeRecord } from "@legalwork/types/back-office";
import type { ProjectField } from "@legalwork/types/workspace";

type ReferenceField = Extract<ProjectField, { type: "backoffice" }>;
export function isProjectQuickAction(field: ProjectField): field is ReferenceField & { quickAction: true } {
  return field.type === "backoffice" && field.quickAction === true;
}

export function projectQuickActionLabel(field: ReferenceField) {
  const name = field.labelSource === "suggested" && field.id === "matter" && field.objectId === "matters"
    ? t("back_office.matters.singular") : projectFieldLabel(field);
  // A matter or client is linked to the project; other records are added.
  return t(field.objectId === "matters" || field.objectId === "clients" ? "projects.connections.link_record" : "projects.connections.add_record", { name });
}

export const recordIds = (value: unknown) => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : typeof value === "string" ? [value] : [];
const shippedProjectFields = new Set(defaultBackOfficeModel().objects.find(object => object.id === "projects")?.fields.map(field => field.id));

/**
 * The fields of the project's Back Office record that Edit project shows besides
 * its details: what the firm added to the projects type, and the record's Matters
 * or Clients when no detail shows them (they were linked in Back Office). The
 * details hold the rest, the record's copy of them included.
 */
export function projectRecordFields(object: BackOfficeObject | undefined, record: BackOfficeRecord | undefined, fields: ProjectField[], finance: boolean): BackOfficeField[] {
  if (!object || !record) return [];
  const linked = (id: string) => id === "matters" || id === "clients";
  const shown = (id: string) => id === "name" || fields.some(field => field.id === id || (linked(id) && field.type === "backoffice" && field.objectId === id));
  return object.fields.filter(field => !shown(field.id) && (field.visibility !== "finance" || finance) &&
    (!shippedProjectFields.has(field.id) || (linked(field.id) && recordIds(record.values[field.id]).length > 0)));
}

/** Prefer the project's own reference fields, falling back to the Back Office record. */
export function projectLinkedIds(fields: ProjectField[], record: BackOfficeRecord | undefined, directoryId: string | undefined, objectId: "matters" | "clients"): string[] {
  const details = fields.flatMap(field => field.type === "backoffice" && field.objectId === objectId ? [field] : []);
  if (!details.length) return recordIds(record?.values[objectId]);
  return [...new Set(details.flatMap(field => field.value?.directoryId === directoryId ? field.value?.recordIds ?? [] : []))];
}

/** A record's records of a relation, as this directory has them. */
export function relatedRecords(value: unknown, records: BackOfficeRecord[], objectId: string) {
  return recordIds(value).flatMap(id => records.filter(record => record.id === id && record.objectId === objectId && !record.archivedAt));
}
