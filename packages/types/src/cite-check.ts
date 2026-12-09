import { z } from "zod";

export const CiteCheckCategorySchema = z.enum(["case-law", "statutes-regulations", "scientific-literature", "patents", "trademarks", "other"]);
export const CiteCheckProviderDefaultsSchema = z.partialRecord(CiteCheckCategorySchema, z.string().min(1).max(200).nullable());
export const CiteCheckDecisionSchema = z.strictObject({
  id: z.string().uuid(), itemId: z.string().uuid(), decision: z.enum(["yes", "no", "yes-note"]),
  note: z.string().max(4000).optional(), actor: z.string().min(1).max(200), createdAt: z.number().int().positive(),
});
export const CiteCheckItemSchema = z.strictObject({
  id: z.string().uuid(), draftPath: z.string().min(1).max(4096), draftHash: z.string().regex(/^[a-f0-9]{64}$/),
  anchor: z.string().min(1).max(12000), citation: z.string().min(1).max(4000), category: CiteCheckCategorySchema,
  sourcePath: z.string().min(1).max(4096).nullable(), sourceHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  preparationPath: z.string().min(1).max(4096).optional(),
  integrationId: z.string().min(1).max(200).nullable().default(null),
  sourceQuote: z.string().max(12000).default(""), page: z.number().int().positive().nullable().default(null),
  verification: z.enum(["unresolved", "verified", "stale"]).default("unresolved"),
  verificationSource: z.enum(["native", "ocr"]).nullable().default(null),
  createdAt: z.number().int().positive(), decisions: z.array(CiteCheckDecisionSchema).default([]),
});
export const CiteCheckDocumentSchema = z.strictObject({
  id: z.string().uuid(), draftPath: z.string().min(1).max(4096), draftHash: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.number().int().nonnegative(), createdAt: z.number().int().positive(), updatedAt: z.number().int().positive(),
  items: z.array(CiteCheckItemSchema).max(500), providerDefaults: CiteCheckProviderDefaultsSchema.default({}),
});
export const CreateCiteCheckItemSchema = CiteCheckItemSchema.omit({
  id: true, draftPath: true, draftHash: true, sourceHash: true, preparationPath: true, verification: true, verificationSource: true, createdAt: true, decisions: true,
}).extend({ id: z.string().uuid().optional() });
export const RecordCiteCheckDecisionSchema = z.strictObject({
  itemId: z.string().uuid(), decision: z.enum(["yes", "no", "yes-note"]), note: z.string().max(4000).optional(),
}).superRefine((event, ctx) => {
  if (event.decision === "yes-note" && !event.note?.trim()) ctx.addIssue({ code: "custom", message: "Add a note for this decision.", path: ["note"] });
});
export const SaveCiteCheckProviderDefaultsSchema = CiteCheckProviderDefaultsSchema;
export type CiteCheckDocument = z.infer<typeof CiteCheckDocumentSchema>;
export type CiteCheckProviderDefaults = z.infer<typeof CiteCheckProviderDefaultsSchema>;
export type CiteCheckItem = z.infer<typeof CiteCheckItemSchema>;
export type CiteCheckDecision = z.infer<typeof CiteCheckDecisionSchema>;
export type CiteCheckCategory = z.infer<typeof CiteCheckCategorySchema>;
export type CiteCheckSourceReference = { documentId: string; itemId: string };
