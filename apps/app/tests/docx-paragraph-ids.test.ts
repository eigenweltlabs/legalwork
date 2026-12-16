import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import JSZip from "jszip";
import { EditorState } from "prosemirror-state";
import { DocxReviewer } from "@eigenpal/docx-editor-agents";
import { ensureParaIdsInState, schema } from "@eigenpal/docx-editor-core/prosemirror";
import { fromProseDoc, toProseDoc } from "@eigenpal/docx-editor-core/prosemirror/conversion";
import { openWordPackage, readWordMetadata } from "../src/react-app/domains/session/artifacts/docx-word-package.ts";

const W14 = "http://schemas.microsoft.com/office/word/2010/wordml";
const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006";

async function fixture(name: string) {
  return new Uint8Array(await readFile(new URL(`../scripts/fixtures/${name}`, import.meta.url))).buffer;
}

async function part(buffer: ArrayBuffer, path: string) {
  return (await JSZip.loadAsync(buffer)).file(path)!.async("string");
}

async function withDocument(buffer: ArrayBuffer, edit: (xml: string) => string) {
  const zip = await JSZip.loadAsync(buffer);
  zip.file("word/document.xml", edit(await zip.file("word/document.xml")!.async("string")));
  return zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
}

/** What Word writes: ids on every paragraph, w14 declared and ignorable. */
function wordSaved(xml: string) {
  let next = 0x100;
  return xml
    .replace("<w:document ", `<w:document xmlns:mc="${MC}" xmlns:w14="${W14}" mc:Ignorable="w14" `)
    .replace(/<w:p(?=[\s/>])/g, () => `<w:p w14:paraId="${(next++).toString(16).toUpperCase().padStart(8, "0")}" w14:textId="77777777"`);
}

const bodyIds = (xml: string) => [...xml.matchAll(/<w:p\b[^>]*?\sw14:paraId="([^"]*)"/g)].map((match) => match[1]);
const paragraphs = (xml: string) => xml.match(/<w:p(?=[\s/>])/g)?.length ?? 0;
const withoutIds = (xml: string) => xml.replace(/ w14:paraId="[^"]*"/g, "").replace(` xmlns:w14="${W14}"`, "");
const validId = (id: string) => /^[0-9A-F]{8}$/.test(id) && parseInt(id, 16) > 0 && parseInt(id, 16) < 0x7fffffff;

/** Open in the editor model and save, as the live editor does (full save, no selective patching). */
async function openAndSave(buffer: ArrayBuffer) {
  const reviewer = await DocxReviewer.fromBuffer(buffer);
  const document = reviewer.toDocument();
  const created = EditorState.create({ doc: toProseDoc(document, { styles: document.package.styles }), schema });
  const state = ensureParaIdsInState(created);
  return { allocated: state !== created, saved: await new DocxReviewer(fromProseDoc(state.doc, document), "Test", buffer).toBuffer() };
}

test("a file without paragraph ids gets one on every paragraph and nothing else changes", async () => {
  for (const name of ["legal-review.docx", "legal-review-positions.docx", "legal-word-workflows.docx"]) {
    const original = await fixture(name);
    const before = new Uint8Array(original.slice(0));
    const { metadata, editorBuffer } = await openWordPackage(original);
    assert.deepEqual(new Uint8Array(original), before, "the file's own bytes stay untouched");
    assert.deepEqual(metadata, await readWordMetadata(original));
    const source = await part(original, "word/document.xml");
    const prepared = await part(editorBuffer, "word/document.xml");
    const ids = bodyIds(prepared);
    assert.equal(ids.length, paragraphs(source), name);
    assert.ok(ids.every(validId), name);
    assert.equal(new Set(ids).size, ids.length, name);
    assert.equal(withoutIds(prepared), source, `${name}: only ids and their namespace are added`);
    const sourceZip = await JSZip.loadAsync(original);
    const preparedZip = await JSZip.loadAsync(editorBuffer);
    assert.deepEqual(Object.keys(preparedZip.files).sort(), Object.keys(sourceZip.files).sort());
    for (const path of Object.keys(sourceZip.files)) if (path !== "word/document.xml" && !sourceZip.files[path].dir) {
      assert.deepEqual(await preparedZip.file(path)!.async("uint8array"), await sourceZip.file(path)!.async("uint8array"), `${name}: ${path}`);
    }
  }
});

