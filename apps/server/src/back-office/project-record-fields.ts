// Which field of the `projects` type holds a project detail (docs/back-office.md, "Project records").
import type { ProjectField } from "@legalwork/types/workspace";
import type { BackOfficeField } from "./schema.js";

/** The type's own fields: a detail never takes one of them by its id. */
const OWN = new Set(["name", "matters", "clients", "projectType"]);

/** The first Matters and Clients references (several records each) are the record's Matters and Clients. */
export function projectLinkField(field: ProjectField, fields: ProjectField[]): "matters" | "clients" | undefined {
  if (field.type !== "backoffice" || !field.multiple || (field.objectId !== "matters" && field.objectId !== "clients")) return undefined;
  return fields.find(other => other.type === "backoffice" && other.objectId === field.objectId) === field ? field.objectId : undefined;
}

/** Whether this field of the type holds the detail as it is: same type, a selection's choices among its options, a reference's target and cardinality. */
export function holdsProjectField(target: BackOfficeField, field: ProjectField): boolean {
  if (target.visibility !== "normal" || OWN.has(target.id)) return false;
  if (field.type === "backoffice") return target.type === "relation" && target.target === field.objectId && target.multiple === field.multiple;
  if (field.type === "select") return target.type === "select" && (field.options ?? []).every(option => target.options.includes(option));
  return target.type === field.type;
}
