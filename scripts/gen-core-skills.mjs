#!/usr/bin/env node
// Generates apps/server/src/core-skills.ts from the canonical core skill/agent files.
// These are the "bundled-core" files installed in the private shared library by prepareManagedCoreLibrary
// including document tools and the isolated review inference agent.
//
// Run from the repo root:  node scripts/gen-core-skills.mjs
// Re-run after editing any source file below so the seeded copy stays in sync.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { generateHelpI18n, generateHelpScreens, helpDocFiles, readNormalizedText } from "./help-docs.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const sourceRoot = "apps/server/resources/core-opencode";

const FILES = [
  { source: "skills/legal-research/SKILL.md", path: ".opencode/skills/legal-research/SKILL.md" },
  { source: "skills/libra-research/SKILL.md", path: ".opencode/skills/libra-research/SKILL.md" },
  { source: "skills/legalwork-help/SKILL.md", path: ".opencode/skills/legalwork-help/SKILL.md" },
  { source: "skills/legalwork-help/scripts/lookup-label.mjs", path: ".opencode/skills/legalwork-help/scripts/lookup-label.mjs" },
  { source: "skills/author-review-prompts/SKILL.md", path: ".opencode/skills/author-review-prompts/SKILL.md" },
  { source: "skills/start-tabular-review/SKILL.md", path: ".opencode/skills/start-tabular-review/SKILL.md" },
  { source: "agents/document-extractor.md", path: ".opencode/agents/document-extractor.md" },
  { source: "agents/fusion-candidate.md", path: ".opencode/agents/fusion-candidate.md" },
  // docx-edit: agentic Word reading + editing (self-contained vendored OOXML engine).
  { source: "skills/docx-edit/SKILL.md", path: ".opencode/skills/docx-edit/SKILL.md" },
  { source: "skills/docx-edit/assets/docx-agent.mjs", path: ".opencode/skills/docx-edit/assets/docx-agent.mjs" },
  { source: "skills/docx-edit/assets/populate-template.py", path: ".opencode/skills/docx-edit/assets/populate-template.py" },
  { source: "skills/docx-edit/assets/verify-evidence.py", path: ".opencode/skills/docx-edit/assets/verify-evidence.py" },
  { source: "skills/docx-edit/assets/report-from-reviews.py", path: ".opencode/skills/docx-edit/assets/report-from-reviews.py" },
  { source: "skills/docx-edit/assets/vendor/docx-engine.mjs", path: ".opencode/skills/docx-edit/assets/vendor/docx-engine.mjs" },
  { source: "agents/docx-redliner.md", path: ".opencode/agents/docx-redliner.md" },
  { source: "commands/edit-docx.md", path: ".opencode/commands/edit-docx.md" },
  // pdf-tools: agentic PDF text / annotate / fill-form / sign (self-contained vendored
  // pdf-lib and PDF.js for text extraction).
  { source: "skills/pdf-tools/assets/vendor/pdf.min.js", path: ".opencode/skills/pdf-tools/assets/vendor/pdf.min.js" },
  { source: "skills/pdf-tools/assets/vendor/pdf.worker.min.js", path: ".opencode/skills/pdf-tools/assets/vendor/pdf.worker.min.js" },
  { source: "skills/pdf-tools/SKILL.md", path: ".opencode/skills/pdf-tools/SKILL.md" },
  { source: "skills/pdf-tools/assets/pdf-agent.mjs", path: ".opencode/skills/pdf-tools/assets/pdf-agent.mjs" },
  { source: "skills/pdf-tools/assets/pdf-ops.mjs", path: ".opencode/skills/pdf-tools/assets/pdf-ops.mjs" },
  { source: "skills/pdf-tools/assets/pdf-text.mjs", path: ".opencode/skills/pdf-tools/assets/pdf-text.mjs" },
  { source: "skills/pdf-tools/assets/vendor/pdf-lib.mjs", path: ".opencode/skills/pdf-tools/assets/vendor/pdf-lib.mjs" },
  { source: "commands/open.md", path: ".opencode/commands/open.md" },
  { source: "commands/annotate.md", path: ".opencode/commands/annotate.md" },
  { source: "commands/fill-form.md", path: ".opencode/commands/fill-form.md" },
  { source: "commands/sign.md", path: ".opencode/commands/sign.md" },
  // benchmark-task: create a LegalWork benchmark task from chat (uses the benchmark_create_task tool).
  { source: "skills/benchmark-task/SKILL.md", path: ".opencode/skills/benchmark-task/SKILL.md" },
];

const i18n = generateHelpI18n();
const i18nReferencePath = ".opencode/skills/legalwork-help/references/i18n.json";
const screens = generateHelpScreens();
const files = [
  ...FILES.map((file) => ({
    path: file.path,
    content: readNormalizedText(join(repoRoot, sourceRoot, file.source)),
  })),
  ...helpDocFiles(),
  { path: i18nReferencePath, content: i18n },
  { path: ".opencode/skills/legalwork-help/references/screens.json", content: screens },
];
const entries = files.map((file) =>
  `  { path: ${JSON.stringify(file.path)}, content: ${file.path === i18nReferencePath ? "HELP_I18N_JSON" : JSON.stringify(file.content)} },`,
).join("\n");

