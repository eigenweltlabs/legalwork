// Renders the legalwork-apps skill's reference from the app contract, so the
// agent is told exactly what the registry enforces:
//   resources/core-opencode/skills/legalwork-apps/references/contract.md
//
//   bun scripts/gen-apps-skill.ts           write it
//   bun scripts/gen-apps-skill.ts --check   exit 1 when the file on disk is stale
//
// Sources: AppManifestSchema and the limits (packages/types/src/apps.ts), the
// frame's rules (packages/app-kit/src/document.ts), the registry's issue codes
// (src/apps/issues.ts), the kit catalog (packages/app-kit/src/catalog.ts) and the
// deadline calculator's rules (src/calendar/deadline-rules.ts).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_FRAME_CSP, APP_FRAME_INTERNET_CSP, APP_FRAME_SANDBOX } from "@legalwork/app-kit/document";
import { z } from "zod";

import { APP_ISSUE_CODES } from "../src/apps/issues.js";
import { DEADLINE_SKILLS } from "../src/calendar/deadline-rules.js";
import {
  APP_ALLOWED_IMPORTS, APP_ASSET_EXTENSIONS, APP_CODE_EXTENSIONS, APP_ICON_MAX_BYTES, APP_KIT_MODULE, APP_MANIFEST_FILE,
  APP_MAX_BYTES, APP_MAX_FILES, AppManifestSchema, KIT_ENTRIES, KIT_TYPES, type KitKind,
} from "../src/apps/schema.js";

const target = fileURLToPath(new URL("../resources/core-opencode/skills/legalwork-apps/references/contract.md", import.meta.url));

// What the manifest schema does not describe itself. A manifest field with neither a description nor a note stops the generator.
const NOTES: Record<string, string> = {
  "permissions.backOffice": "The Back Office objects the app works with.",
  data: "What the app needs in Back Office.",
  "data.objects[].id": "The object's ID. Use the ID of an object the firm already has to add fields to it; any other ID declares a new object.",
  "data.objects[].label": "Its name in the singular, as Back Office shows it.",
  "data.objects[].plural": "Its name in the plural.",
  "data.objects[].description": "What its records are.",
  "data.objects[].icon": "The icon Back Office shows for it.",
  "data.objects[].fields": "The fields the app needs. Every object has a text field `name` that names the record; declare it only to give it another label.",
  "data.objects[].fields[].id": "The field's ID: the key of its value under a record's `values`.",
  "data.objects[].fields[].label": "Its name in forms and tables.",
  "data.objects[].fields[].type": "What it holds; see the field types below.",
  "data.objects[].fields[].required": "A record cannot be saved without it. Applies to objects the app declares; a field added to an object the firm already has is never required.",
  "data.objects[].fields[].target": "For a relation: the ID of the object it points at (one of the firm's, or one declared here).",
  "data.objects[].fields[].multiple": "For a relation: it holds several records.",
  "data.objects[].fields[].options": "For select and multiselect: the choices.",
};

// How a field of each type appears under `values`. A field type without an entry stops the generator.
const FIELD_VALUES: Record<string, string> = {
  text: "string",
  email: "string",
  number: "number",
  currency: "`Money`: `{ amountMinor, currency }`. Build it with `money(1250.5, \"EUR\")`, read it with `moneyAmount()` and `formatMoney()`.",
  date: "string `YYYY-MM-DD`",
  datetime: "ISO date-time string",
  boolean: "boolean",
  select: "string: one of the field's options",
  multiselect: "string[]: some of the field's options",
  textList: "string[], in order",
  linkList: "`Link[]`: `{ label, url }`, in order",
  relation: "the related record's ID (string), or string[] when the field is `multiple`. Never a name.",
  file: "`FileRef[]`. Apps show files; they are attached and removed in Back Office.",
};

