import { workspaceFileRoot } from "../project-storage-paths.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { PageStructure } from "@legalwork/types/document-structure";
import { ReviewOcrSchema } from "../reviews/schema.js";
import { ApiError } from "../errors.js";
import { cloudOcrStatusMessage, createConfiguredOcrService } from "../ocr/index.js";
import { OcrManager } from "../ocr/manager.js";
import { onePagePdf, parsePdf } from "../ocr/pdf-pages.js";
import { languageSchema, OcrError } from "../ocr/types.js";
import type { OcrEngineInfo } from "../ocr/types.js";
import type { OcrService } from "../ocr/service.js";
import { LayoutRuntime } from "./layout-runtime.js";
import { backgroundWork, type BackgroundJob, type JobOrigin } from "../background-work/scheduler.js";
import { assemblePageStructure, pageReviewReasons, unavailableStructure, type DocumentLayout, type LayoutDetection } from "./structure.js";
import { linkDocumentStructure } from "./relations.js";
import { openDocument, type RenderedDocument } from "./render.js";

import { pageSchema, preparedSchema, type PreparedDocument } from "./schema.js";
export { preparedSchema, type PreparedDocument } from "./schema.js";

const VERSION = "review-preparation-4";
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_EVIDENCE_BYTES = 64 * 1024 * 1024;
export const prepareInput = z.strictObject({
  files: z.array(z.string().min(1).max(4096)).min(1),
  languages: z.array(languageSchema).max(32).default([]),
  force: z.boolean().default(false),
  /** `missing-text` reads a PDF page with OCR only when it has no text of its own. */
  ocr: ReviewOcrSchema.default("always"),
});
/** Own text that carries the page, not just a page number, stamp or header. */
const hasOwnText = (text: string) => (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 100;

type Entry = { file: string; status: "queued" | "running" | "complete" | "needs-review" | "error"; completedPages: number; pageCount: number; preparationPath?: string; error?: string };
type Job = { id: string; workspace: string; engine: OcrEngineInfo; status: "queued" | "running" | "complete" | "needs-review" | "cancelled"; documents: Entry[]; controller: AbortController; createdAt: number; work: BackgroundJob };
type Snapshot = { service: OcrService; fingerprint: string };
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const within = (root: string, path: string) => { const part = relative(root, path); return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part); };

/** Resolve symlinks before reading; source documents must belong to this workspace. */
export async function documentPath(workspace: string, input: string) {
  const root = await realpath(workspace);
  const requested = resolve(workspace, input);
  if (!within(root, requested) && !within(resolve(workspace), requested)) throw new ApiError(403, "document_path", "Document is outside this workspace.");
  const path = await realpath(requested);
  if (!within(root, path)) throw new ApiError(403, "document_path", "Document is outside this workspace.");
  const suffix = extname(path).toLowerCase();
  if (![".pdf", ".png", ".jpg", ".jpeg", ".webp"].includes(suffix)) throw new ApiError(400, "document_format", "Use PDF, PNG, JPEG or WebP files. Read DOCX with the Word document reader.");
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new ApiError(400, "document_size", "Documents must be files of at most 64 MiB.");
  return { root, path, file: isAbsolute(input) ? path : relative(root, path).split(sep).join("/"), kind: suffix === ".pdf" ? "pdf" as const : "image" as const };
}

