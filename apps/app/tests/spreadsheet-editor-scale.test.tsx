/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { sameSpreadsheetRows, withCell } from "../src/react-app/domains/session/artifacts/artifact-spreadsheet-editor";

const storage = new Map<string, string>();
const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); }, removeItem: (key: string) => { storage.delete(key); } },
});
// The previous window died while the large CSV was opening; the small one had opened.
storage.set("legalwork:panel-tabs:opening:v1", JSON.stringify(["file:big.csv"]));
storage.set("legalwork:panel-tabs:v1", JSON.stringify({ state: { sessions: { "workspace:ws": {
  tabs: [{ id: "file:big.csv", type: "artifact", label: "big.csv", value: "big.csv" }, { id: "file:small.csv", type: "artifact", label: "small.csv", value: "small.csv" }],
  panes: [{ id: "main", tabIds: ["file:big.csv", "file:small.csv"], activeTabId: "file:big.csv" }],
} } }, version: 0 }));
const { createPanelTabStore } = await import("../src/react-app/domains/session/panel/panel-tab-store");
const { tabsOpeningAtLastExit } = await import("../src/react-app/domains/session/panel/tab-open-guard");
const panels = createPanelTabStore();
const restored = panels.getState().sessions["workspace:ws"];
const unfinished = tabsOpeningAtLastExit();
const markAfterStart = storage.get("legalwork:panel-tabs:opening:v1");
if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
else Reflect.deleteProperty(globalThis, "localStorage");

test("a tab that was still opening when the window died is not reopened at the next start", () => {
  expect(unfinished.has("file:big.csv")).toBe(true);
  expect(restored?.tabs.map(tab => tab.id)).toEqual(["file:small.csv"]);
  expect(restored?.panes[0]?.activeTabId).toBe("file:small.csv");
  expect(markAfterStart).toBeUndefined();
});

test("an edit copies only its row, so a 10,000-row sheet is compared by reference", () => {
  const rows = Array.from({ length: 10_000 }, (_, row) => Array.from({ length: 8 }, (_, column) => `${row}:${column}`));
  const edited = withCell(rows, 4_321, 3, "changed");
  expect(edited).not.toBe(rows);
  expect(edited[4_320]).toBe(rows[4_320]);
  expect(edited[4_321]).toEqual([...rows[4_321]!.slice(0, 3), "changed", ...rows[4_321]!.slice(4)]);
  expect(rows[4_321]![3]).toBe("4321:3");
  expect(sameSpreadsheetRows(rows, rows)).toBe(true);
  expect(sameSpreadsheetRows(edited, rows)).toBe(false);
  // Typed back to what was saved: not dirty.
  expect(sameSpreadsheetRows(withCell(edited, 4_321, 3, "4321:3"), rows)).toBe(true);
  expect(sameSpreadsheetRows([...rows, ["", "", "", "", "", "", "", ""]], rows)).toBe(false);
});

test("the editor shows a loading state until the file is parsed, not a table of every cell", async () => {
  const { ArtifactSpreadsheetEditor } = await import("../src/react-app/domains/session/artifacts/artifact-spreadsheet-editor");
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const html = renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><ArtifactSpreadsheetEditor name="big.csv" content={{ kind: "text", data: "a,b\n1,2\n" }} onSave={() => {}} /></QueryClientProvider>);
  expect(html).toContain("animate-spin");
  expect(html).not.toContain("<input");
});

test("CSV cells parse as before: quotes, escaped quotes, line breaks inside quotes, CRLF and a missing final newline", async () => {
  const { parseSpreadsheet } = await import("../src/react-app/domains/session/artifacts/artifact-spreadsheet-model");
  const parse = (data: string, name = "a.csv") => parseSpreadsheet({ name, content: { kind: "text", data } });
  expect(await parse('a,"b,c","say ""hi"""\r\n"multi\nline",,x\n')).toEqual([["a", "b,c", 'say "hi"'], ["multi\nline", "", "x"]]);
  expect(await parse("a,b\n1,2")).toEqual([["a", "b"], ["1", "2"]]);
  expect(await parse('ab"c,d"e,f\n')).toEqual([["abc,de", "f"]]);
  expect(await parse('"open\n')).toEqual([["open\n"]]);
  expect(await parse("a\tb\n", "a.tsv")).toEqual([["a", "b"]]);
  expect(await parse("")).toEqual([[""]]);
  expect(await parse("a,\n,\n")).toEqual([["a", ""], ["", ""]]);
});
