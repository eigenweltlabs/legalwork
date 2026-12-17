import { expect, test } from "bun:test";
import { createCanvas } from "@napi-rs/canvas";
import { decodePDFRawStream, degrees, PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream } from "pdf-lib";
import { imagePdf, onePagePdf, parsePdf } from "./pdf-pages.js";

async function scan(label: string, format: "jpeg" | "png" | "webp" = "jpeg", width = 300, height = 400) {
  const canvas = createCanvas(width, height), context = canvas.getContext("2d");
  context.fillStyle = "#fff"; context.fillRect(0, 0, width, height);
  context.fillStyle = "#000"; context.font = "24px sans-serif"; context.fillText(label, 20, 60);
  // A bar as long as the label tells scans apart where CI has no fonts to draw the text.
  context.fillRect(20, 100, 10 * label.length, 20);
  return new Uint8Array(format === "png" ? await canvas.encode("png") : await canvas.encode(format, 90));
}
const images = (document: PDFDocument) => document.context.enumerateIndirectObjects().flatMap(([, object]) =>
  object instanceof PDFRawStream && object.dict.get(PDFName.of("Subtype")) === PDFName.of("Image") ? [object] : []);
const text = (document: PDFDocument) => document.context.enumerateIndirectObjects().flatMap(([, object]) => {
  if (!(object instanceof PDFRawStream)) return [];
  try { return [Buffer.from(decodePDFRawStream(object).decode()).toString("latin1")]; } catch { return []; }
}).join("\n");

/** Three pages; the scanned second and third share one resource dictionary, as some producers write. */
async function source() {
  const pdf = await PDFDocument.create();
  pdf.setTitle("Synthetic matter title"); pdf.setAuthor("Synthetic author");
  await pdf.attach(new TextEncoder().encode("attached notes"), "notes.txt", { mimeType: "text/plain" });
  pdf.addPage([200, 200]).drawText("First page", { x: 10, y: 170, size: 12 });
  const second = pdf.addPage([300, 400]), third = pdf.addPage([300, 400]);
  second.drawImage(await pdf.embedJpg(await scan("Second page")), { x: 0, y: 0, width: 300, height: 400 });
  third.drawImage(await pdf.embedJpg(await scan("Third page")), { x: 0, y: 0, width: 300, height: 400 });
  const shared = second.node.Resources()!, xobjects = shared.lookup(PDFName.of("XObject"), PDFDict);
  for (const [name, ref] of third.node.Resources()!.lookup(PDFName.of("XObject"), PDFDict).entries()) xobjects.set(name, ref);
  third.node.set(PDFName.of("Resources"), shared);
  const link = pdf.context.register(pdf.context.obj({ Type: "Annot", Subtype: "Link", Rect: [0, 0, 10, 10], Dest: [third.ref, "Fit"] }));
  const square = pdf.context.register(pdf.context.obj({ Type: "Annot", Subtype: "Square", Rect: [10, 10, 50, 50], C: [1, 0, 0], P: second.ref }));
  second.node.set(PDFName.of("Annots"), pdf.context.obj([link, square]));
  second.node.set(PDFName.of("Thumb"), pdf.context.register(pdf.context.stream("thumbnail", { Width: 1, Height: 1 })));
  return pdf.save();
}

test("a split page is one page with its own content only: no metadata, attachments, links or other pages' images", async () => {
  const bytes = await source();
  const original = await PDFDocument.load(bytes);
  const page = await onePagePdf((await parsePdf(bytes, 3))!, 2);
  expect(page).toMatchObject({ pageNumber: 2, mimeType: "application/pdf", width: 300, height: 400 });
  expect(Buffer.from(page!.data.subarray(0, 5)).toString()).toBe("%PDF-");
  const split = await PDFDocument.load(page!.data, { updateMetadata: false });
  expect(split.getPageCount()).toBe(1);
  // Checked first: reading the title creates an empty information dictionary.
  expect(split.context.trailerInfo.Info).toBeUndefined();
  expect(split.getTitle()).toBeUndefined(); expect(split.getAuthor()).toBeUndefined();
  expect(split.catalog.get(PDFName.of("Names"))).toBeUndefined();
  expect(Buffer.from(page!.data).includes("attached notes")).toBe(false);
  // The scan travels byte for byte; the third page's image, listed in the shared resources, does not.
  const [image] = images(split);
  expect(images(split)).toHaveLength(1);
  const secondImage = images(original).find(each => Buffer.from(each.contents).equals(Buffer.from(image!.contents)));
  expect(secondImage).toBeDefined();
  expect(Buffer.from(image!.contents).equals(Buffer.from(images(original).find(each => each !== secondImage)!.contents))).toBe(false);
  const node = split.getPage(0).node;
  expect(node.get(PDFName.of("Thumb"))).toBeUndefined();
  // The square shows on the page; the link to page 3 does not, and nothing points back into the source.
  const annotations = node.lookup(PDFName.of("Annots"), PDFArray).asArray().map(item => split.context.lookup(item, PDFDict));
  expect(annotations.map(each => each.lookup(PDFName.of("Subtype"), PDFName).decodeText())).toEqual(["Square"]);
  expect(annotations[0]!.has(PDFName.of("P"))).toBe(false);
  // A page whose PDF is larger than the engine reads is left to rendering.
  expect(await onePagePdf((await parsePdf(bytes, 3))!, 2, page!.data.byteLength - 1)).toBeUndefined();
  expect((await onePagePdf((await parsePdf(bytes, 3))!, 2, page!.data.byteLength))?.data).toEqual(page!.data);
});

