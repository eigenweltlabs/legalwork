import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CiteCheckDefaultsStore, CiteCheckStore } from "./cite-check.js";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))));
async function project() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cite-check-")));
  roots.push(root);
  await writeFile(join(root, "draft.md"), "The court adopted the clear statement rule. Smith v. Jones, 123 F.3d 456.");
  await writeFile(join(root, "source.md"), "The court adopted the clear statement rule in 2024.");
  return root;
}

test("Cite Check verifies unique exact source text and keeps decisions append-only", async () => {
  const root = await project(), store = new CiteCheckStore(root), document = await store.getOrCreate("draft.md");
  const added = await store.addItem(document.id, { anchor: "The court adopted the clear statement rule.", citation: "Smith v. Jones, 123 F.3d 456", category: "case-law", sourcePath: "source.md", sourceQuote: "The court adopted the clear statement rule in 2024.", page: null });
  const item = added.items[0]!;
  expect(item.verification).toBe("verified");
  const first = await store.decide(document.id, item.id, "yes", undefined, "reviewer-1");
  const second = await store.decide(document.id, item.id, "yes-note", "The source supports the point.", "reviewer-2");
  expect(first.items[0]?.decisions).toHaveLength(1);
  expect(second.items[0]?.decisions).toHaveLength(2);
});

test("Cite Check leaves repeated quotations unresolved and invalidates changed sources", async () => {
  const root = await project(), store = new CiteCheckStore(root), document = await store.getOrCreate("draft.md");
  await writeFile(join(root, "source.md"), "The same passage. The same passage.");
  const added = await store.addItem(document.id, { anchor: "The court adopted the clear statement rule.", citation: "Smith v. Jones", category: "case-law", sourcePath: "source.md", sourceQuote: "The same passage.", page: null });
  expect(added.items[0]?.verification).toBe("unresolved");
  const fabricated = await store.addItem(document.id, { anchor: "The court adopted the clear statement rule.", citation: "Smith v. Jones", category: "case-law", sourcePath: "source.md", sourceQuote: "A fabricated supporting passage.", page: null });
  expect(fabricated.items[1]?.verification).toBe("unresolved");
  const missing = await store.addItem(document.id, { anchor: "The court adopted the clear statement rule.", citation: "Smith v. Jones", category: "case-law", sourcePath: "missing-source.md", sourceQuote: "A passage from a missing file.", page: null });
  expect(missing.items[2]?.verification).toBe("unresolved");
  const decided = await store.decide(document.id, added.items[0]!.id, "yes", undefined, "reviewer");
  expect(decided.items[0]?.decisions).toHaveLength(1);
  await writeFile(join(root, "source.md"), "Changed source version.");
  await expect(store.decide(document.id, added.items[0]!.id, "no", undefined, "reviewer")).rejects.toThrow("changed");
  const refreshed = await store.getOrCreate("draft.md");
  expect(refreshed.items[0]?.verification).toBe("stale");
  expect(refreshed.items[0]?.decisions).toHaveLength(1);
});

test("app integration defaults persist by citation type", async () => {
  const root = await project(), defaults = new CiteCheckDefaultsStore(join(root, "settings"));
  expect(await defaults.read()).toEqual({});
  expect(await defaults.save({ "case-law": "global-cases", patents: "patent-search" })).toEqual({ "case-law": "global-cases", patents: "patent-search" });
  expect(await defaults.read()).toEqual({ "case-law": "global-cases", patents: "patent-search" });
});
