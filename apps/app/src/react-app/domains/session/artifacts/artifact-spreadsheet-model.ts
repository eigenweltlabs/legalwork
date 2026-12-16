import type { Data } from "./open-target";

export type SpreadsheetRows = string[][];

function extension(name: string) {
  const clean = name.toLowerCase();
  const index = clean.lastIndexOf(".");
  
  return index >= 0 ? clean.slice(index + 1) : "";
}

function delimiterForName(name: string) {
  return extension(name) === "tsv" ? "\t" : ",";
}

/** Cells are taken as slices of the file between separators, not built a character at a time: a 10,000-row
 * file parses without a string per character. Quotes work as before: `""` inside quotes is one quote, and a
 * quote anywhere outside quotes starts a quoted run. */
function parseDelimited(content: string, delimiter: string): SpreadsheetRows {
  const rows: SpreadsheetRows = [];
  const separator = delimiter.charCodeAt(0);

  let row: string[] = [];
  let cell = "";
  let start = 0;
  let index = 0;

  while (index < content.length) {
    const code = content.charCodeAt(index);

    if (code === 34) { // "
      cell += content.slice(start, index);
      // Inside quotes everything is text up to the closing quote; "" is a quote.
      let from = index + 1;
      for (;;) {
        const close = content.indexOf('"', from);
        if (close < 0) { cell += content.slice(from); from = content.length; break; }
        cell += content.slice(from, close);
        if (content.charCodeAt(close + 1) === 34) { cell += '"'; from = close + 2; continue; }
        from = close + 1;
        break;
      }
      index = start = from;
      continue;
    }

    if (code === separator || code === 10 || code === 13) {
      cell += content.slice(start, index);
      start = index + 1;
      if (code === separator) {
        row.push(cell);
        cell = "";
      } else if (code === 10) {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = "";
      }
    }

    index += 1;
  }

  cell += content.slice(start);
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.length ? rows : [[""]];
}

function serializeDelimited(rows: SpreadsheetRows, delimiter: string) {
  return rows
    .map((row) => row.map((value) => {
      const cell = String(value ?? "");

      if (!cell.includes(delimiter) && !/["\r\n]/.test(cell)) {
        return cell;
      }
      
      return `"${cell.replace(/"/g, '""')}"`;
    }).join(delimiter))
    .join("\n") + "\n";
}

function normalizeRows(rows: unknown[][]): SpreadsheetRows {
  const next = rows.map((row) => row.map((cell) => cell == null ? "" : String(cell)));

  return next.length ? next : [[""]];
}

export async function parseSpreadsheet(input: { name: string; content: Data }): Promise<SpreadsheetRows> {
  const ext = extension(input.name);

  if (ext === "csv" || ext === "tsv") { 
    return parseDelimited(input.content.kind === "text" ? input.content.data : "", delimiterForName(input.name));
  }

  const XLSX = await import("xlsx");
  const workbook = XLSX.read(input.content.kind === "binary" ? input.content.data : new ArrayBuffer(0), { type: "array" });
  const firstSheetName = workbook.SheetNames[0];

  if (!firstSheetName) { 
    return [[""]]; 
  }

  const sheet = workbook.Sheets[firstSheetName];

  return normalizeRows(XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, blankrows: true }) as unknown[][]);
}

export async function serializeSpreadsheet(name: string, rows: SpreadsheetRows): Promise<Data> {
  const ext = extension(name);

  if (ext === "csv" || ext === "tsv") {
    return { kind: "text", data: serializeDelimited(rows, delimiterForName(name)) };
  }

  const XLSX = await import("xlsx");
  const workbook = XLSX.utils.book_new();

  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), "Sheet1");

  const bookType = ext === "xls" ? "xls" : ext === "ods" ? "ods" : "xlsx";
  const output = XLSX.write(workbook, { type: "array", bookType });

  if (output instanceof ArrayBuffer) {
    return { kind: "binary", data: output };
  }

  const view = output as Uint8Array;
  const copy = new Uint8Array(view.byteLength);

  copy.set(view);

  return { kind: "binary", data: copy.buffer };
}
