import { expect, test } from "bun:test";
import { PDFDocument, PDFName, rgb } from "pdf-lib";
import { PdfReader } from "./pdf-reader.js";
import { OcrService } from "./ocr/service.js";
import { OcrError } from "./ocr/types.js";
import type { OcrPage } from "./ocr/types.js";

async function document() {
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 200]).drawText("Short native text", { x: 10, y: 170, size: 12 });
  const mixed = pdf.addPage([200, 200]);
  mixed.drawText("Text plus logo", { x: 10, y: 170, size: 12 });
  mixed.drawRectangle({ x: 10, y: 20, width: 20, height: 20, color: rgb(1, 0, 0) });
  pdf.addPage([200, 200]).drawRectangle({ x: 0, y: 0, width: 100, height: 100, color: rgb(0, 0, 0) });
  return pdf.save();
}
function fixture(recognize: (page: OcrPage, signal: AbortSignal) => Promise<string> = async page => `Recognized page ${page.pageNumber}`) {
  const calls: number[] = [];
  let snapshots = 0, fingerprint = "settings-1";
  const reader = new PdfReader({ async serviceSnapshot() {
    snapshots++;
    return { fingerprint, service: new OcrService([{ info: { id: "test", label: "Test", model: "test", execution: "local", regions: false, languages: null, warnings: [] },
      async recognize(page, context) { calls.push(page.pageNumber); return { text: await recognize(page, context.signal), regions: [], truncated: false }; },
    }], "test") };
  } });
  return { reader, calls, snapshots: () => snapshots, configure: (value: string) => { fingerprint = value; } };
}
const signal = () => new AbortController().signal;

test("native PDF text, including short pages and drawings, does not initialize OCR", async () => {
  const state = fixture();
  const result = await state.reader.read(await document(), { pages: [1, 2] }, signal());
  expect(result.extraction).toBe("native"); expect(result.complete).toBe(true);
  expect(result.pages.map(page => page.text.trim())).toEqual(["Short native text", "Text plus logo"]);
  expect(state.snapshots()).toBe(0); expect(state.calls).toEqual([]);
});

test("default text reads report pages without embedded text without initializing OCR", async () => {
  const state = fixture(), bytes = await document();
  const result = await state.reader.read(bytes, {}, signal());
  expect(result.pages.map(page => page.extraction)).toEqual(["native", "native", "native"]);
  expect(result.pages[2]).toMatchObject({ text: "", embedded_text_chars: 0 });
  expect(result.complete).toBe(false);
  expect(state.snapshots()).toBe(0); expect(state.calls).toEqual([]);
});

test("explicit OCR reuses successful pages and invalidates them after settings change", async () => {
  const state = fixture(), bytes = await document(), options = { ocr: true, pages: [3] };
  const result = await state.reader.read(bytes, options, signal());
  expect(result.pages[0]).toMatchObject({ text: "Recognized page 3", embedded_text_chars: 0 });
  expect(result.complete).toBe(true);
  await state.reader.read(bytes, options, signal()); expect(state.calls).toEqual([3]);
  state.configure("settings-2");
  await state.reader.read(bytes, options, signal()); expect(state.calls).toEqual([3, 3]);
});

test("explicit OCR selects only requested pages and replaces overlapping native text", async () => {
  const state = fixture();
  const result = await state.reader.read(await document(), { ocr: true, pages: [2, 2] }, signal());
  expect(state.calls).toEqual([2]); expect(result.pages[0]).toMatchObject({ page: 2, text: "Recognized page 2", extraction: "ocr" });
  expect(result.pages[0]?.embedded_text_chars).toBeGreaterThan(0);
});

test("embedded text and OCR can be requested together without losing either source", async () => {
  const state = fixture();
  const result = await state.reader.read(await document(), { text: true, ocr: true, pages: [2] }, signal());
  expect(result.pages[0]).toMatchObject({ page: 2, text: "Recognized page 2", extraction: "ocr" });
  expect(result.pages[0]?.native_text?.trim()).toBe("Text plus logo");
  expect(state.calls).toEqual([2]);
});

test("explicit text-only reads do not initialize OCR for scanned pages", async () => {
  const state = fixture();
  const result = await state.reader.read(await document(), { text: true, pages: [3] }, signal());
  expect(result.pages).toEqual([{ page: 3, text: "", extraction: "native", embedded_text_chars: 0 }]);
  expect(result.complete).toBe(false);
  expect(state.snapshots()).toBe(0);
});

