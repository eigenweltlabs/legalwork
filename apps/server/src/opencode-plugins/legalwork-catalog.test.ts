import { expect, test } from "bun:test";
import { compactCatalogUpdate, catalogSkill, compactLegalWorkCatalog, type CatalogSkill } from "./legalwork-catalog.js";

const tools = new Set(["legalwork_task_get", "legalwork_task_list", "word_edit", "view_custom"]);
const skills = new Map([
  ["legalwork-documents", { bundled: true, description: "Bundled document instructions" }],
  ["pdf-tools", { bundled: false, description: "Use the custom team PDF playbook" }],
  ["workflow-assistant-cite-check", { bundled: false, description: "Verify citations in court filings" }],
  ["hidden", { bundled: false, description: "Not advertised" }],
]);
const compact = (text: string) => compactLegalWorkCatalog(text, tools, skills);
const code = "# Code Mode\nUse search({query: ...}). Do not guess tool names.\n## Available tools\n\n";
const intro = "Skills provide specialized instructions and workflows for specific tasks.\nUse the skill tool as documented.\n";
const entry = (id: string, description: string, name = id) =>
  "  <skill>\n    <id>" + id + "</id>\n    <name>" + name + "</name>\n    <description>" + description + "</description>\n  </skill>\n";
const list = (body: string) => intro + "<available_skills>\n" + body + "</available_skills>\nOriginal suffix";

test("groups only registered, unexpanded LegalWork rows and preserves every other line", () => {
  const other = [
    "- opencode (5 tools, 1 shown) // Native help",
    "  - tools.opencode.session_move({directory: string})",
    "- word_third_party (1 tool, none shown)",
    "- legalwork_task_external (1 tool, none shown)",
    "- mcp (3 tools, none shown)",
    "- view_custom (1 tool, 1 shown)",
    "  - tools.view_custom({path: string})",
  ].join("\n");
  const rows = ["legalwork_task_get", "legalwork_task_list", "word_edit"].map(name => "- " + name + " (1 tool, none shown)").join("\n");
  const rest = "\n\n<env>Original environment</env>\nWorktree instructions\n";
  const original = code + rows + "\n" + other + rest;
  const result = compact(original);
  expect(result).toBe(code + "LegalWork tools by prefix: legalwork_task_*, word_*\n" + other + rest);
  expect(compact(result)).toBe(result);
  expect(compactLegalWorkCatalog(original, new Set(), skills)).toBe(original);
});

test("keeps local titles, uses managed hints only for managed files and preserves native or hidden entries", () => {
  const bundled = entry("legalwork-documents", "Bundled document instructions");
  const project = entry("pdf-tools", "Use the custom team PDF playbook");
  const workflow = entry("workflow-assistant-cite-check", "Verify citations in court filings");
  const native = entry("opencode", "Native") + entry("report", "Native report") + entry("plugin", "Plugin skill");
  const original = list(bundled + project + workflow + native);
  const visible = new Map<string, CatalogSkill>();
  const result = compactLegalWorkCatalog(original, tools, skills, visible);
  expect(result).toBe(intro + "<available_skills>\n" + native + "</available_skills>\nLegalWork skills via legalwork_skill_load\n" +
    "legalwork-documents: Word, Excel, PowerPoint, Markdown, templates, redlines and locations\n" +
    "workflow-assistant-cite-check: Verify citations in court filings\n" +
    "Other installed skills: pdf-tools\nOriginal suffix");
  expect([...visible.keys()]).toEqual(["legalwork-documents", "pdf-tools", "workflow-assistant-cite-check"]);
  expect(compact(result)).toBe(result);
  expect(compactLegalWorkCatalog(original, tools, new Map())).toBe(original);
  const replacement = list(entry("pdf-tools", "Changed after the catalog loaded"));
  expect(compact(replacement)).toBe(replacement);
});

test("recognizes installed paths without applying bundled hints to project overrides", () => {
  const skill = { id: "docx-edit", name: "docx-edit", description: "Custom", path: "/app/capability-library/.opencode/skills/docx-edit/SKILL.md" };
  expect(catalogSkill(skill)?.bundled).toBe(true);
  expect(catalogSkill({ ...skill, path: skill.path.replaceAll("/", "\\") })?.bundled).toBe(true);
  for (const path of ["/matter/.opencode/skills/docx-edit/SKILL.md", "/shared/opencode/skills/docx-edit/SKILL.md", "/matter/Skills/docx-edit/SKILL.md"]) {
    expect(catalogSkill({ ...skill, path })?.bundled).toBe(false);
  }
  expect(catalogSkill({ ...skill, name: "custom" })).toEqual({ bundled: false, nativeName: "custom", description: "Custom" });
  expect(catalogSkill({ ...skill, path: "/app/skills/group/docx-edit/SKILL.md" })?.nativeName).toBeUndefined();
  expect(catalogSkill({ ...skill, path: "/app/skills/synced/group/docx-edit/SKILL.md" })?.nativeName).toBe("docx-edit");
  expect(catalogSkill({ ...skill, id: "_helper", name: "_helper" })?.nativeName).toBe("_helper");
  expect(catalogSkill({ ...skill, path: "mcp://remote/skills/docx-edit/SKILL.md" })).toMatchObject({ verbatim: true, nativeName: "docx-edit" });
  expect(catalogSkill({ ...skill, id: "opencode", name: "opencode" })).toMatchObject({ verbatim: true, nativeName: "opencode" });
  expect(catalogSkill({ ...skill, autoinvoke: false })).toBeUndefined();
});