async function snapshot(ocr: OcrManager): Promise<Snapshot> {
  const settings = await ocr.memberSettings();
  const engine = settings.engines.find(engine => engine.id === settings.defaultEngineId);
  if (!engine) throw new ApiError(400, "ocr_not_ready", "Choose an OCR model in Settings → AI Providers.");
  if (engine.kind === "local" && (ocr.runtime.busy || !await ocr.runtime.ready(engine.model)))
    throw new ApiError(400, "ocr_not_ready", "Download the selected OCR model in Settings → AI Providers, then retry the review.");
  if (engine.kind === "cloud-ocr") {
    const { status } = await ocr.cloud?.state() ?? { status: "not-offered" as const };
    if (status !== "ready")
      throw new ApiError(400, "ocr_not_ready", `${cloudOcrStatusMessage(status)} To use another OCR model, choose it in Settings → AI Providers.`);
    // The managed engine resolves the account for each page; no key is pinned here. The engine names the platform's model,
    // which the run keeps. Pages go to it as PDFs of their own.
    return {
      service: createConfiguredOcrService({ ...settings, engines: [engine] }, { localRuntime: ocr.runtime.local, resolveApiKey: async () => undefined, cloudRuntime: ocr.cloud }),
      fingerprint: digest(JSON.stringify(engine) + ":pdf-pages-1"),
    };
  }
  const key = engine.kind !== "local" && engine.apiKeyRef !== null ? await ocr.vault.get(engine.apiKeyRef) : undefined;
  if (engine.kind !== "local" && engine.apiKeyRef !== null && !key)
    throw new ApiError(400, "ocr_key_required", "Add the selected model's API key in Settings → AI Providers, then retry.");
  return {
    service: createConfiguredOcrService({ ...settings, engines: [engine] }, { localRuntime: ocr.runtime.local, resolveApiKey: async () => key }),
    // Native preprocessing/decoding changes evidence; do not reuse Python OCR pages.
    fingerprint: digest(JSON.stringify(engine) + (engine.kind === "local" && engine.model === "pp-ocrv6-small" ? ":native-ocr-1" : "")),
  };
}

/** Shared document preparation for review tools. Runs are jobs of the background-work scheduler: one runs at a
 * time unless a chat turn waits for it, pages pause while the user works, and page OCR is serialized by the worker. */
export class DocumentPreparation {
  private readonly jobs = new Map<string, Job>();
  private readonly layout: DocumentLayout;
  constructor(private readonly ocr: OcrManager, private readonly options: {
    layout?: DocumentLayout;
    snapshot?: () => Promise<Snapshot>;
    open?: (bytes: Uint8Array, kind: "pdf" | "image") => Promise<RenderedDocument>;
  } = {}) { this.layout = options.layout ?? new LayoutRuntime(ocr.runtime.local); }

  /** `origin`: "user" when the user asked for it and nobody's chat waits; "interactive" when a chat turn's tool waits. */
  async start(workspace: string, raw: unknown, contentPath = workspace, origin: JobOrigin = "user") {
    const input = prepareInput.parse(raw);
    const root = await realpath(workspace);
    // Bound jobs without ever evicting running work.
    for (const [id, job] of this.jobs) if (!["running", "queued"].includes(job.status) && Date.now() - job.createdAt > 24 * 60 * 60 * 1000) this.jobs.delete(id);
    if (this.jobs.size >= 100) {
      for (const [id, job] of this.jobs) {
        if (!["running", "queued"].includes(job.status)) { this.jobs.delete(id); break; }
      }
      if (this.jobs.size >= 100) throw new ApiError(429, "preparation_limit", "Wait for current document preparation runs to finish.");
    }
    const sources = await Promise.all(input.files.map(file => documentPath(workspaceFileRoot({ path: workspace, contentPath }, file), file)));
    if (new Set(sources.map(source => source.path)).size !== sources.length) throw new ApiError(400, "duplicate_document", "Each document should appear once in a review run.");
    const selected = await (this.options.snapshot ? this.options.snapshot() : snapshot(this.ocr));
    const engine = selected.service.listEngines()[0];
    if (!engine) throw new Error("Missing OCR engine");
    const controller = new AbortController();
    const work = backgroundWork().start({ kind: "document-preparation", origin, signal: controller.signal,
      label: sources.length === 1 ? sources[0]!.file.split("/").at(-1) ?? sources[0]!.file : `${sources.length} documents`,
      cancel: () => { controller.abort(); job.status = "cancelled"; } });
    const job: Job = { id: randomUUID(), workspace: root, engine, status: "queued", documents: sources.map(source => ({ file: source.file, status: "queued", completedPages: 0, pageCount: 0 })), controller, createdAt: Date.now(), work };
    this.jobs.set(job.id, job);
    void (async () => {
      try {
        // Waits for the scheduler's lane (visible as "queued"); cancelling while queued ends the run here.
        await work.checkpoint(controller.signal);
        await backgroundWork().within(work, () => this.run(job, root, sources, input, selected, engine));
      } catch { /* Cancelled while queued; the status already says so. */ }
      // Model processes stay loaded across the job's pages and documents; the shared workers exit when idle.
      finally { work.finish(); selected.service.close(); this.layout.close?.(); }
    })();
    return this.status(root, job.id);
  }