// What each rule of the deadline calculator works out and the facts it needs besides `rule`, `triggerDate` and `source`.
// A rule without an entry stops the generator. The facts are the ones calculateDeadline() asks for (src/calendar/deadline-rules.ts).
const DEADLINE_RULES: Record<string, { what: string; needs: string }> = {
  "de-zpo-period": {
    what: "A period of the ZPO that runs from service or another event (§ 222 ZPO with §§ 187(1), 188 BGB): a period to respond, to comment, to object. The day of the event is not counted; an end on a Saturday, Sunday or holiday moves to the next working day.",
    needs: "`duration`, `unit`, `region`",
  },
  "de-bgb-event": {
    what: "A period of the BGB that runs from an event (§ 187(1) BGB): the day of the event is not counted.",
    needs: "`duration`, `unit`, `region`, `appliesFinalDayAdjustment` (whether § 193 BGB moves an end on a weekend or holiday)",
  },
  "de-bgb-beginning": {
    what: "A period of the BGB that runs from the beginning of a day (§ 187(2) BGB): the first day is counted.",
    needs: "`duration`, `unit`, `region`, `appliesFinalDayAdjustment`",
  },
  "de-zpo-517": {
    what: "The period to appeal (Berufungsfrist, § 517 ZPO): one month from service of the complete judgment.",
    needs: "`triggerDate` is the day of service; `pronouncementDate`, `judgmentComplete: true`, `region`. Refused with a supplementary judgment, and when service is five months or more after pronouncement.",
  },
  "de-zpo-520": {
    what: "The period for the grounds of appeal (Berufungsbegründungsfrist, § 520 ZPO): two months from service of the complete judgment.",
    needs: "As `de-zpo-517`. When the court extended the period: `extensionGrantedDate` (the day it extended the period to) and `extensionSource` (its order).",
  },
  "ew-cpr-clear-days": {
    what: "Clear days under CPR 2.8: neither the day the period begins nor the day it ends on is counted; a period of five days or less counts working days only.",
    needs: "`duration` in days, `filing` (`\"court-office\"` or `\"service\"`; `\"electronic\"` is refused), `cutoffTime`, and `endIsEvent` for a period that runs after the trigger",
  },
  "us-frcp-6-days": {
    what: "A period counted in days under FRCP 6(a), with the three days Rule 6(d) adds after service by mail, by leaving with the clerk or by other means consented to.",
    needs: "`duration` in days, `court`, `timeZone`, `triggerType`, `serviceMethod` when it runs from service, `courtCalendarConfirmed: true` with `holidaySource`, `filing`, and `cutoffTime` unless the filing is electronic",
  },
};

const KINDS: Record<KitKind, string> = {
  data: "Data and LegalWork services",
  hook: "Hooks",
  helper: "Helpers",
  layout: "Layout and display",
  control: "Controls",
  record: "Bound to Back Office",
};

const Schema: z.ZodType<JsonSchema> = z.lazy(() => z.object({
  type: z.string().optional(), description: z.string().optional(), default: z.unknown().optional(), const: z.unknown().optional(),
  enum: z.array(z.string()).optional(), pattern: z.string().optional(), minLength: z.number().optional(), maxLength: z.number().optional(),
  minItems: z.number().optional(), maxItems: z.number().optional(), items: Schema.optional(),
  properties: z.record(z.string(), Schema).optional(), required: z.array(z.string()).optional(),
}));
type JsonSchema = {
  type?: string; description?: string; default?: unknown; const?: unknown; enum?: string[]; pattern?: string; minLength?: number; maxLength?: number;
  minItems?: number; maxItems?: number; items?: JsonSchema; properties?: Record<string, JsonSchema>; required?: string[];
};

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");

function typeOf(schema: JsonSchema): string {
  if (schema.const !== undefined) return `\`${JSON.stringify(schema.const)}\``;
  if (schema.enum) return schema.enum.map((value) => `\`"${value}"\``).join(" or ");
  if (schema.type === "array" && schema.items) {
    const count = [schema.minItems ? `at least ${schema.minItems}` : "", schema.maxItems ? `at most ${schema.maxItems}` : ""].filter(Boolean).join(", ");
    return `list of ${schema.items.type === "object" ? "objects" : typeOf(schema.items)}${count ? ` (${count})` : ""}`;
  }
  if (schema.type === "string") {
    const length = schema.maxLength ? `, at most ${schema.maxLength} characters` : "";
    return `string${schema.pattern ? ` matching \`${schema.pattern}\`` : ""}${length}`;
  }
  return schema.type ?? "value";
}

/** One row per manifest field, nested fields by their path. */
function rows(schema: JsonSchema, prefix = ""): string[] {
  return Object.entries(schema.properties ?? {}).flatMap(([key, field]) => {
    const path = `${prefix}${key}`;
    const described = field.description ?? NOTES[path];
    if (!described) throw new Error(`${APP_MANIFEST_FILE}: "${path}" has no description. Describe it in the schema or add a note to scripts/gen-apps-skill.ts.`);
    const needed = schema.required?.includes(key) ? "required" : field.default === undefined ? "optional" : `\`${JSON.stringify(field.default)}\``;
    const row = `| \`${path}\` | ${cell(typeOf(field))} | ${cell(needed)} | ${cell(described)} |`;
    const nested = field.type === "array" && field.items?.type === "object" ? rows(field.items, `${path}[].`) : rows(field, `${path}.`);
    return [row, ...nested];
  });
}

