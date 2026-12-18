import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

const helper = join(import.meta.dir, "../resources/core-opencode/skills/docx-edit/assets/docx-agent.mjs");
function fixture() {
  const header = "<w:t>Header</w:t><w:br/><w:t>Line two</w:t><w:br/><w:t>[123] line three</w:t><w:br/><w:t>End</w:t>";
  const paragraph = (content: string) => `<w:p><w:r>${content}</w:r></w:p>`;
  return zipSync({
    "[Content_Types].xml": strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    "_rels/.rels": strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    "word/document.xml": strToU8(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>
      <w:tr><w:tc>${paragraph(header)}${paragraph("<w:t>Subheading</w:t>")}</w:tc></w:tr>
      <w:tr><w:tc>${paragraph("<w:t>Notice is 15 days.</w:t>")}</w:tc></w:tr></w:tbl>
      ${paragraph("<w:t>Notice in 15 days. Object in 15 days.</w:t>")}<w:sectPr/></w:body></w:document>`),
  });
}

function run(args: string[], proposals?: { paragraphIndex: number; search: string; replaceWith: string }[], status = 0) {
  const result = spawnSync("node", [helper, ...args], { input: JSON.stringify({ proposals }), encoding: "utf8" });
  expect(result.status, result.stderr + result.stdout).toBe(status);
  return JSON.parse(result.stdout);
}

test("Word helper counts paragraphs, not table line breaks, and never saves an all-failed review", async () => {
  const root = await mkdtemp(join(tmpdir(), "word-review-"));
  const file = join(root, "input.docx"), out = join(root, "review.docx");
  const source = fixture();
  try {
    await writeFile(file, source);
    const inspection = run(["inspect", file]);
    expect(inspection.totalParagraphs).toBe(4);
    expect(inspection.paragraphs[0].text).toBe("Header\nLine two\n[123] line three\nEnd");
    expect(inspection.paragraphs[2]).toEqual({ index: 2, location: "table, row 2, col 1", text: "Notice is 15 days." });
    const good = { paragraphIndex: inspection.paragraphs[2].index, search: "15", replaceWith: "30" };
    const bad = { ...good, paragraphIndex: 1 };
    const apply = ["apply", file, "--plan", "-", "--out", out];
    // The vendored matcher accepts a partial prefix or the first duplicate.
    // The file helper must ask for a new anchor before either can write.
    const unsafe = run(apply, [{ ...good, search: "Notice is overdue" }, { ...good, paragraphIndex: 3 }], 1);
    expect(unsafe.written).toBe(false);
    expect(unsafe.errors.map((error: { error: string }) => error.error)).toEqual([
      expect.stringContaining("exact"), expect.stringContaining("ambiguous"),
    ]);
    const failed = run(apply, [bad], 1);
    expect(failed).toMatchObject({ ok: false, written: false, proposalsAdded: 0 });
    expect(failed).not.toHaveProperty("out");
    expect(await Bun.file(out).exists()).toBe(false);
    expect(run(apply, [good, bad, { paragraphIndex: 3, search: "", replaceWith: " New sentence." }]))
      .toMatchObject({ ok: false, written: true, proposalsAdded: 2, errors: [{ operation: "proposal", paragraphIndex: 1 }] });
    const saved = await readFile(out);
    const body = strFromU8(unzipSync(saved)["word/document.xml"]);
    expect(body.match(/<w:ins\b/g)).toHaveLength(2);
    expect(body.match(/<w:del\b/g)).toHaveLength(1);
    expect(body).toContain(">15</w:delText>");
    expect(body).toContain(">30</w:t>");
    expect(body).toContain(" New sentence.");
    const repeated = run(["apply", out, "--plan", "-", "--in-place"], [good], 1);
    expect(repeated.errors[0].error).toContain("markup");
    run(apply, [bad], 1);
    expect(await readFile(out)).toEqual(saved);
    const retry = run(apply, [{ ...good, paragraphIndex: 3, search: "Object in 15", replaceWith: "Object in 30" }]);
    expect(retry).toMatchObject({ ok: true, proposalsAdded: 1 });
    const retryXml = strFromU8(unzipSync(await readFile(out))["word/document.xml"]);
    expect(retryXml).toContain(">Object in 15</w:delText>");
    expect(retryXml).toContain("Notice in 15 days.");
    run(["apply", file, "--plan", "-", "--in-place"], [bad], 1);
    expect(new Uint8Array(await readFile(file))).toEqual(source);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);