test("open and save keeps the content: tracked changes, comments, tables, headers, footers and notes", async () => {
  for (const name of ["legal-review.docx", "legal-review-positions.docx", "legal-word-workflows.docx"]) {
    const original = await fixture(name);
    const { editorBuffer } = await openWordPackage(original);
    const today = await openAndSave(original);
    const now = await openAndSave(editorBuffer);
    assert.ok(today.allocated, `${name}: without the pass the editor allocates ids itself`);
    assert.ok(!now.allocated, `${name}: with the pass the editor has nothing to allocate`);
    const saved = await part(now.saved, "word/document.xml");
    assert.deepEqual(bodyIds(saved), bodyIds(await part(editorBuffer, "word/document.xml")), `${name}: our ids are the ones saved`);
    assert.equal(saved.replace(/ w14:paraId="[^"]*"/g, ""), (await part(today.saved, "word/document.xml")).replace(/ w14:paraId="[^"]*"/g, ""), `${name}: same saved document apart from ids`);
    const todayZip = await JSZip.loadAsync(today.saved);
    const nowZip = await JSZip.loadAsync(now.saved);
    assert.deepEqual(Object.keys(nowZip.files).sort(), Object.keys(todayZip.files).sort());
    for (const path of Object.keys(todayZip.files)) if (/^word\/(header|footer|footnotes|endnotes|comments)/.test(path)) {
      // Comment parts get fresh ids from the editor on every save, with or without the pass.
      const strip = (xml: string) => xml.replace(/\s\w+:(?:paraId|paraIdParent|durableId|textId)="[^"]*"/g, "");
      assert.equal(strip(await nowZip.file(path)!.async("string")), strip(await todayZip.file(path)!.async("string")), `${name}: ${path}`);
    }
    const reopened = await DocxReviewer.fromBuffer(now.saved);
    const baseline = await DocxReviewer.fromBuffer(today.saved);
    const text = (reviewer: DocxReviewer) => reviewer.getContentAsText().replace(/^\[[0-9A-F]{8}\] /gm, "");
    assert.equal(text(reopened), text(baseline));
    assert.equal(reopened.getChanges().length, baseline.getChanges().length);
    assert.deepEqual(reopened.getComments().map((comment) => comment.text), baseline.getComments().map((comment) => comment.text));
  }
});

test("a Word-saved file with every id is passed through byte for byte", async () => {
  const original = await withDocument(await fixture("legal-word-workflows.docx"), wordSaved);
  const { editorBuffer } = await openWordPackage(original);
  assert.equal(editorBuffer, original);
  assert.ok(!(await openAndSave(editorBuffer)).allocated);
});

test("a file with some ids keeps them, repairs duplicates and avoids ids used elsewhere", async () => {
  const source = await fixture("legal-review.docx");
  const header = await part(source, "word/header1.xml");
  const zip = await JSZip.loadAsync(source);
  // The header already uses 00000ABC: a new body id must not repeat it.
  zip.file("word/header1.xml", header.replace(/<w:p(?=[\s/>])/, `<w:p xmlns:w14="${W14}" w14:paraId="00000ABC"`));
  let index = 0;
  zip.file("word/document.xml", (await zip.file("word/document.xml")!.async("string"))
    .replace("<w:document ", `<w:document xmlns:w14="${W14}" `)
    .replace(/<w:p(?=[\s/>])/g, (tag) => {
      index++;
      if (index === 1 || index === 4) return `<w:p w14:paraId="1234ABCD"`; // duplicate: the first keeps it
      if (index === 2) return `<w:p w14:paraId="0000ABCD" w:rsidR="00A1"`;
      return tag;
    }));
  const original = await zip.generateAsync({ type: "arraybuffer" });
  const { editorBuffer } = await openWordPackage(original);
  const ids = bodyIds(await part(editorBuffer, "word/document.xml"));
  assert.equal(ids[0], "1234ABCD");
  assert.equal(ids[1], "0000ABCD");
  assert.notEqual(ids[3], "1234ABCD");
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(!ids.includes("00000ABC"));
  assert.ok(ids.every(validId));
  assert.ok(!(await openAndSave(editorBuffer)).allocated, "the editor finds nothing left to allocate");
});

test("w14 is declared and listed as ignorable, AlternateContent fallbacks stay as they are", async () => {
  const fallback = `<mc:AlternateContent xmlns:w14="${W14}"><mc:Choice Requires="wps"><w:p w14:paraId="2A2A2A2A"/></mc:Choice><mc:Fallback><w:p w14:paraId="2A2A2A2A"/><w:p/></mc:Fallback></mc:AlternateContent>`;
  const original = await withDocument(await fixture("legal-review.docx"), (xml) => xml
    .replace("<w:document ", `<w:document xmlns:mc="${MC}" mc:Ignorable="w15" `)
    .replace("<w:body>", `<w:body><w:p><w:r>${fallback}</w:r></w:p><w:p/>`));
  const prepared = await part((await openWordPackage(original)).editorBuffer, "word/document.xml");
  const root = prepared.match(/<w:document\b[^>]*>/)![0];
  assert.match(root, new RegExp(`xmlns:w14="${W14}"`));
  assert.match(root, /mc:Ignorable="w15 w14"/);
  assert.ok(prepared.includes(`<mc:Fallback><w:p w14:paraId="2A2A2A2A"/><w:p/></mc:Fallback>`), "fallback copies are not the editor's paragraphs");
  assert.match(prepared, /<w:p w14:paraId="[0-9A-F]{8}"\/>/, "an empty paragraph gets an id too");
});