  private async run(job: Job, root: string, sources: Awaited<ReturnType<typeof documentPath>>[], input: z.infer<typeof prepareInput>, selected: Snapshot, engine: OcrEngineInfo) {
    if (job.controller.signal.aborted) return;
    job.status = "running";
    let layoutUnavailable = false;
    for (let index = 0; index < sources.length; index++) {
      if (job.controller.signal.aborted) break;
      const entry = job.documents[index]!;
      entry.status = "running";
      try {
        // Revalidate paths at execution time, after any time spent queued.
        const source = await documentPath(sources[index]!.root, sources[index]!.file);
        const bytes = await readFile(source.path);
        if (bytes.length > MAX_FILE_BYTES) throw new Error("Document is too large.");
        const sourceSha256 = digest(bytes);
        // Documents prepared with OCR on every page keep their earlier key.
        const key = digest(JSON.stringify([VERSION, source.file, sourceSha256, selected.fingerprint, this.layout.fingerprint, input.languages, ...input.ocr === "always" ? [] : [input.ocr]]));
        const target = await this.outputPath(root, key);
        const prior = input.force ? undefined : await this.cached(target, key);
        const doc: PreparedDocument = prior ?? { version: VERSION, key, file: source.file, fileAbs: source.path, sourceSha256, engine, layoutFingerprint: this.layout.fingerprint, relations: [], pageCount: 0, pages: [], status: "needs-review" };
        entry.preparationPath = relative(root, target).split(sep).join("/");
        if (prior && prior.pages.length === prior.pageCount && prior.pages.every(page => page.status !== "error" && page.structure?.status !== "unavailable")) {
          entry.completedPages = prior.pageCount; entry.pageCount = prior.pageCount; entry.status = prior.status; continue;
        }
        let rendered: RenderedDocument | undefined;
        try {
          rendered = await (this.options.open ?? openDocument)(bytes, source.kind);
          doc.pageCount = rendered.pageCount; entry.pageCount = doc.pageCount;
          let evidenceBytes = doc.pages.reduce((total, page) => total + Buffer.byteLength(JSON.stringify(page)), 0);
          const document = rendered;
          // Saves run one after another; each writes the document as it is at that moment.
          let saving = Promise.resolve();
          const save = () => (saving = saving.then(() => this.save(root, key, doc)));
          // A page that fails the whole document stops the pages still running.
          const stop = new AbortController(), signal = AbortSignal.any([job.controller.signal, stop.signal]);
          let fatal: unknown;
          // An engine that reads PDF pages gets each page as it is; layout and previews keep the rendered page.
          let parsed: ReturnType<typeof parsePdf> | undefined;
          const split = engine.input === "pdf" && source.kind === "pdf" ? async (page: number) => {
            const pdf = await (parsed ??= parsePdf(bytes, document.pageCount));
            return pdf && onePagePdf(pdf, page, engine.pdfMaxBytes).catch(() => undefined);
          } : undefined;
          // Pages ask for OCR in page order; only rendering and layout run ahead.
          let turn = Promise.resolve();
          const preparePage = async (page: number) => {
            // Rendering and OCR of a page are one unit: the scheduler may hold the run here while the user works.
            await job.work.checkpoint(signal);
            const previous = turn;
            let requested!: () => void;
            turn = new Promise(resolve => { requested = resolve; });
            const existing = doc.pages.find(item => item.page === page);
            let nativeText = "", width = 0, height = 0;
            let result: z.infer<typeof pageSchema>;
            try {
              const renderedPage = await document.page(page, signal);
              nativeText = renderedPage.nativeText; width = renderedPage.image.width; height = renderedPage.image.height;
              if (input.ocr === "missing-text" && hasOwnText(nativeText)) {
                // The page's own text is its evidence: no layout or OCR.
                result = { page, nativeText, width, height, ocr: null, status: "complete" };
              } else {
                // Layout comes first: the quality model reads each detected block so its text keeps coordinates.
                let detected: LayoutDetection | undefined;
                try {
                  if (!layoutUnavailable) detected = await this.layout.detect(renderedPage.image, signal);
                } catch (error) {
                  if (signal.aborted) throw error;
                  if (error instanceof OcrError && error.code === "runtime-unavailable") layoutUnavailable = true;
                }
                const blocks = detected && [...detected.regions].sort((a, b) => a.order - b.order).map(({ label, box, confidence, mask }) => ({ label, box, confidence, mask }));
                // A page that cannot be copied (an encrypted or damaged file) or whose PDF is larger than the engine reads
                // (a high-resolution scan) is read from its rendered image.
                const pdfPage = existing?.ocr ? undefined : await split?.(page);
                // A layout retry can reuse successful OCR without sending the document again.
                await previous;
                const extraction = existing?.ocr ? Promise.resolve(existing.ocr)
                  : selected.service.extract({ sourceId: sourceSha256, pages: [pdfPage ?? { ...renderedPage.image, blocks }], languages: input.languages, signal }).then(result => result.pages[0]!);
                // The OCR service queues a request as soon as it is made, so the next page may ask now.
                requested();
                const ocr = await extraction;
                // Persist transcription first so cancelling or restarting here does not repeat OCR.
                const staged: z.infer<typeof pageSchema> = { page, nativeText, width, height, ocr: { text: ocr.text, regions: ocr.regions, truncated: ocr.truncated },
                  structure: unavailableStructure(), status: "needs-review" };
                if (evidenceBytes + Buffer.byteLength(JSON.stringify(staged)) - (existing ? Buffer.byteLength(JSON.stringify(existing)) : 0) > MAX_EVIDENCE_BYTES)
                  throw new ApiError(400, "document_size", "Extracted evidence exceeds 64 MiB. Split this document into smaller files and retry.");
                doc.pages = [...doc.pages.filter(item => item.page !== page), staged].sort((a, b) => a.page - b.page);
                await save();
                const structure: PageStructure = detected ? assemblePageStructure(page, ocr, detected) : unavailableStructure();
                result = { page, nativeText, width, height, structure, ocr: { text: ocr.text, regions: ocr.regions, truncated: ocr.truncated },
                  status: pageReviewReasons({ nativeText, ocr, structure }).length ? "needs-review" : "complete" };
              }
            } catch (error) {
              if (signal.aborted) throw error;
              result = { page, nativeText, width, height, ocr: null, status: "error", error: error instanceof OcrError ? error.message : "Could not read this page. Retry preparation or choose another OCR model." };
            } finally { requested(); }
            evidenceBytes += Buffer.byteLength(JSON.stringify(result)) - (existing ? Buffer.byteLength(JSON.stringify(existing)) : 0);
            if (evidenceBytes > MAX_EVIDENCE_BYTES) throw new ApiError(400, "document_size", "Extracted evidence exceeds 64 MiB. Split this document into smaller files and retry.");
            doc.pages = [...doc.pages.filter(item => item.page !== page), result].sort((a, b) => a.page - b.page);
            doc.status = "needs-review";
            await save();
            entry.completedPages++;
            job.work.progress(job.documents.reduce((done, item) => done + item.completedPages, 0), job.documents.reduce((total, item) => total + item.pageCount, 0));
          };
          const pending: number[] = [];
          for (let page = 1; page <= doc.pageCount; page++) {
            const existing = doc.pages.find(item => item.page === page);
            if (existing && existing.status !== "error" && existing.structure?.status !== "unavailable") entry.completedPages++;
            else pending.push(page);
          }
          // One page more than the engine reads at once is rendered and laid out ahead, so the model does not wait for it.
          await Promise.all(Array.from({ length: Math.min((engine.concurrentPages ?? 1) + 1, pending.length) }, async () => {
            for (let page = pending.shift(); page !== undefined && !signal.aborted; page = pending.shift()) {
              try { await preparePage(page); } catch (error) { fatal ??= error; stop.abort(); }
            }
          }));
          await saving;
          if (fatal !== undefined) throw fatal;
          job.controller.signal.throwIfAborted();
          doc.relations = linkDocumentStructure(doc.pages);
          doc.status = doc.pages.every(page => page.status === "complete") ? "complete" : "needs-review";
        } catch (error) {
          doc.status = "error"; doc.error = error instanceof ApiError ? error.message : job.controller.signal.aborted ? "Preparation was cancelled. Retry to resume completed pages." : "Could not prepare this document. Check that it is readable and not password-protected, then retry.";
        } finally { await rendered?.close(); }
        await this.save(root, key, doc);
        entry.status = doc.status; entry.error = doc.error;
      } catch (error) {
        entry.status = "error"; entry.error = error instanceof ApiError ? error.message : "Could not prepare this document. Retry the review.";
      }
    }
    job.status = job.controller.signal.aborted ? "cancelled" : job.documents.every(item => item.status === "complete") ? "complete" : "needs-review";
  }

