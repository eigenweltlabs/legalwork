import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFStream, ParseSpeeds } from "pdf-lib";
import type { PDFContext, PDFObject } from "pdf-lib";
import { nativeCanvas } from "../document-preparation/lazy-assets.js";
import { OCR_MAX_PAGE_BYTES, OcrError } from "./types.js";
import type { OcrPage } from "./types.js";

export const pageTooLarge = () => new OcrError("invalid-input", "This page is too large for cloud OCR.");

// Page entries that draw the page. Thumbnails, beads, actions, metadata and application data stay behind.
const PAGE_ENTRIES = new Set(["Type", "Parent", "MediaBox", "CropBox", "BleedBox", "TrimBox", "ArtBox", "Rotate", "UserUnit", "Group", "Resources", "Contents", "Annots"]);
// Annotations that show on the page. Links, pop-ups, file attachments and media do not.
const VISIBLE_ANNOTATIONS = new Set(["Text", "FreeText", "Line", "Square", "Circle", "Polygon", "PolyLine", "Highlight", "Underline", "Squiggly", "StrikeOut", "Stamp", "Caret", "Ink", "Widget", "Watermark", "Redact"]);
// Annotation entries that lead elsewhere in the document: its pages, other annotations, actions, the form tree.
const ANNOTATION_LINKS = ["P", "Parent", "Popup", "IRT", "Dest", "A", "AA", "PA", "StructParent"];
const RESOURCE_KINDS = new Set(["XObject", "Font", "ExtGState", "ColorSpace", "Pattern", "Shading", "Properties"]);
const NAME = /\/([^\s()<>[\]{}/%]*)/g;
const decodeName = (token: string) => token.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
// Fonts that draw from a font program. Type0 draws through its descendant, Type3 with content streams of its own.
const PROGRAM_FONTS = new Set(["Type1", "MMType1", "TrueType", "CIDFontType0", "CIDFontType2"]);
const FONT_PROGRAMS = ["FontFile", "FontFile2", "FontFile3"].map((key) => PDFName.of(key));
// The longer side of an A4 page, in points.
const A4 = 842;

/** The caller's own parse of a PDF, for onePagePdf. undefined: encrypted, damaged, or with other pages than the reader found. */
export async function parsePdf(bytes: Uint8Array, pageCount: number): Promise<PDFDocument | undefined> {
  try {
    const document = await PDFDocument.load(bytes, { updateMetadata: false, parseSpeed: ParseSpeeds.Fast });
    return document.getPageCount() === pageCount ? document : undefined;
  } catch { return undefined; }
}

/** Names the content draws with, including forms that use the page's resources. undefined: the content cannot be read. */
function usedNames(context: PDFContext, contents: PDFObject | undefined, resources: PDFDict | undefined) {
  const names = new Set<string>(), seen = new Set<PDFObject>();
  const forms = new Map((resources?.lookupMaybe(PDFName.of("XObject"), PDFDict)?.entries() ?? []).map(([name, value]) => [name.decodeText(), value]));
  const pending = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
  for (let item = pending.pop(); item; item = pending.pop()) {
    const stream = context.lookup(item);
    if (!(stream instanceof PDFRawStream)) return undefined;
    if (seen.has(stream)) continue;
    seen.add(stream);
    let text: string;
    try { text = Buffer.from(decodePDFRawStream(stream).decode()).toString("latin1"); } catch { return undefined; }
    for (const [, token] of text.matchAll(NAME)) {
      const name = decodeName(token);
      names.add(name);
      // A form without resources of its own draws with the page's.
      const form = context.lookup(forms.get(name));
      if (form instanceof PDFRawStream && form.dict.get(PDFName.of("Subtype")) === PDFName.of("Form") && !form.dict.has(PDFName.of("Resources"))) pending.push(form);
    }
  }
  return names;
}

function usedResources(context: PDFContext, resources: PDFDict, names: Set<string>) {
  const result = context.obj({});
  for (const [kind, value] of resources.entries()) {
    const entries = RESOURCE_KINDS.has(kind.decodeText()) ? context.lookup(value) : undefined;
    if (!(entries instanceof PDFDict)) { result.set(kind, value); continue; }
    const used = context.obj({});
    for (const [name, entry] of entries.entries()) if (names.has(name.decodeText())) used.set(name, entry);
    result.set(kind, used);
  }
  return result;
}

function* dictionaries(object: PDFObject | undefined): Generator<PDFDict> {
  if (object instanceof PDFStream) yield* dictionaries(object.dict);
  else if (object instanceof PDFDict) { yield object; for (const [, value] of object.entries()) yield* dictionaries(value); }
  else if (object instanceof PDFArray) for (const value of object.asArray()) yield* dictionaries(value);
}

/**
 * Whether every font of the document carries its glyphs. A font without them, such as the standard Helvetica most
 * generators leave out, is drawn from the reader's own fonts; an engine that has none sees a blank page.
 */
