import { projectReferenceFiltersSchema } from "./project-reference-filters.ts";
export * from "./project-reference-filters.ts";
import { z } from "zod";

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
export const projectFieldsSchema = z
  .array(projectFieldSchema)
  .max(50)
  .refine(
    (fields) => new Set(fields.map((field) => field.id)).size === fields.length,
    "Field IDs must be unique.",
  );