test("selected text and explicit OCR pages ignore oversized unrequested text", async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 200]).drawText("Selected contract marker", { x: 10, y: 170, size: 12 });
  pdf.addPage([200, 200]);
  // Keep every character inside the page bounds so PDF.js does not clip the
  // fixture down to a small amount of text before the limit is exercised.
  for (let i = 0; i < 3; i++) pdf.addPage([200, 200]).drawText("x".repeat(700_000), { x: 10, y: 170, size: 0.0001 });
  const bytes = await pdf.save(), state = fixture();
  const native = await state.reader.read(bytes, { pages: [1] }, signal());
  expect(native.page_count).toBe(5);
  expect(native.pages.map(page => page.text.trim())).toEqual(["Selected contract marker"]);
  expect(state.snapshots()).toBe(0);
  const explicit = await state.reader.read(bytes, { pages: [1], ocr: true }, signal());
  expect(explicit.page_count).toBe(5);
  expect(explicit.pages[0]).toMatchObject({ page: 1, text: "Recognized page 1", extraction: "ocr" });
  const scanned = await state.reader.read(bytes, { pages: [2], ocr: true }, signal());
  expect(scanned.page_count).toBe(5);
  expect(scanned.pages).toEqual([{ page: 2, text: "Recognized page 2", extraction: "ocr", embedded_text_chars: 0 }]);
  expect(state.calls).toEqual([1, 2]);
  await expect(state.reader.read(bytes, {}, signal())).rejects.toThrow("2 million characters");
});

test("OCR failure is reported as partial without retrying or discarding native text", async () => {
  const state = fixture(async () => { throw new OcrError("runtime-unavailable", "Install the OCR model."); });
  const result = await state.reader.read(await document(), { ocr: true, pages: [1] }, signal());
  expect(result.complete).toBe(false); expect(result.pages[0]?.text).toContain("Short native text");
  expect(result.pages[0]?.error).toBe("Install the OCR model."); expect(state.calls).toEqual([1]);
});

test("repeated failures do not immediately invoke OCR again for unchanged pages and settings", async () => {
  const state = fixture(async () => { throw new OcrError("runtime-unavailable", "Install the OCR model."); });
  const bytes = await document();
  await state.reader.read(bytes, { ocr: true, pages: [3] }, signal());
  const repeated = await state.reader.read(bytes, { ocr: true, pages: [3] }, signal());
  expect(repeated.pages[0]?.error).toContain("OCR was not repeated"); expect(state.calls).toEqual([3]);
  state.configure("settings-2");
  await state.reader.read(bytes, { ocr: true, pages: [3] }, signal()); expect(state.calls).toEqual([3, 3]);
});

test("invalid PDFs and nonexistent pages fail before OCR", async () => {
  const state = fixture();
  await expect(state.reader.read(new Uint8Array([1, 2, 3]), {}, signal())).rejects.toThrow("readable PDF");
  await expect(state.reader.read(await document(), { pages: [4] }, signal())).rejects.toThrow("3 pages");
  expect(state.calls).toEqual([]);
});

test("large scans are readable as text and oversized OCR explains how to select a batch", async () => {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < 101; i++) pdf.addPage([200, 200]);
  const bytes = await pdf.save(), state = fixture();
  const text = await state.reader.read(bytes, { text: true }, signal());
  expect(text.pages).toHaveLength(101); expect(text.complete).toBe(false);
  await expect(state.reader.read(bytes, { ocr: true }, signal())).rejects.toMatchObject({ code: "pdf_ocr_pages" });
  await expect(state.reader.read(bytes, { ocr: true }, signal())).rejects.toThrow("offset/limit only paginate returned text");
  expect(state.snapshots()).toBe(0);
  const selected = await state.reader.read(bytes, { ocr: true, pages: [101] }, signal());
  expect(selected.pages[0]).toMatchObject({ page: 101, text: "Recognized page 101", extraction: "ocr" });
  expect(state.calls).toEqual([101]);
});

test("cancellation interrupts OCR and does not become a successful partial read", async () => {
  const controller = new AbortController();
  const state = fixture(async () => { controller.abort(); return "cancelled"; });
  await expect(state.reader.read(await document(), { ocr: true, pages: [3] }, controller.signal)).rejects.toThrow();
  expect(state.calls).toEqual([3]);
});

