import type { Canvas } from "@napi-rs/canvas";
import { nativeCanvas, pdfAsset } from "./lazy-assets.js";
import type { OcrContent, OcrPage } from "../ocr/types.js";
import { pdfQuoteRegions } from "./highlights.js";
import { ApiError } from "../errors.js";

export type RenderedPage = { image: OcrPage; nativeText: string; highlights?: OcrContent["regions"][number]["box"][] };
export type RenderedDocument = { pageCount: number; page: (number: number, signal: AbortSignal, quote?: string) => Promise<RenderedPage>; close: () => Promise<void> };
function canvasFactory({ createCanvas }: Awaited<ReturnType<typeof nativeCanvas>>) {
  return class CanvasFactory {
    create(width: number, height: number) { const canvas = createCanvas(width, height); return { canvas, context: canvas.getContext("2d") }; }
    reset(target: { canvas: Canvas }, width: number, height: number) { target.canvas.width = width; target.canvas.height = height; }
    destroy(target: { canvas: Canvas }) { target.canvas.width = 0; target.canvas.height = 0; }
  };
}
class BinaryDataFactory {
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    const directories: Record<string, string> = { cMapUrl: "cmaps", standardFontDataUrl: "standard_fonts", wasmUrl: "wasm" };
    const directory = directories[kind];
    if (!directory) throw new Error("Unsupported PDF asset kind");
    return pdfAsset(`${directory}/${filename}`);
  }
}
let renderer: Promise<typeof import("pdfjs-dist/legacy/build/pdf.mjs")> | undefined;
function loadRenderer() {
  renderer ??= (async () => {
    const { DOMMatrix, Path2D } = await nativeCanvas();
    if (!Reflect.has(globalThis, "DOMMatrix")) Reflect.set(globalThis, "DOMMatrix", DOMMatrix);
    if (!Reflect.has(globalThis, "Path2D")) Reflect.set(globalThis, "Path2D", Path2D);
    // Static module paths let Bun embed the worker instead of loading a sibling file.
    Reflect.set(globalThis, "pdfjsWorker", await import("pdfjs-dist/legacy/build/pdf.worker.mjs"));
    return import("pdfjs-dist/legacy/build/pdf.mjs");
  })();
  return renderer;
}
const MAX_PIXELS = 16_000_000;

/** Render at 144 dpi, bounded per page. PDF.js applies the page's crop and rotation. */
export async function openDocument(bytes: Uint8Array, kind: "pdf" | "image"): Promise<RenderedDocument> {
  const canvasModule = await nativeCanvas(), { createCanvas, loadImage } = canvasModule;
  if (kind === "image") {
    const source = await loadImage(Buffer.from(bytes));
    if (!source.width || !source.height || source.width * source.height > 40_000_000) throw new Error("Image exceeds 40 million pixels.");
    return {
      pageCount: 1,
      async page(number, signal) {
        signal.throwIfAborted();
        const scale = Math.min(1, Math.sqrt(MAX_PIXELS / (source.width * source.height)));
        const width = Math.max(1, Math.floor(source.width * scale)), height = Math.max(1, Math.floor(source.height * scale));
        const canvas = createCanvas(width, height);
        canvas.getContext("2d").drawImage(source, 0, 0, width, height);
        return { nativeText: "", image: { pageNumber: number, mimeType: "image/png", width, height, data: new Uint8Array(await canvas.encode("png")) } };
      },
      async close() {},
    };
  }
  const { getDocument } = await loadRenderer();
  const loading = getDocument({
    data: new Uint8Array(bytes), useSystemFonts: true, verbosity: 0, stopAtErrors: true,
    CanvasFactory: canvasFactory(canvasModule), BinaryDataFactory, useWorkerFetch: false,
  });
  let pdf;
  try { pdf = await loading.promise; } catch (error) { await loading.destroy(); throw error; }
  if (pdf.numPages > 1000) { await loading.destroy(); throw new Error("Review documents must contain at most 1000 pages."); }
  return {
    pageCount: pdf.numPages,
    async page(number, signal, quote) {
      signal.throwIfAborted();
      const page = await pdf.getPage(number);
      const unit = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(2, Math.sqrt(MAX_PIXELS / (unit.width * unit.height))) });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      // PDF.js types describe a browser canvas, but its supported Node renderer uses napi canvas.
      const task = page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport });
      const abort = () => task.cancel();
      signal.addEventListener("abort", abort, { once: true });
      try {
        if (signal.aborted) task.cancel();
        await task.promise;
        const content = await page.getTextContent();
        const nativeText = content.items.map(item => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("").trim();
        const context = canvas.getContext("2d");
        const highlights = quote ? pdfQuoteRegions(content, viewport, quote, (text, family, size) => {
          context.font = `${size}px ${family}`;
          return context.measureText(text).width;
        }) : undefined;
        signal.throwIfAborted();
        return { nativeText, highlights, image: { pageNumber: number, mimeType: "image/png", width: canvas.width, height: canvas.height, data: new Uint8Array(await canvas.encode("png")) } };
      } finally { signal.removeEventListener("abort", abort); page.cleanup(); }
    },
    close: () => loading.destroy(),
  };
}