/** One row per rule of the deadline calculator. */
function deadlineRules(): string[] {
  return DEADLINE_SKILLS.flatMap((skill) => skill.rules.map((rule) => {
    const note = DEADLINE_RULES[rule];
    if (!note) throw new Error(`Deadline rule "${rule}" has no entry in DEADLINE_RULES of scripts/gen-apps-skill.ts.`);
    return `| \`${rule}\` | ${skill.jurisdiction} | ${cell(note.what)} | ${cell(note.needs)} |`;
  }));
}

export function renderContract(): string {
  const manifest = Schema.parse(z.toJSONSchema(AppManifestSchema, { io: "input" }));
  const fieldTypes = manifest.properties?.data?.properties?.objects?.items?.properties?.fields?.items?.properties?.type?.enum ?? [];
  if (!fieldTypes.length) throw new Error("The manifest schema no longer lists the field types.");
  const kinds = Object.keys(KINDS).filter((kind): kind is KitKind => kind in KINDS);
  const megabytes = (bytes: number) => `${bytes / 1024 / 1024} MB`;
  return `# LegalWork app contract

Generated by \`apps/server/scripts/gen-apps-skill.ts\` from the contract LegalWork's app registry enforces. Do not edit it by hand.

## ${APP_MANIFEST_FILE}

At the top of the app folder. Unknown keys are refused.

| Field | Type | Default | What it is |
| --- | --- | --- | --- |
${rows(manifest).join("\n")}

### Field types

How a field of each type appears under a record's \`values\`, keyed by the field's ID. \`null\` is an empty field.

| Type | Value |
| --- | --- |
${fieldTypes.map((type) => {
    const value = FIELD_VALUES[type];
    if (!value) throw new Error(`Field type "${type}" has no entry in FIELD_VALUES of scripts/gen-apps-skill.ts.`);
    return `| \`${type}\` | ${cell(value)} |`;
  }).join("\n")}

## What an app may contain