// Shared workflows are installed once in the global library, where the desktop
// Workflows list and every workspace can discover them. Keep binary attachments.
const WORKFLOW_FILES = [
  "SKILL.md", "references/report.md", "references/template-fields.json", "resources/DD-Report-Template.docx",
].map((file) => ({ path: `workflow-assistant-due-diligence/${file}`, encoding: file.endsWith(".docx") ? "base64" : "utf8" }));
WORKFLOW_FILES.push({ path: "workflow-firm-knowledge/SKILL.md", encoding: "utf8" });
WORKFLOW_FILES.push({ path: "workflow-invoice-setup/SKILL.md", encoding: "utf8" });
WORKFLOW_FILES.push({ path: "workflow-suggest-timesheet/SKILL.md", encoding: "utf8" });
const workflowEntries = WORKFLOW_FILES.map((file) => {
  const path = join(repoRoot, sourceRoot, "skills", file.path);
  const content = file.encoding === "utf8" ? readNormalizedText(path) : readFileSync(path).toString(file.encoding);
  return `  { path: ${JSON.stringify(file.path)}, encoding: ${JSON.stringify(file.encoding)}, content: ${JSON.stringify(content)} },`;
}).join("\n");

const out = `// AUTO-GENERATED by scripts/gen-core-skills.mjs. DO NOT EDIT BY HAND.
// Sources: ${sourceRoot}/, docs/user-guide/, apps/app/src/i18n/.
// Regenerate with: node scripts/gen-core-skills.mjs
//
// "Bundled-core" skills/agents: installed in the private shared library by prepareManagedCoreLibrary so
// document tools work without separate installation.

import { HELP_I18N_JSON } from "./help-i18n.generated.js";

export type CoreOpencodeFile = {
  /** Destination path, relative to the workspace root. */
  readonly path: string;
  readonly content: string;
};

export const CORE_OPENCODE_FILES: readonly CoreOpencodeFile[] = [
${entries}
];

export type BundledWorkflowFile = {
  /** Destination path, relative to the shared skills root. */
  readonly path: string;
  readonly encoding: "utf8" | "base64";
  readonly content: string;
};

export const BUNDLED_WORKFLOW_FILES: readonly BundledWorkflowFile[] = [
${workflowEntries}
];
`;

// Paths and digests without the contents: the server loads the 7 MB of contents only when it writes them.
// The digests are the ones core-bundle.ts (coreManifest) and workspace-init.ts compute from CORE_OPENCODE_FILES.
const coreContent = (file) => file.path === i18nReferencePath ? i18n : file.content;
const indexOut = `// AUTO-GENERATED by scripts/gen-core-skills.mjs. DO NOT EDIT BY HAND.
// Paths and digests of core-skills.ts, so the server can check installed copies without loading the contents.

export const CORE_OPENCODE_PATHS: readonly string[] = ${JSON.stringify(files.map((file) => file.path))};

export const BUNDLED_WORKFLOW_PATHS: readonly string[] = ${JSON.stringify(WORKFLOW_FILES.map((file) => file.path))};

/** sha1 over "<path> <content>" of every core file, joined by spaces. */
export const CORE_BUNDLE_SHA1 = ${JSON.stringify(createHash("sha1").update(files.map((file) => `${file.path} ${coreContent(file)}`).join(" ")).digest("hex"))};

/** sha256 of each core file's content. */
export const CORE_FILE_SHA256: Readonly<Record<string, string>> = ${JSON.stringify(Object.fromEntries(files.map((file) => [file.path, createHash("sha256").update(coreContent(file)).digest("hex")])))};
`;

// Builds and test workers can prepare the same checkout concurrently. Publish
// complete modules so a reader never imports a partially written bundle.
function writeGenerated(path, content) {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, content, "utf8");
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

// Checks also prepare ignored inputs for source imports on fresh checkouts.
const buildInputs = [
  { path: join(repoRoot, "docs/user-guide/i18n.json"), content: i18n },
  { path: join(repoRoot, "apps/server/src/help-i18n.generated.ts"), content: `// Generated by scripts/gen-core-skills.mjs. Do not commit.\nexport const HELP_I18N_JSON = ${JSON.stringify(i18n)};\n` },
  { path: join(repoRoot, "apps/server/src/core-skills.ts"), content: out },
  { path: join(repoRoot, "apps/server/src/core-skills-index.ts"), content: indexOut },
];
for (const input of buildInputs) {
  if (!existsSync(input.path) || readFileSync(input.path, "utf8") !== input.content) {
    writeGenerated(input.path, input.content);
  }
}
const inventory = join(repoRoot, "docs/user-guide/screens.json");
if (!existsSync(inventory) || readNormalizedText(inventory) !== screens) {
  if (process.argv.includes("--check")) {
    console.error(`Out of date: ${inventory}. Run pnpm docs:generate.`);
    process.exitCode = 1;
  } else {
    writeGenerated(inventory, screens);
  }
}
if (!process.exitCode) console.log(`Bundled core resources ${process.argv.includes("--check") ? "verified" : "generated"} (${files.length} files).`);