function fontsCarried(document: PDFDocument) {
  for (const [, object] of document.context.enumerateIndirectObjects()) for (const dictionary of dictionaries(object)) {
    const subtype = dictionary.get(PDFName.of("Subtype"));
    if (!(subtype instanceof PDFName) || !PROGRAM_FONTS.has(subtype.decodeText()) || !dictionary.has(PDFName.of("BaseFont"))) continue;
    const descriptor = document.context.lookup(dictionary.get(PDFName.of("FontDescriptor")));
    if (!(descriptor instanceof PDFDict) || !FONT_PROGRAMS.some((key) => descriptor.has(key))) return false;
  }
  return true;
}

/**
 * The page as a PDF of its own, for an engine that reads PDF pages: its content, images and visible annotations as they
 * are, without rendering. No metadata, outline, attachments, form tree or other page travels, nor resources that only other
 * pages draw (some producers list every page's images for each page). Changes the page in `source`, the caller's own parse.
 * undefined: the page's content cannot be read, it draws with a font it does not carry, or its PDF is larger than
 * maxBytes (a high-resolution scan); render it instead.
 */
export async function onePagePdf(source: PDFDocument, pageNumber: number, maxBytes = OCR_MAX_PAGE_BYTES, index = pageNumber - 1): Promise<OcrPage | undefined> {
  const page = source.getPage(index), node = page.node, context = source.context;
  for (const key of node.keys()) if (!PAGE_ENTRIES.has(key.decodeText())) node.delete(key);
  const resources = node.Resources();
  const names = usedNames(context, node.Contents(), resources);
  if (!names) return undefined;
  if (resources) node.set(PDFName.of("Resources"), usedResources(context, resources, names));
  const annotations = node.Annots();
  if (annotations) node.set(PDFName.of("Annots"), context.obj(annotations.asArray().flatMap((item) => {
    const annotation = context.lookup(item);
    const subtype = annotation instanceof PDFDict ? annotation.lookupMaybe(PDFName.of("Subtype"), PDFName)?.decodeText() : undefined;
    if (!(annotation instanceof PDFDict) || !subtype || !VISIBLE_ANNOTATIONS.has(subtype)) return [];
    const visible = annotation.clone(context);
    for (const key of ANNOTATION_LINKS) visible.delete(PDFName.of(key));
    return [context.register(visible)];
  })));
  const target = await PDFDocument.create({ updateMetadata: false });
  const [copied] = await target.copyPages(source, [index]);
  target.addPage(copied);
  if (!fontsCarried(target)) return undefined;
  const data = new Uint8Array(await target.save({ addDefaultPage: false, updateFieldAppearances: false }));
  if (data.byteLength > Math.min(maxBytes, OCR_MAX_PAGE_BYTES)) return undefined;
  const box = page.getCropBox(), turned = Math.abs(page.getRotation().angle) % 180 === 90;
  const points = (value: number) => Math.min(20000, Math.max(1, Math.round(value)));
  return { pageNumber, mimeType: "application/pdf", width: points(turned ? box.height : box.width), height: points(turned ? box.width : box.height), data };
}

/** JPEG of an image, scaled; transparent parts become white paper. */
async function jpeg(data: Uint8Array, scale: number) {
  const { createCanvas, loadImage } = await nativeCanvas();
  const source = await loadImage(Buffer.from(data));
  const width = Math.max(1, Math.floor(source.width * scale)), height = Math.max(1, Math.floor(source.height * scale));
  const canvas = createCanvas(width, height), context = canvas.getContext("2d");
  context.fillStyle = "#fff"; context.fillRect(0, 0, width, height);
  context.drawImage(source, 0, 0, width, height);
  return new Uint8Array(await canvas.encode("jpeg", 92));
}

/**
 * A one-page PDF showing an image page, A4-sized on its longer side so the image keeps its resolution. A JPEG is embedded
 * as it is; PNG and WebP become a JPEG natively first (pdf-lib decodes PNG in JavaScript, seconds per scanned page).
 * The image shrinks until the PDF fits `maxBytes`.
 */
export async function imagePdf(page: OcrPage, maxBytes: number): Promise<Uint8Array> {
  let image = page.mimeType === "image/jpeg" ? page.data : undefined, scale = 1;
  for (let attempt = 0; attempt < 6; attempt++) {
    const pdf = await PDFDocument.create({ updateMetadata: false });
    image ??= await jpeg(page.data, scale);
    const embedded = await pdf.embedJpg(image).catch(async () => pdf.embedJpg(image = await jpeg(page.data, scale)));
    const ratio = A4 / Math.max(embedded.width, embedded.height);
    const size = { width: embedded.width * ratio, height: embedded.height * ratio };
    pdf.addPage([size.width, size.height]).drawImage(embedded, { x: 0, y: 0, ...size });
    const bytes = await pdf.save({ addDefaultPage: false });
    if (bytes.byteLength <= maxBytes) return bytes;
    scale *= Math.min(0.9, Math.sqrt(maxBytes / bytes.byteLength) * 0.95);
    image = undefined;
  }
  throw pageTooLarge();
}
