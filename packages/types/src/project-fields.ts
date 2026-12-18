import { projectReferenceFiltersSchema } from "./project-reference-filters.js";
import { DEFAULT_INTERNAL_PERSON_TYPES, type BackOfficeField } from "./back-office.js";
export * from "./project-reference-filters.js";
import { z } from "zod";
import { projectFieldStrings } from "./project-field-strings.js";
export { projectFieldStrings } from "./project-field-strings.js";

type Locale = "en" | "de";


function t(key: string, locale: Locale): string {
  const strings: Record<string, string> = projectFieldStrings[locale];
  return strings[key] ?? key;
}

/** The details LegalWork knows by id, recognized by both id and original label. */
function suggestedLabels(locale: Locale): Record<string, string> {
  return {
    matter: t("projects.schema.matter", locale),
    matter_number: t("projects.schema.matter_number", locale),
    client: t("projects.schema.client", locale),
    opposing_party: t("projects.schema.opposing_party", locale),
    subject: t("projects.schema.subject", locale),
    practice_area: t("projects.schema.practice_area", locale),
    responsible: t("projects.schema.responsible", locale),
    status: t("projects.schema.status", locale),
    opened_on: t("projects.schema.opened_on", locale),
    court: t("projects.schema.court", locale),
    external_reference: t("projects.schema.external_reference", locale),
    counterparty: t("projects.schema.counterparty", locale),
    contract_type: t("projects.schema.contract_type", locale),
    contract_value: t("projects.schema.contract_value", locale),
    currency: t("projects.schema.currency", locale),
    effective_date: t("projects.schema.effective_date", locale),
    project_owner: t("projects.schema.project_owner", locale),
    department: t("projects.schema.department", locale),
    objective: t("projects.schema.objective", locale),
    target_date: t("projects.schema.target_date", locale),
    priority: t("projects.schema.priority", locale),
    process: t("projects.schema.process", locale),
    reference: t("projects.schema.reference", locale),
    vendor: t("projects.schema.vendor", locale),
    renewal_date: t("projects.schema.renewal_date", locale),
    budget: t("projects.schema.budget", locale),
    research_question: t("projects.schema.research_question", locale),
    jurisdiction: t("projects.schema.jurisdiction", locale),
    deliverable: t("projects.schema.deliverable", locale),
  };
}

export function projectFieldLabel(field: ProjectField, locale: Locale = "en"): string {
  const label = suggestedLabels(locale)[field.id];
  if (!label || field.labelSource === "custom") return field.label;
  if (field.labelSource === "suggested" ||
      ["en", "de"].some((language) =>
        suggestedLabels(language === "de" ? "de" : "en")[field.id] === field.label)) return label;
  return field.label;
}

/** Preserve label provenance when a field editor saves. */
export function localizedProjectFields(fields: ProjectField[], locale: Locale = "en"): ProjectField[] {
  return fields.map((field) => ({
    ...field,
    label: projectFieldLabel(field, locale),
    labelSource: field.labelSource ?? (
      suggestedLabels("en")[field.id] === field.label || suggestedLabels("de")[field.id] === field.label
        ? "suggested" : "custom"
    ),
  }));
}

export const internalPeopleFilters = () => projectReferenceFiltersSchema.parse({ mode: "all", conditions: [
  { fieldId: "personType", operator: "is", values: [...DEFAULT_INTERNAL_PERSON_TYPES] },
  { fieldId: "active", operator: "is", values: [true] },
] });

/** A project's Matters and Clients: the details its record holds as its own (docs/back-office.md, "Project records"). */
export function projectLinkFields(locale: Locale = "en"): ProjectField[] {
  return [
    { id: "matter", labelSource: "suggested", label: t("projects.schema.matter", locale), type: "backoffice", objectId: "matters", multiple: true, quickAction: true, value: null },
    { id: "client", labelSource: "suggested", label: t("projects.schema.client", locale), type: "backoffice", objectId: "clients", multiple: true, value: null },
  ];
}


export const projectFieldIdSchema = z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/);
const standardProjectFieldSchema = z
  .object({
    id: projectFieldIdSchema,
    label: z.string().trim().min(1).max(100),
    labelSource: z.enum(["suggested", "custom"]).optional(),
    type: z.enum(["text", "number", "date", "select"]),
    value: z.union([z.string().max(4000), z.number().finite(), z.null()]),
    options: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  })
  .superRefine((field, ctx) => {
    if (field.value === null || field.value === "") return;
    if (field.type === "number" && typeof field.value !== "number") {
      ctx.addIssue({
        code: "custom",
        message: "Number fields need a numeric value.",
      });
    } else if (field.type !== "number" && typeof field.value !== "string") {
      ctx.addIssue({
        code: "custom",
        message: "This field needs a text value.",
      });
    } else if (
      field.type === "select" &&
      !field.options?.includes(String(field.value))
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Choose one of the field's options.",
      });
    } else if (field.type === "date") {
      const value = String(field.value);
      const date = new Date(`${value}T00:00:00Z`);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        !Number.isFinite(date.getTime()) ||
        date.toISOString().slice(0, 10) !== value
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Enter a valid calendar date.",
        });
      }
    }
  });
