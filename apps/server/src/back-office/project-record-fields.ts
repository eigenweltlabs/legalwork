// Every project detail has a field of the `projects` type (docs/back-office.md, "Project records").
// A detail without one gets one here: the field of its id, of the id it would get, or of its
// name, when that field can hold it, else a new field. The detail then takes that field's id.
import type { ProjectField } from "@legalwork/types/workspace";
import { projectFieldLabel } from "../project-schema.js";
import type { BackOfficeField } from "./schema.js";

const IDENTIFIER = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
/** The type's own fields: a detail never takes one of them by its id or its name. */
const OWN = new Set(["name", "matters", "clients", "projectType"]);
const FIELD_LIMIT = 100, OPTION_LIMIT = 100, OPTION_LENGTH = 120, LABEL_LENGTH = 120;

const nameKey = (label: string) => label.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();

/** The first Matters and Clients references (several records each) are the record's Matters and Clients. */
export function projectLinkField(field: ProjectField, fields: ProjectField[]): "matters" | "clients" | undefined {
  if (field.type !== "backoffice" || !field.multiple || (field.objectId !== "matters" && field.objectId !== "clients")) return undefined;
  return fields.find(other => other.type === "backoffice" && other.objectId === field.objectId) === field ? field.objectId : undefined;
}

/** The choices of both, in order, or null when the field cannot take them all. */
function mergedOptions(current: string[], added: string[] = []): string[] | null {
  const options = [...new Set([...current, ...added])];
  return options.length <= OPTION_LIMIT && options.every(option => option.length >= 1 && option.length <= OPTION_LENGTH) ? options : null;
}

/** Whether this field of the type holds the detail as it is (`extend`: once its missing choices are added). */
export function holdsProjectField(target: BackOfficeField, field: ProjectField, extend = false): boolean {
  if (target.visibility !== "normal" || OWN.has(target.id)) return false;
  if (field.type === "backoffice") return target.type === "relation" && target.target === field.objectId && target.multiple === field.multiple;
  if (field.type === "select") {
    if (target.type !== "select") return false;
    if ((field.options ?? []).every(option => target.options.includes(option))) return true;
    return extend && !target.protected && mergedOptions(target.options, field.options) !== null;
  }
  return target.type === field.type;
}

/** The id a detail's new field gets: its own when that can be one, else as the model editor names a new field. */
function ownId(field: ProjectField) {
  if (IDENTIFIER.test(field.id) && !UUID.test(field.id) && !OWN.has(field.id)) return field.id;
  return `custom_${field.id.replaceAll("-", "")}`.slice(0, 100);
}

function newField(field: ProjectField, id: string, label: string, objectIds: ReadonlySet<string>): BackOfficeField | null {
  const base = { id, label: label.replace(/\s+/gu, " ").trim().slice(0, LABEL_LENGTH).trim() || id, protected: false, required: false, multiple: false, options: [] as string[], visibility: "normal" as const };
  if (field.type === "backoffice") return objectIds.has(field.objectId) ? { ...base, type: "relation", target: field.objectId, multiple: field.multiple } : null;
  if (field.type === "select") {
    const options = mergedOptions([], field.options);
    return options ? { ...base, type: "select", options } : null;
  }
  return { ...base, type: field.type };
}

/**
 * Where each of a project's details goes: `ids` maps a detail's id to the field of the type
 * that holds it (the first Matters and Clients references are left out: they are the
 * record's own). `fields` is the type's fields with what that takes: new fields, and
 * selections with the detail's missing choices. A detail that no field can hold, or one
 * that would take the type past its 100 fields, is left out and stays in project.json.
 * Called for several projects in turn (each with the last one's `fields`), the same
 * detail in another project takes the same field.
 */
export function placeProjectFields(typeFields: BackOfficeField[], details: ProjectField[], objectIds: ReadonlySet<string>): { fields: BackOfficeField[]; ids: Record<string, string> } {
  const fields = typeFields.map(field => ({ ...field, options: [...field.options] }));
  const ids: Record<string, string> = {}, claimed = new Set<string>(), detailIds = new Set(details.map(field => field.id));
  // What has its place already keeps it.
  for (const field of details) {
    if (projectLinkField(field, details)) continue;
    const target = OWN.has(field.id) ? undefined : fields.find(target => target.id === field.id);
    if (target && holdsProjectField(target, field)) { ids[field.id] = target.id; claimed.add(target.id); }
  }
  for (const field of details) {
    if (projectLinkField(field, details) || ids[field.id]) continue;
    const label = projectFieldLabel(field, "en"), derived = ownId(field);
    // Not one another detail of this project holds, nor one named as another detail of it is (the detail takes its id).
    const free = (target: BackOfficeField) => !claimed.has(target.id) && (target.id === field.id || !detailIds.has(target.id)) && holdsProjectField(target, field, true);
    let target = (OWN.has(field.id) ? undefined : fields.find(target => target.id === field.id && free(target)))
      ?? fields.find(target => target.id === derived && free(target))
      ?? fields.find(target => nameKey(target.label) === nameKey(label) && free(target));
    if (target && field.type === "select") target.options = mergedOptions(target.options, field.options) ?? target.options;
    if (!target) {
      if (fields.length >= FIELD_LIMIT) continue;
      let id = derived;
      for (let suffix = 2; fields.some(other => other.id === id) || (id !== field.id && detailIds.has(id)); suffix++) id = `${derived.slice(0, 95)}_${suffix}`;
      const created = newField(field, id, label, objectIds);
      if (!created) continue;
      fields.push(created);
      target = created;
    }
    ids[field.id] = target.id;
    claimed.add(target.id);
  }
  return { fields, ids };
}
