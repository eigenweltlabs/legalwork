import { createHash } from "node:crypto";
import { backgroundWork } from "./background-work/scheduler.js";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { extractPdfText, openDocument, type RenderedDocument } from "./document-preparation/render.js";
import { ApiError } from "./errors.js";
import type { OcrManager } from "./ocr/manager.js";
import { onePagePdf, parsePdf } from "./ocr/pdf-pages.js";
import type { OcrService } from "./ocr/service.js";
import { OCR_MAX_DOCUMENT_BYTES, type OcrPage } from "./ocr/types.js";
import { PDF_MAX_BYTES, PDF_IN_MEMORY_MAX_BYTES, PDF_ATTACHMENT_MAX_BYTES, pdfReadOptions, type PdfTextResult } from "./pdf-read-schema.js";
import { PdfFile } from "./pdf-file.js";
import type { z } from "zod";

type PageSplit = (page: number, maxBytes: number | undefined, signal: AbortSignal) => Promise<OcrPage | undefined>;

/** Pages for OCR: rendered images, or each page as a PDF of its own for an engine that reads those. A page that cannot be
 * copied (an encrypted or damaged file) or whose PDF is larger than the engine reads (a high-resolution scan) is rendered,
 * and the engine reads that image. Nothing renders until needed. */
function ocrPages(render: () => Promise<RenderedDocument>, split?: PageSplit, maxBytes?: number) {
  let rendered: Promise<RenderedDocument> | undefined;
  return {
    async page(number: number, signal: AbortSignal): Promise<OcrPage> {
      const copied = await split?.(number, maxBytes, signal).catch(() => { signal.throwIfAborted(); return undefined; });
      if (copied) return copied;
      return (await (await (rendered ??= render())).page(number, signal)).image;
    },
    async close() { await (await rendered?.catch(() => undefined))?.close(); },
  };
}

/** Reading uses the configured OCR engine, without review layout analysis or implicit retries. */
export class PdfReader {
  private pending: Promise<unknown> = Promise.resolve();
  private readonly cache = new Map<string, string>();
  private readonly failures = new Map<string, { error: string; until: number }>();
  private cacheBytes = 0;
  constructor(private readonly ocr: Pick<OcrManager, "serviceSnapshot">, private readonly open = openDocument) {}

