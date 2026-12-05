import type JSZip from "jszip";

/**
 * Give every body paragraph a Word paragraph id (w14:paraId) before the editor
 * reads the file.
 *
 * The pinned editor allocates a missing id with one ProseMirror step per
 * paragraph, and each step copies and re-checks the whole document, so a
 * generated or converted file with thousands of id-less paragraphs froze the
 * window for seconds (6,000 paragraphs: about 6 s). Word-saved files carry ids
 * and are passed through untouched.
 *
 * Only word/document.xml is rewritten: the editor allocates ids for the main
 * story alone (headers, footers, notes and comments keep theirs or get none).
 * The rewrite is textual, so every other byte of the part stays as it was.
 */

const W14 = "http://schemas.microsoft.com/office/word/2010/wordml";
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
/** Paragraph start tags, and the AlternateContent fallback whose copies the editor ignores. */
const TAG = /<(\/?)(w:p|mc:Fallback)(?=[\s/>])([^>]*)>/g;
const PARA_ID = /\sw14:paraId="([^"]*)"/;
const ANY_PARA_ID = /w14:paraId="([0-9A-Fa-f]{8})"/g;
/** Other parts whose ids a new one must not repeat. */
const OTHER_STORIES = /^word\/(header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/;
/** Yield to the window after this much uninterrupted work. */
const SLICE_MS = 8;

/** Word's rule: 8 hex digits, above 0 and below 0x80000000 (the editor keeps ids below 0x7FFFFFFF). */
const validId = (id: string) => /^[0-9A-Fa-f]{8}$/.test(id) && parseInt(id, 16) > 0 && parseInt(id, 16) < 0x7fffffff;

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * The editor buffer for this package: a copy with ids on every body paragraph,
 * or null when every body paragraph already has a unique one (or the part is
 * written in a way this textual pass does not handle; the editor then
 * allocates as before).
 *
 * A duplicate id keeps its first paragraph; later ones get fresh ids, which is
 * what the editor's own allocator does with them.
 */
export async function withParagraphIds(zip: JSZip, documentXml: string): Promise<ArrayBuffer | null> {
  const root = documentXml.match(/<w:document\b[^>]*>/);
  if (!root || !root[0].includes(`xmlns:w="${W}"`) || /<!--|<!\[CDATA\[/.test(documentXml)) return null;
  const w14 = root[0].match(/\sxmlns:w14="([^"]*)"/);
  if (w14 && w14[1] !== W14) return null;

  // Find the paragraphs that need an id, yielding so a large part never blocks the window.
  const pending: { at: number; length: number; replace: boolean }[] = [];
  const seen = new Set<string>();
  const taken = new Set<string>();
  let fallback = 0;
  let started = performance.now();
  TAG.lastIndex = 0;
  for (let match = TAG.exec(documentXml), count = 0; match; match = TAG.exec(documentXml), count++) {
    if (count % 1024 === 0 && performance.now() - started > SLICE_MS) { await pause(); started = performance.now(); }
    const [, closing, name, attributes] = match;
    if (name === "mc:Fallback") {
      if (!attributes.endsWith("/")) fallback += closing ? -1 : 1;
      continue;
    }
    if (closing) continue;
    const id = attributes.match(PARA_ID);
    const key = id?.[1].toUpperCase();
    if (fallback > 0) { if (key) taken.add(key); continue; }
    if (key && !seen.has(key)) { seen.add(key); taken.add(key); continue; }
    // A malformed id is replaced by the editor's parser without the costly allocation; leave it.
    if (id && !validId(id[1])) continue;
    pending.push(id ? { at: match.index + 4 + (id.index ?? 0), length: id[0].length, replace: true } : { at: match.index + 4, length: 0, replace: false });
  }
  if (pending.length === 0) return null;

  for (const [path, file] of Object.entries(zip.files)) {
    if (!OTHER_STORIES.test(path) || file.dir) continue;
    for (const match of (await file.async("string")).matchAll(ANY_PARA_ID)) taken.add(match[1].toUpperCase());
  }
  const fresh = () => {
    let id: string;
    do id = (1 + Math.floor(Math.random() * 0x7ffffffe)).toString(16).toUpperCase().padStart(8, "0");
    while (taken.has(id));
    taken.add(id);
    return id;
  };

  const parts: string[] = [];
  let from = 0;
  for (const edit of pending) {
    parts.push(documentXml.slice(from, edit.at), ` w14:paraId="${fresh()}"`);
    from = edit.at + edit.length;
  }
  parts.push(documentXml.slice(from));
  let xml = parts.join("");

  // Declare the namespace on the document element, and list it as ignorable where the file lists any.
  const head = xml.match(/<w:document\b[^>]*>/)!;
  let start = head[0];
  if (!w14) start = start.replace("<w:document", `<w:document xmlns:w14="${W14}"`);
  start = start.replace(/(\smc:Ignorable=")([^"]*)"/, (all, prefix: string, list: string) => list.split(/\s+/).includes("w14") ? all : `${prefix}${list ? `${list} ` : ""}w14"`);
  xml = xml.slice(0, head.index) + start + xml.slice(head.index! + head[0].length);

  // In memory only: the editor writes its own package on save, so skip compressing the large part.
  zip.file("word/document.xml", xml, { compression: "STORE", createFolders: false });
  return zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE", compressionOptions: { level: 1 } });
}