- Files: code (${APP_CODE_EXTENSIONS.map((extension) => `\`${extension}\``).join(", ")}) and ${APP_ASSET_EXTENSIONS.map((extension) => `\`${extension}\``).join(", ")}. A \`.json\` file is imported as data, a \`.css\` file as a stylesheet; \`.svg\` and \`.md\` files travel with the app and cannot be imported. Everything else in the folder is left out, as are \`node_modules\`, \`dist\`, links and anything whose name starts with a dot.
- At most ${APP_MAX_FILES} files and ${megabytes(APP_MAX_BYTES)} together. The icon is at most ${APP_ICON_MAX_BYTES / 1024} KB.
- Paths: letters, digits, \`.\`, \`_\` and \`-\`, no spaces, at most 200 characters.
- Imports: only ${APP_ALLOWED_IMPORTS.map((name) => `\`${name}\``).join(", ")} and the app's own files by relative path (\`./\`, \`../\`). \`react/jsx-runtime\` is what JSX compiles to; do not import it yourself. There are no npm packages and no \`import()\`.
- Each file is compiled on its own to a CommonJS module: TypeScript and JSX are fine; there is no top-level \`await\` and no \`import.meta\`.
- The entry module's default export is the app's root React component.
- The icon is one self-contained SVG with a square \`viewBox\`, drawn in \`currentColor\`: no scripts, no \`foreignObject\`, no event handlers, no references outside the file.

## Where an app runs

LegalWork mounts the registered snapshot in a frame with \`sandbox="${APP_FRAME_SANDBOX}"\` and this content security policy:

\`\`\`
${APP_FRAME_CSP.split("; ").join(";\n")}
\`\`\`

An app whose \`${APP_MANIFEST_FILE}\` sets \`permissions.internet\` to \`true\` gets the same policy with \`${APP_FRAME_INTERNET_CSP.split("; ").find((directive) => directive.startsWith("connect-src"))}\`.

- Without \`permissions.internet\` no network: \`fetch\`, \`XMLHttpRequest\`, \`WebSocket\` and \`EventSource\` fail. Data comes from LegalWork: Back Office records through \`db\` and the record hooks, tasks through \`tasks\`, calendars through \`calendar\`, deadlines from \`deadlines\`.
- With it, those requests reach other services over HTTPS (and WSS), when the service answers apps (\`Access-Control-Allow-Origin\`); the frame has no origin of its own, so it sends \`Origin: null\` and no cookies. The App Store shows the member and the firm that the app has internet access.
- Never, with or without it: scripts, styles, fonts, images or media from a URL. Show an image a service returns as a blob: URL.
- No browser storage: \`localStorage\`, \`sessionStorage\`, \`indexedDB\` and \`document.cookie\` throw. Keep what the user is doing in React state and everything that must last in Back Office records.
- No access to the LegalWork window, the user's files or other apps. The only way out is \`${APP_KIT_MODULE}\`.
- The app reads only the objects under \`permissions.backOffice.read\` and \`.write\` and writes only those under \`.write\`. It reads tasks and calendars only with \`permissions.tasks\` and \`permissions.calendar\`, and changes them only where that says \`"write"\`; with either it may list the user's projects. LegalWork checks every call against \`${APP_MANIFEST_FILE}\` again where the data is kept, and an app never does more than the user may do themselves.
- Before an app is shown, LegalWork starts it once hidden (\`useAppContext().mode === "check"\`). Reads work; every write is refused with the \`AppError\` code \`dry_run\`. So write only in answer to something the user did, never while rendering or in an effect that runs on start.

## Deadline rules

What \`deadlines.calculate()\` and \`calendar.addDeadline()\` calculate with. Every rule needs \`rule\`, \`triggerDate\` and \`source\` (where the trigger date comes from); the last column lists what it needs besides.

| Rule | Jurisdiction | What it calculates | Facts it needs |
| --- | --- | --- | --- |
${deadlineRules().join("\n")}

- \`region\` is the Bundesland of the court that receives the filing: \`BW\`, \`BY\`, \`BE\`, \`BB\`, \`HB\`, \`HH\`, \`HE\`, \`MV\`, \`NI\`, \`NW\`, \`RP\`, \`SL\`, \`SN\`, \`ST\`, \`SH\`, \`TH\`. Where a holiday depends on the place, the calculator asks for it when the period ends on that day: \`municipality\` and \`catholicMunicipality\` in Bavaria (8 and 15 August), \`localCorpusChristi\` in Saxony and Thuringia.
- The German rules calculate periods that run after the trigger. \`direction: "before"\` works with the CPR and FRCP rules.
- Days the court is closed besides the statutory holidays go in \`additionalHolidays\`, with \`holidaySource\`. The CPR and FRCP rules also take \`courtClosedDates\`, the FRCP rule \`stateHolidays\`; a German rule refuses \`courtClosedDates\`.
- The rules cover the years 2020 to 2035. \`specialRuleOrOrder: true\` is refused: a period under a special rule or a court order is a date the user gives, entered with \`calendar.add()\`.
- When a fact is missing or no rule covers the case, the call rejects with the \`AppError\` code \`invalid\`. Its \`message\` says what is missing; \`details.reason\` is \`missing_inputs\`, \`unsupported_rule\`, \`unsupported_scenario\` or \`outside_coverage\`. Show the message and ask the user for the fact. Never fill one in and never fall back to a date calculated in the app.

## Issue codes

What \`legalwork_app_register\` and \`legalwork_app_issues\` return. Every issue has \`severity\`, \`code\`, \`message\`, usually \`file\` and \`line\`, and a \`hint\` that says how to fix it. An app with an error is not registered. Issues an app reports while running carry codes of the app runtime, with the same shape.

| Code | Severity | Meaning |
| --- | --- | --- |
${Object.entries(APP_ISSUE_CODES).map(([code, entry]) => `| \`${code}\` | ${entry.severity} | ${cell(entry.meaning)} |`).join("\n")}

## Types

The types the signatures below use.

\`\`\`ts
${KIT_TYPES}
\`\`\`

## ${APP_KIT_MODULE}

Every export. Anything else imported from the kit is refused (\`kit_export_unknown\`). In a component signature, a prop followed by \`?\` is optional.
${kinds.map((kind) => `
### ${KINDS[kind]}
${KIT_ENTRIES.filter((entry) => entry.kind === kind).map((entry) => `
#### \`${entry.name}\`

\`\`\`ts
${entry.signature}
\`\`\`

${entry.description}`).join("\n")}`).join("\n")}
`;
}

if (import.meta.main) {
  const rendered = renderContract();
  const current = existsSync(target) ? readFileSync(target, "utf8").replace(/\r\n/g, "\n") : null;
  if (process.argv.includes("--check")) {
    if (current !== rendered) {
      console.error(`Out of date: ${target}. Run bun apps/server/scripts/gen-apps-skill.ts, then pnpm docs:generate.`);
      process.exit(1);
    }
    console.log("The legalwork-apps contract reference is current.");
  } else if (current !== rendered) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, rendered, "utf8");
    console.log(`Wrote ${target}.`);
  } else console.log("The legalwork-apps contract reference is current.");
}