test("text in a font the page does not carry is left to rendering; text in a font it carries travels as text", async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 200]).drawText("Embedded text", { x: 10, y: 170, size: 12 });
  const bytes = await pdf.save();
  // The standard Helvetica comes without glyphs: an engine without that font would see a blank page.
  expect(await onePagePdf((await parsePdf(bytes, 1))!, 1)).toBeUndefined();
  const font = pdf.context.enumerateIndirectObjects().map(([, object]) => object)
    .find((object): object is PDFDict => object instanceof PDFDict && object.get(PDFName.of("Subtype")) === PDFName.of("Type1"))!;
  font.set(PDFName.of("FontDescriptor"), pdf.context.register(pdf.context.obj({ Type: "FontDescriptor", FontName: "Helvetica",
    FontFile2: pdf.context.register(pdf.context.stream("glyphs")) })));
  const page = await onePagePdf((await parsePdf(await pdf.save(), 1))!, 1);
  expect(text(await PDFDocument.load(page!.data))).toContain("Tj");
});

test("a page whose content cannot be read, an encrypted file and a different page count are left to rendering", async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([200, 200]);
  page.node.set(PDFName.of("Contents"), pdf.context.register(pdf.context.stream("q Q", { Filter: "JBIG2Decode" })));
  const bytes = await pdf.save();
  expect(await onePagePdf((await parsePdf(bytes, 1))!, 1)).toBeUndefined();
  expect(await parsePdf(bytes, 2)).toBeUndefined();
  pdf.context.trailerInfo.Encrypt = pdf.context.register(pdf.context.obj({ Filter: "Standard", V: 1, R: 2 }));
  expect(await parsePdf(await pdf.save(), 1)).toBeUndefined();
});

test("a rotated page reports its displayed size", async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([500, 130]).setRotation(degrees(90));
  const page = await onePagePdf((await parsePdf(await pdf.save(), 1))!, 1);
  expect(page).toMatchObject({ width: 130, height: 500 });
});

test("images become a one-page A4-sized PDF; a JPEG is embedded as it is and large images shrink to the limit", async () => {
  const photo = await scan("Photo", "jpeg");
  const fromJpeg = await PDFDocument.load(await imagePdf({ pageNumber: 1, mimeType: "image/jpeg", width: 300, height: 400, data: photo }, 8 * 1024 * 1024));
  expect(fromJpeg.getPageCount()).toBe(1);
  expect(fromJpeg.getPage(0).getSize()).toEqual({ width: 631.5, height: 842 });
  expect(Buffer.from(images(fromJpeg)[0]!.contents).equals(Buffer.from(photo))).toBe(true);
  for (const format of ["png", "webp"] as const) {
    const converted = await PDFDocument.load(await imagePdf({ pageNumber: 1, mimeType: `image/${format}`, width: 300, height: 400, data: await scan("Scan", format) }, 8 * 1024 * 1024));
    expect(images(converted)).toHaveLength(1);
    expect(images(converted)[0]!.dict.get(PDFName.of("Filter"))).toBe(PDFName.of("DCTDecode"));
  }
  const large = await scan("Large", "png", 1600, 2200);
  const unlimited = await imagePdf({ pageNumber: 1, mimeType: "image/png", width: 1600, height: 2200, data: large }, 64 * 1024 * 1024);
  const limit = Math.floor(unlimited.byteLength / 3);
  expect((await imagePdf({ pageNumber: 1, mimeType: "image/png", width: 1600, height: 2200, data: large }, limit)).byteLength).toBeLessThanOrEqual(limit);
  await expect(imagePdf({ pageNumber: 1, mimeType: "image/png", width: 1600, height: 2200, data: large }, 200)).rejects.toThrow("too large for cloud OCR");
});
