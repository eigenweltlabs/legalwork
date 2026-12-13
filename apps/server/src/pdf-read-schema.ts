import { z } from "zod";

export const PDF_MAX_BYTES = 1024 * 1024 * 1024;
export const PDF_IN_MEMORY_MAX_BYTES = 64 * 1024 * 1024;
export const PDF_ATTACHMENT_MAX_BYTES = 2_000_000;
export const PDF_READING_RECOVERY = "Choose a built-in PDF reading mode suited to the task: text, attach or ocr. If the first chosen mode fails or leaves a specific uncertainty relevant to the answer, such as missing page content or garbled, implausible or inconsistent information, use another applicable built-in PDF mode to resolve the affected content. Use shell only if the applicable built-in modes fail, are unavailable, or leave the relevant uncertainty unresolved. Stop once the information is clear and sufficient to answer.";
export const pdfReadOptions = z.object({
  attach: z.boolean().optional().describe("Attach PDF for visual reading on capable models, max 2 MB encoded. Off by default."),
  text: z.boolean().optional().describe("Embedded PDF text by default. PDF modes combine. Text offset is zero-based in characters. Follow next_offset with the same modes and pages. Try OCR for missing text."),
  ocr: z.boolean().optional().describe("Recognize scans or handwriting, max 100 pages. Never runs automatically."),
  pages: z.array(z.number().int().min(1).max(1000)).min(1).max(1000).optional().describe("1-based PDF pages for all modes. Omit for all. Text pagination does not select PDF pages."),
});
export const pdfTextResult = z.object({
  source_hash: z.string(), page_count: z.number(), extraction: z.enum(["native", "ocr"]),
  complete: z.boolean(),
  pages: z.array(z.object({ page: z.number(), text: z.string(), native_text: z.string().optional(), embedded_text_chars: z.number().int().min(0), extraction: z.enum(["native", "ocr"]), error: z.string().optional() })),
});
export const pdfFileResult = pdfTextResult.extend({
  visual: z.object({ dataBase64: z.string().optional(), too_large: z.boolean(), pages: z.array(z.number()), pdf_bytes: z.number() }).optional(),
});
export type PdfTextResult = z.infer<typeof pdfTextResult>;
