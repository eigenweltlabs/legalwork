import { expect, test } from "bun:test";
import * as XLSX from "xlsx";
import { openWorkbookOffThread } from "../src/react-app/domains/session/artifacts/office-workbook-client";

const fixture = () => Bun.file(new URL("../scripts/fixtures/office-review.xlsx", import.meta.url)).arrayBuffer();

test("a workbook opens and saves in its worker, leaving the caller's buffer intact", async () => {
  const buffer = await fixture();
  const adapter = await openWorkbookOffThread(buffer, "test.xlsx");
  try {
    expect(buffer.byteLength).toBeGreaterThan(0);
    expect(adapter.book.sheetOrder).toHaveLength(2);
    expect(new Uint8Array(await adapter.save(adapter.book))).toEqual(new Uint8Array(buffer));
    const book = structuredClone(adapter.book);
    book.sheets["sheet-1"]!.cellData![0]![0]!.v = 0.2;
    expect(XLSX.read(await adapter.save(book), { type: "array" }).Sheets.Rates?.A1.v).toBe(0.2);
  } finally {
    adapter.dispose();
  }
});

test("a workbook the parser refuses reports its error", async () => {
  await expect(openWorkbookOffThread(new TextEncoder().encode("not a workbook").buffer, "broken.xlsx")).rejects.toThrow();
});

test("a sheet past 100,000 rows is refused before the full parse", async () => {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(await fixture());
  const path = Object.keys(zip.files).find((name) => /^xl\/worksheets\/[^/]+\.xml$/.test(name))!;
  const xml = await zip.file(path)!.async("string");
  zip.file(path, xml.replace("</sheetData>", '<row r="100001"><c r="A100001"><v>1</v></c></row></sheetData>'));
  const big = await zip.generateAsync({ type: "arraybuffer" });
  await expect(openWorkbookOffThread(big, "big.xlsx")).rejects.toThrow();
});
