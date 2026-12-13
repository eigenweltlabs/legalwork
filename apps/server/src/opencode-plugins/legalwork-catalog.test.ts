import { expect, test } from "bun:test";
import { bundledSkill, compactLegalWorkCatalog } from "./legalwork-catalog.js";

const tools = new Set(["legalwork_task_get", "legalwork_task_list", "word_edit", "view_custom"]);
const skills = new Map([["legalwork-documents", "Bundled document instructions"]]);
const compact = (text: string) => compactLegalWorkCatalog(text, tools, skills);
const code = "# Code Mode\nUse search({query: ...}). Do not guess tool names.\n## Available tools\n\n";
const intro = "Skills provide specialized instructions and workflows for specific tasks.\nUse the skill tool as documented.\n";
const entry = (id: string, description: string) =>
  "  <skill>\n    <id>" + id + "</id>\n    <name>" + id + "</name>\n    <description>" + description + "</description>\n  </skill>\n";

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

test("keeps the native skill instructions, built-ins and firm descriptions unchanged", () => {
  const stock = entry("legalwork-documents", "Bundled document instructions");
  const other = entry("opencode", "Native") + entry("report", "Native report") + entry("firm", "A custom skill");
  const original = intro + "<available_skills>\n" + stock + other + "</available_skills>\nOriginal suffix";
  const result = compact(original);
  expect(result).toBe(intro + "<available_skills>\n" + other + "</available_skills>\nLegalWork skills via legalwork_skill_load\n" +
    "legalwork-documents: Word, Excel, PowerPoint, Markdown, templates, redlines and locations\nOriginal suffix");
  expect(compact(result)).toBe(result);
  expect(compactLegalWorkCatalog(original, tools, new Map())).toBe(original);
  const replacement = original.replace(stock, entry("legalwork-documents", "Firm override"));
  expect(compact(replacement)).toBe(replacement);
});

test("only recognizes the managed bundled skill with its original identity", () => {
  const skill = { id: "docx-edit", name: "docx-edit", path: "/app/capability-library/.opencode/skills/docx-edit/SKILL.md" };
  expect(bundledSkill(skill)).toBe(true);
  expect(bundledSkill({ ...skill, path: skill.path.replaceAll("/", "\\") })).toBe(true);
  expect(bundledSkill({ ...skill, path: "/matter/.opencode/skills/docx-edit/SKILL.md" })).toBe(false);
  expect(bundledSkill({ ...skill, name: "custom" })).toBe(false);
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