  private async outputPath(root: string, key: string) {
    let directory = root;
    for (const segment of [".opencode", "legalwork", "prepared-documents"]) {
      directory = join(directory, segment);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!within(root, await realpath(directory))) throw new ApiError(403, "document_path", "Preparation output is outside this workspace.");
    }
    return join(directory, `${key}.json`);
  }
  private async save(root: string, key: string, doc: PreparedDocument) {
    const target = await this.outputPath(root, key), temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(doc, null, 2), { mode: 0o600, flag: "wx" });
    await rename(temporary, target);
  }
  private async cached(path: string, key: string) {
    try {
      // Do not follow a replacement symlink to a file outside the cache directory.
      if (await realpath(path) !== path || (await stat(path)).size > 128 * 1024 * 1024) return;
      const doc = preparedSchema.parse(JSON.parse(await readFile(path, "utf8")));
      if (doc.key === key && doc.pageCount > 0 && doc.status !== "error") return doc;
      if (doc.key === key && doc.pages.length > 0) return { ...doc, error: undefined };
    } catch { /* Missing/stale cache is recomputed. */ }
  }
  private async job(workspace: string, id: string) {
    const job = this.jobs.get(id);
    if (!job || job.workspace !== await realpath(workspace)) throw new ApiError(404, "preparation_not_found", "Preparation run not found. Start a new run to reuse previously completed pages.");
    return job;
  }
  async status(workspace: string, id: string) {
    const job = await this.job(workspace, id);
    const scheduled = job.status === "queued" || job.status === "running" ? backgroundWork().snapshot().find(item => item.id === job.work.id) : undefined;
    // Why the run does not move right now: waiting for other background work, or paused while the user works.
    let wait: { state: "queued" | "paused"; position?: number; waitingFor?: string } | undefined;
    if (scheduled?.state === "queued") wait = { state: "queued", position: scheduled.position, waitingFor: scheduled.waitingFor };
    else if (scheduled?.state === "paused") wait = { state: "paused" };
    return { id: job.id, engine: job.engine, status: job.status, documents: job.documents.map(document => ({ ...document })), ...wait ? { wait } : {}, backgroundJobId: job.work.id };
  }
  async cancel(workspace: string, id: string) {
    const job = await this.job(workspace, id);
    job.controller.abort(); job.status = "cancelled";
    return this.status(workspace, id);
  }
  stop() { for (const job of this.jobs.values()) job.controller.abort(); }
}
