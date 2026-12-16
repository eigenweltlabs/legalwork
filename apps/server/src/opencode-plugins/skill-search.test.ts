import { expect, test } from "bun:test";
import { searchSkills } from "./skill-search.js";

const entries = [
  { name: "workflow-assistant-cite-check", description: "Verify authorities and citations in briefs", kind: "workflow" },
  { name: "workflow-assistant-depositions", description: "Prepare witnesses for oral testimony", kind: "workflow" },
  { name: "pdf-tools", description: "Fill forms and annotate PDFs", kind: "skill", scope: "project" },
  { name: "workflow-assistant-berichtigung-beschluss", description: "Familiengericht Schreibfehler berichtigen", kind: "workflow" },
  { name: "de-fristen", description: "Fristen für den Widerspruch gegen einen Mahnbescheid", kind: "skill" },
];

test("matches descriptions even when the intent never occurs in a title", () => {
  expect(searchSkills(entries, "oral testimony")).toEqual([entries[1]]);
  expect(searchSkills(entries, "annotate a PDF")).toEqual([entries[2]]);
  expect(searchSkills(entries, "citations")[0]).toBe(entries[0]);
  expect(searchSkills(entries, "Familiengericht Schreibfehler")[0]).toBe(entries[3]);
  expect(searchSkills(entries, "Widerspruchsfrist")[0]).toBe(entries[4]);
});

test("finds native aliases by display name, exact ID and words outside the prompt hint", () => {
  const alias = { name: "firm-check", displayName: "annual-accounts", kind: "skill", loader: "skill",
    description: "Review tables. ".repeat(20) + "Check depreciation." };
  for (const query of ["annual accounts", "firm-check", "depreciation"]) {
    expect(searchSkills([alias, ...entries], query)[0]).toBe(alias);
  }
});

test("handles display titles, exact names and German transliterations", () => {
  const umlaut = { name: "workflow-assistant-verguetungsfestsetzung", description: "Fees", kind: "workflow" };
  expect(searchSkills([...entries, umlaut], "Vergütungsfestsetzung")).toEqual([umlaut]);
  expect(searchSkills(entries, "Cite Check")[0]).toBe(entries[0]);
  expect(searchSkills(entries, "workflow-assistant-depositions")[0]).toBe(entries[1]);
});

test("limits the whole result, prefers exact names then project ties, and never dumps unrelated entries", () => {
  const many = Array.from({ length: 10 }, (_, i) => ({ name: "forms-" + i, description: "Annotate forms", kind: "skill" }));
  const result = searchSkills([...many, entries[2]!], "annotate");
  expect(result).toHaveLength(5);
  expect(result[0]).toBe(entries[2]);
  expect(searchSkills(many, "forms-9")[0]).toBe(many[9]);
  for (const q of [" ", "the workflow", "xyzzy"]) expect(searchSkills(entries, q)).toEqual([]);
});
