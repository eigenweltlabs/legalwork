#!/usr/bin/env node
// The data service's copies of LegalWork's contract (packages/types), which the
// data-service-core package cannot import: it is published on its own.
//
//   node data-service/scripts/sync-contract.mjs <file>…   copy these over, e.g. timesheet.ts
//   node data-service/scripts/sync-contract.mjs --check   list where the data service differs from LegalWork
//
// LegalWork may be ahead: a client takes a new field or command before the data
// service serves it. Copy a file over once the data service handles what it adds.
// The data service's own sides (back-office.ts, org-policy.ts…) are listed by
// --check but never copied: they also accept older LegalWork versions.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const types = (file) => path.join(root, "packages/types/src", file);
const core = (file) => path.join(root, "data-service/core/src", file);

/** packages/types file → its copy in the package. */
const COPIES = {
  "timesheet-core.ts": "back-office/timesheet-core.ts",
  "billing-narrative.ts": "back-office/billing-narrative.ts",
  "time-approval.ts": "back-office/time-approval.ts",
  "time-policy-write.ts": "back-office/time-policy-write.ts",
  "invoice-template.ts": "back-office/invoice-template.ts",
  "timesheet.ts": "back-office/timesheet-schema.ts",
  "timesheet-invoice-draft.ts": "back-office/timesheet-invoice-draft.ts",
  "project-reference-filters.ts": "contract/project-reference-filters.ts",
  "back-office-query.ts": "contract/back-office-query.ts",
};

/** packages/types file → the data service's own side of it. */
const SIDES = {
  "back-office.ts": "contract/back-office.ts",
  "back-office-filters.ts": "contract/back-office-filters.ts",
  "org-policy.ts": "contract/org-policy.ts",
};

/** The copy as the package holds it: its origin named, imports pointing at the package's own files. */
function copied(file, source) {
  const local = (module) => `./${COPIES[`${module}.ts`]?.split("/").pop() ?? `${module}.ts`}`;
  return `// Copied from LegalWork's packages/types/src/${file} by data-service/scripts/sync-contract.mjs.\n`
    + source
      .replace(/from "@legalwork\/types\/([\w-]+)"/g, (_, module) => `from "${local(module)}"`)
      .replace(/from "\.\/([\w-]+)\.js"/g, (_, module) => `from "./${module}.ts"`);
}

/** How many lines differ, ignoring order: enough to say how far apart two files are. */
function differingLines(a, b) {
  const count = (text) => text.split("\n").reduce((map, line) => map.set(line, (map.get(line) ?? 0) + 1), new Map());
  const [left, right] = [count(a), count(b)];
  let differing = 0;
  for (const line of new Set([...left.keys(), ...right.keys()])) differing += Math.abs((left.get(line) ?? 0) - (right.get(line) ?? 0));
  return differing;
}

const args = process.argv.slice(2);
if (args[0] === "--check") {
  const report = [];
  for (const [file, target] of Object.entries(COPIES)) {
    const expected = copied(file, await readFile(types(file), "utf8"));
    const actual = await readFile(core(target), "utf8");
    if (expected !== actual) report.push(`- copy ${target}: ${differingLines(expected, actual)} lines differ from packages/types/src/${file}`);
  }
  for (const [file, target] of Object.entries(SIDES)) {
    const lines = differingLines(await readFile(types(file), "utf8"), await readFile(core(target), "utf8"));
    report.push(`- side ${target}: ${lines} lines differ from packages/types/src/${file}`);
  }
  console.log(report.join("\n"));
  // Only a copy that differs is worth a look; the sides always differ somewhat.
  process.exit(report.some((line) => line.startsWith("- copy ")) ? 1 : 0);
} else if (args.length > 0 && args.every((file) => file in COPIES)) {
  for (const file of args) {
    await writeFile(core(COPIES[file]), copied(file, await readFile(types(file), "utf8")));
    console.log(`copied ${file} to data-service/core/src/${COPIES[file]}`);
  }
} else {
  console.error(`usage: sync-contract.mjs --check | <file>… (one of ${Object.keys(COPIES).join(", ")})`);
  process.exit(2);
}