test("keeps local aliases loadable by native ID and indexed with full multiline descriptions", () => {
  const description = "Check tables.\nUse for financial statements.";
  const local = { description, bundled: false, nativeName: "accounts" };
  const packages = new Map([["firm-check", local]]);
  const visible = new Map<string, CatalogSkill>();
  const original = list(entry("firm-check", description, "accounts"));
  const result = compactLegalWorkCatalog(original, tools, packages, visible);
  expect(result).toContain("Native skill IDs via skill: firm-check (accounts)");
  expect(result).not.toContain("legalwork_skill_load");
  expect(result).not.toContain("financial statements");
  expect(visible.get("firm-check")).toEqual(local);
  const changed = list(entry("firm-check", description, "different"));
  expect(compactLegalWorkCatalog(changed, tools, packages)).toBe(changed);
});

test("reserves all names and native entries, then budgets core and workflow hints in order", () => {
  const description = "Check\n  clauses " + "für Kündigungen ".repeat(20) + "rare search keyword";
  const packages = new Map<string, CatalogSkill>();
  for (let i = 0; i < 120; i++) packages.set("workflow-assistant-check-" + i, { description, bundled: false });
  packages.set("legalwork-documents", { description: "Documents", bundled: true });
  const native = entry("report", "Native report");
  const original = list(native + [...packages].map(([id, item]) => entry(id, item.description)).join(""));
  const visible = new Map<string, CatalogSkill>();
  const result = compactLegalWorkCatalog(original, tools, packages, visible);
  const catalog = result.slice(intro.length, -"\nOriginal suffix".length);
  expect(Buffer.byteLength(catalog)).toBeLessThanOrEqual(6_000);
  expect(catalog).toContain(native);
  expect(catalog).toContain("legalwork-documents: Word, Excel");
  expect(catalog).toContain("workflow-assistant-check-0: Check clauses für Kündigungen");
  expect(catalog).toContain("…");
  expect(catalog).not.toContain("rare search keyword");
  expect(catalog).toEndWith("workflow-assistant-check-119");
  expect([...visible]).toEqual([...packages]);
  expect(compactLegalWorkCatalog(original, tools, packages)).toBe(result);
});

test("when names alone exceed the budget, keep every name and no optional descriptions", () => {
  const ids = Array.from({ length: 300 }, (_, i) => "workflow-assistant-contract-" + i);
  const packages = new Map(ids.map(id => [id, { description: "Long hint", bundled: false }]));
  const original = list(ids.map(id => entry(id, "Long hint")).join(""));
  const result = compactLegalWorkCatalog(original, tools, packages);
  expect(result).toContain(ids.join("\n"));
  expect(result).not.toContain("Long hint");
});

test("leaves other text and unknown formats unchanged", () => {
  const row = "- legalwork_task_get (1 tool, none shown)";
  for (const text of [
    "Custom " + code + row + "\n\n",
    code + row,
    code.replace("search({", "find({") + row + "\n\n",
    code + row + " // new metadata\n\n",
    intro + "<available_skills>\n" + entry("legalwork-documents", "Bundled document instructions"),
  ]) expect(compact(text)).toBe(text);
});

test("reuses grouping for LegalWork rows at the end of a catalog refresh", () => {
  const change = "The Code Mode tool catalog has changed. This catalog supersedes the previous Code Mode tool catalog.\n\n";
  const first = "- legalwork_task_get (1 tool, none shown)";
  const other = "- opencode (5 tools, 1 shown) // Native help";
  const last = "- word_edit (1 tool, none shown)";
  const input = change + code + [first, other, last].join("\n");
  const expected = change + code + "LegalWork tools by prefix: legalwork_task_*, word_*\n" + other;
  expect(compactCatalogUpdate(input, tools)).toBe(expected);
  expect(compactCatalogUpdate(expected, tools)).toBe(expected);
  expect(compactCatalogUpdate("Unknown " + input, tools)).toBe("Unknown " + input);
  expect(compactCatalogUpdate(input, new Set())).toBe(input);
});