/** Text-only extraction avoids image rendering and OCR for searchable PDFs. */
export async function extractPdfText(bytes: Uint8Array, signal: AbortSignal, selectedPages?: number[]) {
  const result = await inspectPdfPages(bytes, signal, false, selectedPages);
  return { pageCount: result.pageCount, pages: result.pages.map(({ page, text }) => ({ page, text })) };
}

/** Native text is sufficient only when no visual additions need recognition.
 * Images, drawn paths and annotations can carry handwritten amendments even on
 * an otherwise searchable page. Text length alone cannot establish coverage. */
export async function inspectPdfText(bytes: Uint8Array, signal: AbortSignal, inspectVisualAdditions = true): Promise<Array<{ text: string; needsOcr: boolean }>> {
  return (await inspectPdfPages(bytes, signal, inspectVisualAdditions)).pages.map(({ text, needsOcr }) => ({ text, needsOcr }));
}

async function inspectPdfPages(bytes: Uint8Array, signal: AbortSignal, inspectVisualAdditions: boolean, selectedPages?: number[]) {
  const { getDocument, OPS } = await loadRenderer();
  const loading = getDocument({ data: new Uint8Array(bytes), verbosity: 0, stopAtErrors: true, useSystemFonts: true, useWorkerFetch: false, BinaryDataFactory });
  const abort = () => { void loading.destroy(); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const pdf = await loading.promise;
    if (pdf.numPages > 1000) throw new Error("PDFs must contain at most 1000 pages.");
    const selected = [...new Set(selectedPages ?? Array.from({ length: pdf.numPages }, (_, i) => i + 1))].sort((a, b) => a - b);
    if (selected.some(page => !Number.isInteger(page) || page < 1 || page > pdf.numPages))
      throw new ApiError(400, "pdf_page", `This PDF has ${pdf.numPages} pages. Choose existing page numbers.`);
    const pages: Array<{ page: number; text: string; needsOcr: boolean }> = []; let size = 0;
    for (const i of selected) {
      signal.throwIfAborted();
      const page = await pdf.getPage(i), content = await page.getTextContent();
      const text = content.items.map(item => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("");
      size += text.length;
      if (size > 2_000_000) throw new ApiError(400, "pdf_text_size", "PDF text exceeds 2 million characters. Select fewer source pages with pages. offset/limit only paginate returned text and do not reduce extraction work.");
      if (!inspectVisualAdditions) { pages.push({ page: i, text, needsOcr: !text.trim() }); page.cleanup(); continue; }
      const [operators, annotations] = await Promise.all([page.getOperatorList(), page.getAnnotations()]);
      const visual = operators.fnArray.some(op => [OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject, OPS.constructPath, OPS.shadingFill].includes(op));
      const additions = annotations.some(annotation => annotation.subtype !== "Link");
      pages.push({ page: i, text, needsOcr: !text.trim() || visual || additions }); page.cleanup();
    }
    return { pageCount: pdf.numPages, pages };
  } finally { signal.removeEventListener("abort", abort); await loading.destroy(); }
}