  private remember(key: string, text: string) {
    const size = Buffer.byteLength(text);
    if (size > 8 * 1024 * 1024) return;
    while (this.cache.size >= 1000 || this.cacheBytes + size > 32 * 1024 * 1024) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cacheBytes -= Buffer.byteLength(this.cache.get(oldest)!);
      this.cache.delete(oldest);
    }
    this.cache.set(key, text); this.cacheBytes += size;
  }

  async read(bytes: Uint8Array, options: z.infer<typeof pdfReadOptions>, signal: AbortSignal): Promise<PdfTextResult> {
    signal.throwIfAborted();
    if (!bytes.length || bytes.length >= PDF_IN_MEMORY_MAX_BYTES || !Buffer.from(bytes.subarray(0, 1024)).includes(Buffer.from("%PDF-")))
      throw new ApiError(400, "pdf_input", "Provide a readable PDF. PDFs of 64 MiB or more must use the streamed file reader (maximum 1 GiB).");
    const source_hash = createHash("sha256").update(bytes).digest("hex");
    const native = await extractPdfText(bytes, signal, options.pages);
    let source: ReturnType<typeof parsePdf> | undefined;
    return this.recognize(source_hash, native, () => this.open(bytes, "pdf"), async (page, maxBytes) => {
      const document = await (source ??= parsePdf(bytes, native.pageCount));
      return document && onePagePdf(document, page, maxBytes);
    }, options, signal);
  }

  async readFile(path: string, options: z.infer<typeof pdfReadOptions>, signal: AbortSignal, sourceHash?: string) {
    signal.throwIfAborted();
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    let pdf: PdfFile | undefined;
    try {
      const info = await handle.stat(), header = Buffer.alloc(1024);
      if (!info.isFile() || !info.size || info.size > PDF_MAX_BYTES) throw new ApiError(400, "pdf_input", "Provide a readable PDF of at most 1 GiB.");
      const start = await handle.read(header, 0, header.length, 0);
      if (!header.subarray(0, start.bytesRead).includes(Buffer.from("%PDF-"))) throw new ApiError(400, "pdf_input", "Provide a readable PDF.");
      if (!sourceHash) {
        const hash = createHash("sha256");
        for await (const chunk of handle.createReadStream({ start: 0, autoClose: false, signal })) hash.update(chunk);
        sourceHash = hash.digest("hex");
      }
      if (info.size >= PDF_IN_MEMORY_MAX_BYTES || options.attach) pdf = await PdfFile.open(handle, info.size, signal);
      const selected = pdf?.select(options.pages);
      // Bound candidate output before encoding. The plugin counts the complete
      // serialized file envelope against the 2 MB model limit before attaching.
      const maximum = Math.floor(PDF_ATTACHMENT_MAX_BYTES / 4) * 3;
      const visual = options.attach && pdf && selected
        ? options.pages ? pdf.attachment(selected, maximum, signal)
          : { too_large: info.size > maximum, pages: selected, pdf_bytes: info.size,
            ...(info.size <= maximum ? { dataBase64: (await handle.readFile({ signal })).toString("base64") } : {}) }
        : undefined;
      const text = options.text ?? (!options.attach && !options.ocr);
      if ((visual?.too_large || !text && !options.ocr) && pdf) return { source_hash: sourceHash, page_count: pdf.pageCount,
        extraction: "native", complete: true, pages: [], visual } satisfies PdfTextResult & { visual: typeof visual };
      if (!pdf) return await this.read(await handle.readFile({ signal }), options, signal);
      const native = await pdf.text(selected!, signal), document = pdf;
      const result = await this.recognize(sourceHash, native, async () => document.renderer(), async (page, maxBytes, signal) => {
        // PDFium copies the page out of the streamed file; pdf-lib then keeps only what the page draws.
        const single = document.pagePdf(page, OCR_MAX_DOCUMENT_BYTES, signal);
        const parsed = single && await parsePdf(single, 1);
        return parsed ? onePagePdf(parsed, page, maxBytes, 0) : undefined;
      }, options, signal);
      return { ...result, visual };
    } finally { try { pdf?.close(); } finally { await handle.close(); } }
  }

  private async recognize(source_hash: string, native: Awaited<ReturnType<typeof extractPdfText>>,
    render: () => Promise<RenderedDocument>, split: PageSplit, options: z.infer<typeof pdfReadOptions>, signal: AbortSignal): Promise<PdfTextResult> {
    const pages: PdfTextResult["pages"] = native.pages.map(page => ({ ...page, embedded_text_chars: page.text.trim().length, extraction: "native" }));
    const required = options.ocr === true ? pages : [];
    if (options.ocr === true && options.text === true) for (const page of required) page.native_text = page.text;
    if (!required.length) return { source_hash, page_count: native.pageCount, extraction: "native", complete: pages.every(page => page.embedded_text_chars > 0), pages };
    if (required.length > 100) throw new ApiError(400, "pdf_ocr_pages", "OCR was not started: at most 100 pages can be recognized per call. Select fewer source pages with pages, or use text=true without ocr for embedded text. offset/limit only paginate returned text and do not reduce OCR work.");
    // Serialize OCR across reads; pages of one read can overlap on remote engines.
    // A cancelled request must not release the slot while an earlier operation
    // still owns the model process, so every started page drains first.
    // A read is awaited by its caller (an agent's tool in a chat turn): a background-work job that starts at once and
    // holds other heavy work back until it is done.
    const operation = this.pending.catch(() => undefined).then(() => backgroundWork().run({ kind: "ocr", origin: "interactive", label: "Read PDF", signal }, async job => {
      job.progress(0, required.length);
      signal.throwIfAborted();
      let service: OcrService | undefined;
      let document: ReturnType<typeof ocrPages> | undefined;
      try {
        const snapshot = await this.ocr.serviceSnapshot();
        const current = service = snapshot.service;
        const engine = current.listEngines().find(item => item.id === current.defaultEngineId);
        const pending: typeof required = [];
        let completed = 0;
        for (const page of required) {
          signal.throwIfAborted();
          const key = `${source_hash}:${snapshot.fingerprint}:${page.page}`;
          const cached = this.cache.get(key);
          if (cached !== undefined) { page.text = cached; page.extraction = "ocr"; job.progress(++completed); continue; }
          const failed = this.failures.get(key);
          if (failed && failed.until > Date.now()) {
            page.error = `${failed.error} OCR was not repeated for this unchanged page and configuration. Resolve the problem or wait one minute before retrying.`;
            continue;
          }
          this.failures.delete(key);
          pending.push(page);
        }
        if (pending.length) {
          // An engine that reads PDF pages gets each page as it is; nothing is rendered for it.
          const opened = document = ocrPages(render, engine?.input === "pdf" ? split : undefined, engine?.pdfMaxBytes);
          let next = 0;
          const worker = async () => {
            while (next < pending.length) {
              signal.throwIfAborted();
              const page = pending[next++];
              const key = `${source_hash}:${snapshot.fingerprint}:${page.page}`;
              try {
                const image = await opened.page(page.page, signal);
                const result = await current.extract({ sourceId: source_hash, pages: [image], languages: [], signal });
                const recognized = result.pages[0];
                if (!recognized?.text.trim() || recognized.truncated) throw new Error(recognized?.truncated ? "OCR output was truncated." : "OCR returned no readable text.");
                page.text = recognized.text; page.extraction = "ocr";
                this.remember(key, page.text);
                job.progress(++completed);
              } catch (error) {
                signal.throwIfAborted();
                page.error = error instanceof Error ? error.message : "Could not recognize this page.";
                if (this.failures.size >= 1000) this.failures.delete(this.failures.keys().next().value!);
                this.failures.set(key, { error: page.error, until: Date.now() + 60000 });
              }
            }
          };
          // Remote engines read several pages at once; one extra prepared page waits at the engine's own gate.
          // Local models read one page at a time to bound memory.
          const workers = engine?.execution === "remote" ? Math.max(1, engine.concurrentPages ?? 1) + 1 : 1;
          await Promise.allSettled(Array.from({ length: Math.min(workers, pending.length) }, worker));
          signal.throwIfAborted();
        }
      } catch (error) {
        signal.throwIfAborted();
        for (const page of required) page.error ??= error instanceof Error ? error.message : "OCR is unavailable. Check Settings → AI Providers.";
      } finally { try { await document?.close(); } finally { service?.close(); } }
    }));
    this.pending = operation;
    await operation;
    signal.throwIfAborted();
    if (pages.reduce((sum, page) => sum + page.text.length + (page.native_text?.length ?? 0), 0) > 2_000_000)
      throw new ApiError(400, "pdf_text_size", "Extracted text exceeds 2 million characters. Select fewer source pages with pages. offset/limit only paginate returned text and do not reduce extraction work.");
    return { source_hash, page_count: native.pageCount, extraction: "ocr", complete: pages.every(page => !page.error), pages };
  }
}