test("remote OCR reads several pages of one scan at once, within the engine's limit, in page order", async () => {
  const pdf = await PDFDocument.create();
  for (let index = 0; index < 7; index++) pdf.addPage([200, 200]).drawRectangle({ x: 0, y: 0, width: 100, height: 100, color: rgb(0, 0, 0) });
  const bytes = await pdf.save();
  async function read(execution: "remote" | "local") {
    let active = 0, peak = 0;
    const reader = new PdfReader({ async serviceSnapshot() {
      return { fingerprint: execution, service: new OcrService([{ info: { id: "test", label: "Test", model: "test", execution, regions: false, languages: null, warnings: [], concurrentPages: 3 },
        async recognize(page) {
          peak = Math.max(peak, ++active);
          await new Promise(resolve => setTimeout(resolve, 20 + (7 - page.pageNumber) * 5));
          active--;
          return { text: `Recognized page ${page.pageNumber}`, regions: [], truncated: false };
        },
      }], "test") };
    } });
    const result = await reader.read(bytes, { ocr: true }, signal());
    return { result, peak };
  }
  const remote = await read("remote");
  expect(remote.peak).toBe(3);
  expect(remote.result.complete).toBe(true);
  expect(remote.result.pages.map(page => page.text)).toEqual([1, 2, 3, 4, 5, 6, 7].map(number => `Recognized page ${number}`));
  expect((await read("local")).peak).toBe(1);
});

test("an engine that reads PDF pages gets each scanned page as a PDF of its own, and nothing is rendered", async () => {
  const pdf = await PDFDocument.create();
  pdf.setTitle("Synthetic matter");
  for (let index = 0; index < 3; index++) pdf.addPage([200 + index, 300]).drawRectangle({ x: 0, y: 0, width: 100, height: 100, color: rgb(0, 0, 0) });
  const bytes = await pdf.save(), received: OcrPage[] = [];
  let renders = 0;
  const reader = new PdfReader({ async serviceSnapshot() {
    return { fingerprint: "pdf", service: new OcrService([{ info: { id: "cloud", label: "Cloud", model: "cloud", execution: "remote", regions: false, languages: null, warnings: [], concurrentPages: 2, input: "pdf" },
      async recognize(page) { received.push(page); return { text: `Recognized page ${page.pageNumber}`, regions: [], truncated: false }; },
    }], "cloud") };
  } }, async () => { renders++; throw new Error("no page may be rendered"); });
  const result = await reader.read(bytes, { ocr: true, pages: [1, 3] }, signal());
  expect(result.pages.map(page => page.text)).toEqual(["Recognized page 1", "Recognized page 3"]);
  expect(renders).toBe(0);
  expect(received.map(page => [page.pageNumber, page.mimeType, page.width])).toEqual([[1, "application/pdf", 200], [3, "application/pdf", 202]]);
  for (const page of received) {
    const split = await PDFDocument.load(page.data, { updateMetadata: false });
    expect(split.getPageCount()).toBe(1);
    expect(split.getTitle()).toBeUndefined();
  }
});

test("a page that cannot be copied is rendered for an engine that reads PDF pages", async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([200, 200]);
  page.node.set(PDFName.of("Contents"), pdf.context.register(pdf.context.stream("q Q", { Filter: "JBIG2Decode" })));
  const received: string[] = [];
  let renders = 0;
  const reader = new PdfReader({ async serviceSnapshot() {
    return { fingerprint: "pdf", service: new OcrService([{ info: { id: "cloud", label: "Cloud", model: "cloud", execution: "remote", regions: false, languages: null, warnings: [], input: "pdf" },
      async recognize(page) { received.push(page.mimeType); return { text: "Recognized", regions: [], truncated: false }; },
    }], "cloud") };
  } }, async () => {
    renders++;
    return { pageCount: 1, async close() {}, async page(number) {
      return { nativeText: "", image: { pageNumber: number, mimeType: "image/png", width: 1, height: 1, data: new Uint8Array([1]) } };
    } };
  });
  expect((await reader.read(await pdf.save(), { ocr: true }, signal())).pages[0]?.text).toBe("Recognized");
  expect(renders).toBe(1); expect(received).toEqual(["image/png"]);
});

test("a page whose PDF is larger than the engine reads is rendered for it, and the read succeeds", async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 300]).drawRectangle({ x: 0, y: 0, width: 100, height: 100, color: rgb(0, 0, 0) });
  const received: string[] = [];
  let renders = 0;
  const reader = new PdfReader({ async serviceSnapshot() {
    return { fingerprint: "pdf-small", service: new OcrService([{ info: { id: "cloud", label: "Cloud", model: "cloud", execution: "remote", regions: false, languages: null, warnings: [], input: "pdf", pdfMaxBytes: 64 },
      async recognize(page) { received.push(page.mimeType); return { text: "Recognized", regions: [], truncated: false }; },
    }], "cloud") };
  } }, async () => {
    renders++;
    return { pageCount: 1, async close() {}, async page(number) {
      return { nativeText: "", image: { pageNumber: number, mimeType: "image/png", width: 1, height: 1, data: new Uint8Array([1]) } };
    } };
  });
  const result = await reader.read(await pdf.save(), { ocr: true }, signal());
  expect(result).toMatchObject({ complete: true, pages: [{ text: "Recognized" }] });
  expect(renders).toBe(1); expect(received).toEqual(["image/png"]);
});