export const projectRecordReferenceSchema = z.object({
  directoryId: z.string().min(1).max(200),
  recordIds: z.array(z.string().uuid()).min(1).max(1000).refine(ids => new Set(ids).size === ids.length, "Record IDs must be unique."),
}).strict();
const backOfficeProjectFieldSchema = z.object({
  id: projectFieldIdSchema,
  label: z.string().trim().min(1).max(100),
  labelSource: z.enum(["suggested", "custom"]).optional(),
  type: z.literal("backoffice"),
  objectId: z.string().min(1).max(100).regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
  multiple: z.boolean().default(true),
  quickAction: z.boolean().optional(),
  filters: projectReferenceFiltersSchema.nullable().optional(),
  value: projectRecordReferenceSchema.nullable(),
  options: z.array(z.string()).max(0).optional(),
}).superRefine((field, ctx) => {
  if (!field.multiple && field.value && field.value.recordIds.length > 1)
    ctx.addIssue({ code: "custom", message: "Choose one record for this field." });
});
export const projectFieldSchema = z.discriminatedUnion("type", [standardProjectFieldSchema, backOfficeProjectFieldSchema]);
export const projectFieldValueSchema = z.union([z.string().max(4000), z.number().finite(), projectRecordReferenceSchema, z.null()]);
export type ProjectField = z.infer<typeof projectFieldSchema>;
export type ProjectRecordReference = z.infer<typeof projectRecordReferenceSchema>;

// Which field of the `projects` type holds a project detail (docs/back-office.md, "Project records").
/** The type's own fields: a detail never takes one of them by its id. */
const RECORD_OWN = new Set(["name", "matters", "clients", "projectType"]);

/** The first Matters and Clients references (several records each) are the record's Matters and Clients. */
export function projectLinkField(field: ProjectField, fields: ProjectField[]): "matters" | "clients" | undefined {
  if (field.type !== "backoffice" || !field.multiple || (field.objectId !== "matters" && field.objectId !== "clients")) return undefined;
  return fields.find(other => other.type === "backoffice" && other.objectId === field.objectId) === field ? field.objectId : undefined;
}

/** Whether this field of the type holds the detail as it is: same type, a selection's choices among its options, a reference's target and cardinality. */
export function holdsProjectField(target: BackOfficeField, field: ProjectField): boolean {
  if (target.visibility !== "normal" || RECORD_OWN.has(target.id)) return false;
  if (field.type === "backoffice") return target.type === "relation" && target.target === field.objectId && target.multiple === field.multiple;
  if (field.type === "select") return target.type === "select" && (field.options ?? []).every(option => target.options.includes(option));
  return target.type === field.type;
}

/** The details only the project keeps (project.json): neither its Matters and Clients nor one a field of the type holds. */
export function projectOwnFields(fields: ProjectField[], typeFields: readonly BackOfficeField[]): ProjectField[] {
  return fields.filter(field => !projectLinkField(field, fields) && !typeFields.some(target => target.id === field.id && holdsProjectField(target, field)));
}

/** Reuse the project's matter field, preserving its selection rules and cardinality. */
export function projectMatterField(fields: ProjectField[], locale: Locale = "en"): Extract<ProjectField, { type: "backoffice" }> {
  const existing = fields.find((field): field is Extract<ProjectField, { type: "backoffice" }> => field.type === "backoffice" && field.objectId === "matters");
  if (existing) return existing;
  let id = "matter";
  for (let suffix = 2; fields.some(field => field.id === id); suffix++) id = `matter_${suffix}`;
  return { id, label: t("projects.schema.matter", locale), labelSource: id === "matter" ? "suggested" : "custom", type: "backoffice", objectId: "matters", multiple: true, value: null };
}

export function withProjectMatters(fields: ProjectField[], value: ProjectRecordReference, locale: Locale = "en"): ProjectField[] {
  const field = projectMatterField(fields, locale);
  return fields.some(existing => existing.id === field.id)
    ? fields.map(existing => existing.id === field.id ? { ...field, value } : existing)
    : [...fields, { ...field, value }];
}
export const projectFieldsSchema = z
  .array(projectFieldSchema)
  .max(50)
  .refine(
    (fields) => new Set(fields.map((field) => field.id)).size === fields.length,
    "Field IDs must be unique.",
  );
