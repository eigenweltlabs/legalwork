import { z } from "zod";

// Schemas only: the agent plugins register the wiki tools with these and must not load the YAML editor (properties.ts).
export const forbiddenKeys = new Set(["__proto__", "prototype", "constructor", "<<"]);
export const wikiPropertyKeySchema = z.string().min(1).max(200).refine(
  key => Boolean(key.trim()) && !/[\x00-\x1f\x7f]/.test(key) && !forbiddenKeys.has(key),
  "Use a nonempty property name without control characters or reserved keys.",
);
export const wikiPropertyScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const wikiPropertyValueSchema = z.union([wikiPropertyScalarSchema, z.array(wikiPropertyScalarSchema).max(1000)]);
const propertySetSchema = z.preprocess((input, context) => {
  // Zod omits __proto__ record entries before key validation. Reject these names
  // in the original input so a dangerous request cannot become a silent no-op.
  if (input && typeof input === "object" && Object.getOwnPropertyNames(input).some(key => forbiddenKeys.has(key))) {
    context.addIssue({ code: "custom", message: "Reserved property name." });
    return z.NEVER;
  }
  return input;
}, z.record(wikiPropertyKeySchema, wikiPropertyValueSchema));
export const wikiPropertiesPatchSchema = z.object({
  set: propertySetSchema.optional(),
  unset: z.array(wikiPropertyKeySchema).max(200).optional(),
}).strict().superRefine((patch, context) => {
  if (Object.keys(patch.set ?? {}).length > 200) context.addIssue({ code: "custom", message: "Update at most 200 properties at once.", path: ["set"] });
  const unset = new Set<string>();
  for (const key of patch.unset ?? []) {
    if (unset.has(key) || Object.hasOwn(patch.set ?? {}, key)) context.addIssue({ code: "custom", message: "Each property may appear in only one operation.", path: ["unset"] });
    unset.add(key);
  }
});
export type WikiPropertiesPatch = z.infer<typeof wikiPropertiesPatchSchema>;
export type WikiPropertyValue = z.infer<typeof wikiPropertyValueSchema>;
