import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyViewFile, StoredViewSchema, type ViewInput, type ViewOwner } from "@legalwork/types/views";
import { dashboardDiagnostics } from "./program-validation.js";
import { ViewRepository, workspaceViewFiles } from "./repository.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "legalwork-views-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const input: ViewInput = { version: 1, title: "Client review", mode: "report", catalog: "legalwork-1", program: 'root = Text("Review complete")', queries: {},
  datasets: { clients: { rows: [{ title: "Client", amount: 0, approved: false }], total: 1, revision: "source-1", asOf: 100, truncated: false } } };
const repository = () => new ViewRepository({ kind: "workspace", id: "test-project" }, workspaceViewFiles(root));

describe("saved view records", () => {
  test("a 0.4.1 file without explicit root survives reopen, import and a revision-checked rename", async () => {
    const id = "11b0cbe0-0ad9-4877-b1df-ea020b512ae4";
    const legacy: ViewInput = {
      ...input, fallbackMarkdown: "Original review", sourceOwner: { kind: "wiki", id: "original" },
      program: 'data = Query("wiki_query", {name:"clients"}, {rows:[],total:0})\nreport = Table(data.rows, [{field:"title",label:"Client"}])',
    };
    // Seed existing bytes directly, bypassing the current writer and validator.
    const bytes = Buffer.from(JSON.stringify({ ...legacy, id, updatedAt: 123 }) + "\r\n");
    const path = join(root, "Review.view.json");
    await writeFile(path, bytes);
    const saved = await repository().read(id);
    expect(saved).toMatchObject({ ...legacy, id, updatedAt: 123, revision: createHash("sha256").update(bytes).digest("hex") });
    expect(dashboardDiagnostics(saved)).toBeUndefined();
    expect(await repository().read(id)).toEqual(saved);
    const copy = StoredViewSchema.parse(JSON.parse(new TextDecoder().decode(copyViewFile(bytes))));
    expect(copy.id).not.toBe(id);
    expect(copy).toMatchObject({ ...legacy, queries: {}, sourceServerUrl: "" });
    expect(dashboardDiagnostics(copy)).toBeUndefined();
    expect(await readFile(path)).toEqual(bytes);
    const updated = await repository().update(id, { ...legacy, title: "Renamed" }, saved.revision);
    expect(updated).toMatchObject({ ...legacy, title: "Renamed", id });
    expect(await repository().read(id)).toEqual(updated);
    await expect(repository().update(id, legacy, saved.revision)).rejects.toMatchObject({ code: "view_revision_conflict" });
  });
  test("legacy dashboards arriving after startup are interpreted independently in each owner's files", async () => {
    const id = "11b0cbe0-0ad9-4877-b1df-ea020b512ae4";
    const owners = await Promise.all(["first", "second"].map(async name => {
      const owner = { kind: "workspace", id: name } satisfies ViewOwner;
      const folder = join(root, name);
      await mkdir(folder);
      const repo = new ViewRepository(owner, workspaceViewFiles(folder));
      expect((await repo.list()).items).toEqual([]);
      return { repo, owner, path: join(folder, "Synced.view.json") };
    }));
    for (const { repo, owner, path } of owners) {
      const program = `rows = @Query("data", {name:"clients"})\npage = @Card("${owner.id}", [@Table(rows.rows,[{field:"title", label:"Client"}])])`;
      const record = { ...input, id, mode: "dashboard", title: owner.id, program, updatedAt: 123 };
      const bytes = Buffer.from(JSON.stringify(record));
      await writeFile(path, bytes);
      const saved = await repo.read(id);
      expect(saved).toMatchObject({ ...record, owner });
      expect(dashboardDiagnostics(saved)).toBeUndefined();
      expect(await readFile(path)).toEqual(bytes);
    }
    const [first, second] = owners;
    const original = await first.repo.read(id);
    const other = await second.repo.read(id);
    await expect(second.repo.update(id, input, original.revision)).rejects.toMatchObject({ code: "view_revision_conflict" });
    expect(await second.repo.read(id)).toEqual(other);
  });
  test("an undefined query reference stays readable and repairable without guessing a dataset", async () => {
    const id = "11b0cbe0-0ad9-4877-b1df-ea020b512ae4";
    const path = join(root, "Needs repair.view.json");
    const program = 'r = Query("data", {name:missing})\npage = Table(r.rows, [{field:"title",label:"Client"}])';
    const bytes = Buffer.from(JSON.stringify({ ...input, id, updatedAt: 123, program }));
    await writeFile(path, bytes);
    const repo = repository();
    const saved = await repo.read(id);
    expect(dashboardDiagnostics(saved)?.issues[0]?.message).toContain("missing");
    await expect(repo.update(id, { ...input, program }, saved.revision)).rejects.toMatchObject({ code: "invalid_view_program" });
    expect(await readFile(path)).toEqual(bytes);
    const repaired = await repo.update(id, { ...input, program: program.replace("missing", '"clients"') }, saved.revision);
    expect(dashboardDiagnostics(repaired)).toBeUndefined();
    expect(repaired.datasets).toEqual(saved.datasets);
  });
  test("a user can rename and copy layouts saved before single children required brackets", async () => {
    const repo = new ViewRepository({ kind: "workspace", id: "test-project" }, workspaceViewFiles(root), "user-save");
    const id = "11b0cbe0-0ad9-4877-b1df-ea020b512ae4";
    const program = 'r = Query("data", {name:"clients"})\npage = Stack(Card("Matters", Table(r.rows,[{field:"title",label:"Client"}])))';
    const legacy = { ...input, program };
    const bytes = Buffer.from(JSON.stringify({ ...legacy, id, updatedAt: 123 }));
    const path = join(root, "Original.view.json");
    await writeFile(path, bytes);
    const saved = await repo.read(id);
    expect(dashboardDiagnostics(saved)?.issues[0]?.hint).toContain("square brackets");
    await expect(repository().create(legacy)).rejects.toMatchObject({ code: "invalid_view_program" });
    expect(await readFile(path)).toEqual(bytes);
    const renamed = await repo.update(id, { ...legacy, title: "Renamed" }, saved.revision);
    const copy = await repo.create(legacy);
    expect(renamed).toMatchObject({ ...legacy, title: "Renamed", id });
    expect(copy).toMatchObject(legacy);
    expect(copy.id).not.toBe(id);
    for (const invalid of ['Stack(42)', 'Card("Title", {value:"text"})', 'Stack(Card("Title",Missing()))',
      'Stack(Card("Title",Table(42,[])))', 'Stack([Card("Title",Text("Ok")),Card("Title",123)])']) {
      await expect(repo.create({ ...input, program: "root = " + invalid })).rejects.toMatchObject({ code: "invalid_view_program" });
    }
    await expect(repo.create({ ...legacy, datasets: {} })).rejects.toMatchObject({ code: "invalid_view_program" });
  });
  test("new dashboards and reports use their own folders while legacy report paths remain editable", async () => {
    const repo = new ViewRepository({ kind: "wiki", id: "test-wiki" }, workspaceViewFiles(root));
    const dashboard = await repo.create({ ...input, mode: "dashboard", datasets: undefined });
    const report = await repo.create(input);
    expect((await repo.list()).items.find(item => item.id === dashboard.id)?.path).toBe(`Dashboards/${dashboard.id}.view.json`);
    expect((await repo.list()).items.find(item => item.id === report.id)?.path).toBe(`Reports/${report.id}.view.json`);
    await mkdir(join(root, "Views"));
    await rename(join(root, "Reports", `${report.id}.view.json`), join(root, "Views", `${report.id}.view.json`));
    await repo.update(report.id, { ...input, title: "Legacy report" }, report.revision);
    expect(await repo.location(report.id)).toBe(`Views/${report.id}.view.json`);
    expect((await repo.list()).items.find(item => item.id === report.id)?.path).toBe(`Views/${report.id}.view.json`);
  });
  test("frozen report and identity survive reopen and file rename", async () => {
    const saved = await repository().create(input);
    expect(await repository().read(saved.id)).toEqual(saved);
    await rename(join(root, "Reports", `${saved.id}.view.json`), join(root, "Renamed.view.json"));
    expect((await repository().list()).items[0].path).toBe("Renamed.view.json");
    const next = await repository().update(saved.id, { ...input, title: "Renamed report" }, saved.revision);
    expect(next.id).toBe(saved.id);
    expect(next.datasets).toEqual(input.datasets);
    expect(JSON.parse(await readFile(join(root, "Renamed.view.json"), "utf8")).title).toBe("Renamed report");
  });
  test("stale revision cannot replace a saved report", async () => {
    const repo = repository(), saved = await repo.create(input);
    await repo.update(saved.id, { ...input, title: "First edit" }, saved.revision);
    await expect(repo.update(saved.id, { ...input, title: "Stale edit" }, saved.revision)).rejects.toMatchObject({ status: 409 });
    expect((await repo.read(saved.id)).title).toBe("First edit");
  });
  test("duplicate IDs and sync conflict copies remain visible as conflicts", async () => {
    const repo = repository(), saved = await repo.create(input);
    const unrelated = await repo.create({ ...input, title: "Unrelated report" });
    const bytes = await readFile(join(root, "Reports", `${saved.id}.view.json`));
    await writeFile(join(root, "Reports", `${saved.id}.view.conflict-0123456789ab.json`), bytes);
    await expect(repo.read(saved.id)).rejects.toMatchObject({ code: "view_revision_conflict" });
    expect(await readFile(join(root, "Reports", `${saved.id}.view.json`))).toEqual(bytes);
    expect((await repo.list()).issues[0].code).toBe("view_revision_conflict");
    expect((await repo.read(unrelated.id)).title).toBe("Unrelated report");
  });
  test("external malformed records are validated on read", async () => {
    await writeFile(join(root, "Broken.view.json"), '{"id":"invalid"}');
    expect((await repository().list()).issues[0].code).toBe("view_invalid_record");
  });
  test("project dashboards persist arbitrary source datasets and refresh with a revision-checked update", async () => {
    const repo = repository();
    const saved = await repo.create({ ...input, mode: "dashboard" });
    expect(await repo.location(saved.id)).toBe(`Dashboards/${saved.id}.view.json`);
    expect((await repo.read(saved.id)).datasets).toEqual(input.datasets);
    const datasets = { invoices: { rows: [{ file: "invoice.csv", total: 250 }], total: 1, asOf: 200, revision: "csv-2", truncated: false } };
    const updated = await repo.update(saved.id, { ...input, mode: "dashboard", datasets }, saved.revision);
    expect(updated.datasets).toEqual(datasets);
    expect((await repo.read(saved.id)).revision).not.toBe(saved.revision);
    await expect(repo.update(saved.id, input, saved.revision)).rejects.toMatchObject({ status: 409 });
  });
  test("a workspace report cannot make a live wiki query", async () => {
    await expect(repository().create({ ...input, queries: { data: { fields: ["title"] } } })).rejects.toMatchObject({ code: "workspace_view_requires_datasets" });
  });
  test("symlinked destination cannot write outside the workspace", async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), "legalwork-outside-"));
    try {
      await symlink(elsewhere, join(root, "Reports"));
      await expect(repository().create(input)).rejects.toMatchObject({ status: 403 });
    } finally { await rm(elsewhere, { recursive: true, force: true }); }
  });
  test("simultaneous edits permit only one winner", async () => {
    const saved = await repository().create(input);
    const outcomes = await Promise.allSettled([
      repository().update(saved.id, { ...input, title: "A" }, saved.revision),
      repository().update(saved.id, { ...input, title: "B" }, saved.revision),
    ]);
    expect(outcomes.filter(item => item.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter(item => item.status === "rejected")).toHaveLength(1);
  });
});
