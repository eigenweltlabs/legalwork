import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PDFDocument } from "pdf-lib";
import { Database } from "bun:sqlite";
import { MANAGED_ENGINE_DB_FILENAME } from "./managed-opencode-db.js";
import { nonemptySessionIds, searchFileContents, searchSessionContents } from "./content-search.js";
import { DocumentPreparation } from "./document-preparation/service.js";
import { OcrManager } from "./ocr/manager.js";
import { OcrService } from "./ocr/service.js";
import { extractCorpusText } from "./corpus/extract.js";
import { documentMatches } from "./corpus/passages.js";
import { reviewSourcePage } from "./reviews/source-page.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
test("launcher history lists populated chats regardless of title, including their first message", async () => {
  const root = await mkdtemp(join(tmpdir(), "launcher-chat-history-"));
  const config = { configPath: join(root, "server.json") } as ServerConfig;
  const workspace: WorkspaceInfo = { id: "project", name: "Project", path: root, preset: "starter", workspaceType: "local" };
  const db = new Database(join(root, MANAGED_ENGINE_DB_FILENAME));
  try {
    db.exec("CREATE TABLE session_v2 (id TEXT, directory TEXT, title TEXT, time_updated INTEGER, time_archived INTEGER); CREATE TABLE session_message (session_id TEXT, id TEXT, type TEXT, seq INTEGER, data TEXT)");
    const directory = process.platform === "win32" ? root.replaceAll("\\", "/") : root;
    for (const [id, scope, title, archived] of [
      ["empty", directory, "Renamed but empty", 0], ["used", directory, "New chat", 0],
      ["setup", directory, "New chat", 0], ["foreign", directory + "/elsewhere", "New chat", 0],
      ["archived", directory, "New chat", 1],
    ] as const) db.query("INSERT INTO session_v2 VALUES (?,?,?,1,?)").run(id, scope, title, archived);
    const append = db.query("INSERT INTO session_message VALUES (?, 'message', ?, 1, '{}')");
    for (const id of ["used", "foreign", "archived"]) append.run(id, "user");
    append.run("setup", "system");
    const listed = () => searchSessionContents(config, workspace, "", new AbortController().signal, { requireMessages: true });
    expect((await listed()).items.map(item => item.id)).toEqual(["used"]);
    expect([...await nonemptySessionIds(config, workspace, ["used", "empty", "foreign", "archived"])]).toEqual(["used"]);
    append.run("empty", "user");
    expect(await nonemptySessionIds(config, workspace)).toEqual(new Set(["empty", "used"]));
    expect((await listed()).items.map(item => item.id).sort()).toEqual(["empty", "used"]);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

async function fixture(fail = false, layoutAvailable = true) {
  const scratch = fileURLToPath(new URL("../../../.legalwork/scratch/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const root = await realpath(await mkdtemp(join(scratch, "search-fixture-")));
  let calls = 0;
  const box = { x: .1, y: .2, width: .6, height: .1 };
  const preparation = new DocumentPreparation(new OcrManager(join(root, ".ocr")), {
    layout: { fingerprint: "fixture-layout", async detect() {
      if (!layoutAvailable) throw new Error("Layout unavailable");
      return { model: "fixture-layout", regions: [{ label: "text", box, confidence: .99, order: 0 }] };
    } },
    snapshot: async () => {
    if (fail) throw new Error("OCR unavailable");
    return { fingerprint: "fixture", service: new OcrService([{ info: { id: "fixture", label: "Fixture", execution: "local", model: "fixture", regions: true, languages: null, warnings: [] }, recognize: async () => {
      calls++;
      return { text: "Handwritten amendment: quarterly escrow deposits.", regions: [{ text: "Handwritten amendment: quarterly escrow deposits.", box }], truncated: false };
    } }], "fixture") };
  } });
  cleanups.push(async () => { preparation.stop(); await rm(root, { recursive: true, force: true }); });
  const workspace: WorkspaceInfo = { id: "search-fixture", name: "Fixture", path: root, preset: "starter", workspaceType: "local" };
  return { root, workspace, preparation, box, calls: () => calls, setFailure: (value: boolean) => { fail = value; } };
}
const signal = () => new AbortController().signal;

test("connected document OCR writes preparation files only into the local engine home", async () => {
  const f = await fixture(), engine = join(f.root, "engine"), content = join(f.root, "documents");
  await mkdir(engine); await mkdir(content);
  f.workspace.path = engine; f.workspace.contentPath = content;
  await writeFile(join(content, "scan.png"), await readFile(new URL("./ocr/fixtures/bilingual.png", import.meta.url)));
  const result = await settled(f, "escrow");
  expect(result.items).toHaveLength(1);
  expect(await stat(join(content, ".opencode")).catch(() => null)).toBeNull();
  expect((await stat(join(engine, ".opencode/legalwork/prepared-documents"))).isDirectory()).toBe(true);
});

async function settled(f: Awaited<ReturnType<typeof fixture>>, query: string) {
  for (let index = 0; index < 200; index++) {
    const result = await searchFileContents(f.workspace, query, signal(), f.preparation, { prepare: true });
    if (!result.preparing) return result;
    await Bun.sleep(20);
  }
  throw new Error("Search did not finish preparing");
}

test("shared extraction detects additions on native PDFs and preserves OCR evidence locations", async () => {
  const f = await fixture();
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([500, 400]);
  page.drawText("This native contract contains enough typed text for the old fast path.", { x: 20, y: 330, size: 12 });
  page.drawLine({ start: { x: 20, y: 100 }, end: { x: 130, y: 110 }, thickness: 2 });
  await writeFile(join(f.root, "annotated.pdf"), await pdf.save());
  const shared = await extractCorpusText(f.root, "annotated.pdf", f.preparation, signal());
  expect(shared.complete).toBe(true); expect(shared.extraction).toBe("ocr"); expect(f.calls()).toBe(1);
  const agentMatches = documentMatches(shared, "annotated.pdf", "quarterly escrow");
  const ui = await settled(f, "quarterly escrow");
  expect(ui.items).toHaveLength(1); expect(ui.items[0].sources).toEqual(agentMatches.sources);
  expect(f.calls()).toBe(1); // UI reuses the same prepared document.
  const ref = ui.items[0].sources?.find(source => source.source === "ocr");
  if (!ref) throw new Error("Missing OCR reference");
  const preview = await reviewSourcePage(f.root, ref.path, { sourceHash: ref.hash, preparationPath: ref.preparationPath, citations: [ref] }, 0, signal());
  expect(preview.page).toBe(1); expect(preview.regions).toEqual([f.box]);
  await writeFile(join(f.root, "annotated.pdf"), "changed");
  await expect(reviewSourcePage(f.root, ref.path, { sourceHash: ref.hash, preparationPath: ref.preparationPath, citations: [ref] }, 0, signal())).rejects.toThrow("changed");
});

test("a clause split across pages returns every contributing passage", () => {
  const pages = [{ page: 1, text: "Upon a transfer of ownership," }, { page: 2, text: "the counterparty may terminate this agreement." }];
  const result = documentMatches({ pages, text: pages.map(page => page.text).join("\n\n"), hash: "hash", complete: true, extraction: "native" }, "split.pdf", "ownership terminate");
  expect(result.sources.map(source => source.page)).toEqual([1, 2]);
  expect(result.sources[1].quote).toContain("terminate");
});

test("missing layout preserves searchable OCR locations but reports incomplete evidence", async () => {
  const f = await fixture(false, false);
  await writeFile(join(f.root, "scan.png"), await readFile(new URL("./ocr/fixtures/bilingual.png", import.meta.url)));
  const shared = await extractCorpusText(f.root, "scan.png", f.preparation, signal());
  expect(shared.complete).toBe(false);
  expect(shared.pages.find(page => page.source === "ocr")?.regions?.[0].box).toEqual(f.box);
  const result = await settled(f, "quarterly escrow");
  expect(result.items).toHaveLength(1);
  expect(result.items[0].incomplete).toBe(true);
  expect(result.incomplete).toBe(1);
  expect(result.retryable).toBe(true);
  expect(f.calls()).toBe(1);
});

test("unreadable images are reported, partial native text remains searchable, and external symlinks are excluded", async () => {
  const f = await fixture(true), other = await fixture();
  const png = await readFile(new URL("./ocr/fixtures/bilingual.png", import.meta.url));
  await writeFile(join(f.root, "scan.png"), png);
  const pdf = await PDFDocument.create();
  const page = pdf.addPage(); page.drawText("Native agreement with ownership provision.");
  page.drawLine({ start: { x: 0, y: 0 }, end: { x: 100, y: 100 } });
  await writeFile(join(f.root, "partial.pdf"), await pdf.save());
  await writeFile(join(other.root, "outside.txt"), "ownership");
  await symlink(join(other.root, "outside.txt"), join(f.root, "outside.txt"));
  const result = await settled(f, "ownership");
  expect(result.incomplete).toBe(2); expect(result.retryable).toBe(true);
  expect(result.items.map(item => item.path)).toEqual(["partial.pdf"]);
  expect(result.items[0].incomplete).toBe(true);
  expect(result.issues?.some(issue => issue.path === "scan.png")).toBe(true);
});

test("plain text stays independent of OCR and cache invalidates when the source changes", async () => {
  const f = await fixture(true);
  await writeFile(join(f.root, "terms.txt"), "Quarterly deposits are required.");
  expect((await settled(f, "quarterly")).items).toHaveLength(1);
  await writeFile(join(f.root, "terms.txt"), "Annual deposits replace the prior requirement.");
  expect((await settled(f, "quarterly")).items).toHaveLength(0);
  expect((await settled(f, "annual")).items).toHaveLength(1);
  expect(f.calls()).toBe(0);
});

test("retry recovers every unreadable file across the background concurrency limit", async () => {
  const f = await fixture(true);
  const png = await readFile(new URL("./ocr/fixtures/bilingual.png", import.meta.url));
  for (const name of ["first.png", "second.png", "third.png"]) await writeFile(join(f.root, name), png);
  expect((await settled(f, "escrow")).incomplete).toBe(3);
  f.setFailure(false);
  await searchFileContents(f.workspace, "escrow", signal(), f.preparation, { retry: true });
  const recovered = await settled(f, "escrow");
  expect(recovered.items).toHaveLength(3);
  expect(recovered.incomplete).toBe(0);
  expect(recovered.retryable).toBe(false);
});

test("a search never starts document preparation and reports what is not searchable yet", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "scan.png"), await readFile(new URL("./ocr/fixtures/bilingual.png", import.meta.url)));
  await writeFile(join(f.root, "escrow-terms.txt"), "Quarterly escrow deposits.");
  for (let index = 0; index < 5; index++) {
    const result = await searchFileContents(f.workspace, "escrow", signal(), f.preparation);
    expect(result.items.map(item => item.path)).toEqual(["escrow-terms.txt"]);
    expect(result.unprepared).toBe(1);
    expect(result.preparing).toBe(0);
    await Bun.sleep(20);
  }
  expect(f.calls()).toBe(0);
  expect(await stat(join(f.root, ".opencode")).catch(() => null)).toBeNull();
  // Once prepared on request, its contents are searchable without preparing again.
  expect((await settled(f, "escrow")).items).toHaveLength(2);
  const prepared = await searchFileContents(f.workspace, "escrow", signal(), f.preparation);
  expect(prepared.items).toHaveLength(2); expect(prepared.unprepared).toBe(0); expect(f.calls()).toBe(1);
});

test("file names are found in projects larger than the former walk limit", async () => {
  const f = await fixture();
  for (let folder = 0; folder < 21; folder++) {
    await mkdir(join(f.root, `matter-${folder}`));
    await Promise.all(Array.from({ length: 1000 }, (_, index) => writeFile(join(f.root, `matter-${folder}`, `doc-${index}.bin`), "")));
  }
  await writeFile(join(f.root, "matter-20", "PROD-004999.pdf"), "not a real pdf");
  const result = await searchFileContents(f.workspace, "PROD-004999", signal(), f.preparation);
  expect(result.items.map(item => item.path)).toEqual(["matter-20/PROD-004999.pdf"]);
  expect(result.limited).toBe(false);
  expect(f.calls()).toBe(0);
}, 60_000);
