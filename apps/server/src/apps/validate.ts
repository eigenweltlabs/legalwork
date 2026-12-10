import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DOMParser, onErrorStopParsing, type Element, type Node } from "@xmldom/xmldom";
import { findNodeAtLocation, parseTree } from "jsonc-parser";

import type { BackOfficeModel } from "../back-office/schema.js";
import { bundleModules, compileModule, lineOf, literalAt, type AppModule } from "./compile.js";
import { issue } from "./issues.js";
import {
  APP_ALLOWED_IMPORTS, APP_ASSET_EXTENSIONS, APP_CODE_EXTENSIONS, APP_ICON_MAX_BYTES, APP_KIT_EXPORTS, APP_KIT_MODULE,
  APP_MANIFEST_FILE, APP_MAX_BYTES, APP_MAX_FILES, AppManifestSchema, AppPathSchema, appCanRead, appCanWrite, appMay,
  appModelAdditions, appReadableObjects, appSecretNames, appSecretPlaceholder, nearestKitExports, resolveAppImport, type AppArea, type AppIconStyle, type AppIssue, type AppManifest,
} from "./schema.js";

export { APP_ISSUE_CODES } from "./issues.js";

/**
 * Checks a folder against the app contract. Every problem is an AppIssue that
 * says what is wrong, where, and how an agent puts it right. Nothing here runs
 * app code: files are read, compiled and scanned.
 */

export type AppFile = { path: string; content: Buffer };
type Checked = { manifest: AppManifest | null; files: AppFile[]; bundle: string | null; icon: string | null; iconStyle: AppIconStyle; digest: string | null; issues: AppIssue[] };
export type AppValidation =
  | (Checked & { ok: false })
  | { ok: true; manifest: AppManifest; files: AppFile[]; bundle: string; icon: string; iconStyle: AppIconStyle; digest: string; issues: AppIssue[] };

const REFERENCE = 'Read the full reference with legalwork_skill_read, name "legalwork-apps", path "references/contract.md".';
const EXTENSIONS: readonly string[] = [...APP_CODE_EXTENSIONS, ...APP_ASSET_EXTENSIONS];
const ALLOWED_IMPORTS: readonly string[] = APP_ALLOWED_IMPORTS;
const SKIPPED_FOLDERS: Record<string, string> = {
  node_modules: "The app runtime has no npm packages: an app imports only react, @legalwork/app-kit and its own files.",
  dist: "Build output is no part of an app: LegalWork compiles the sources itself.",
};
const byPath = (left: { path: string }, right: { path: string }) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
const extensionOf = (path: string) => /\.[^./]+$/.exec(path)?.[0] ?? "";
const quoted = (ids: readonly string[]) => ids.map((id) => `"${id}"`).join(", ");

/** The app's files: regular files with an allowed extension, no links, nothing hidden. Null when `folder` is no folder. */
async function readFolder(folder: string): Promise<{ files: AppFile[]; issues: AppIssue[] } | null> {
  if (!(await lstat(folder).then((info) => info.isDirectory(), () => false))) return null;
  const files: AppFile[] = [];
  const issues: AppIssue[] = [];
  let bytes = 0;
  let full = false;
  const walk = async (prefix: string): Promise<void> => {
    const entries = await readdir(join(folder, prefix), { withFileTypes: true });
    for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : 1))) {
      if (full) return;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) {
        issues.push(issue("file_ignored", `${path} is a link and was left out.`, { file: path, hint: "Links are not followed. Put the file itself into the app folder." }));
      } else if (entry.isDirectory()) {
        const skipped = SKIPPED_FOLDERS[entry.name];
        if (skipped) issues.push(issue("file_ignored", `${path}/ was left out.`, { file: path, hint: skipped }));
        else await walk(path);
      } else if (entry.isFile()) {
        if (!EXTENSIONS.includes(extensionOf(entry.name))) {
          issues.push(issue("file_ignored", `${path} was left out: apps consist of ${EXTENSIONS.join(", ")} files.`, {
            file: path, hint: "Draw images as inline SVG in JSX, or delete the file if the app does not need it.",
          }));
        } else if (!AppPathSchema.safeParse(path).success) {
          issues.push(issue("path_invalid", `${path} is not a path an app's file may have.`, {
            file: path, hint: "Rename it: letters, digits, dots, hyphens and underscores only, no spaces, at most 200 characters, and no segment that starts with a dot or hyphen.",
          }));
        } else {
          bytes += (await lstat(join(folder, path))).size;
          if (files.length >= APP_MAX_FILES || bytes > APP_MAX_BYTES) {
            full = true;
            issues.push(issue("package_too_large", `The folder holds more than an app may: at most ${APP_MAX_FILES} files and ${APP_MAX_BYTES / 1024 / 1024} MB together. Nothing else was checked.`, {
              hint: "Register the app's own folder (the one with app.json), not a project folder, and remove what the app does not import.",
            }));
          } else files.push({ path, content: await readFile(join(folder, path)) });
        }
      }
    }
  };
  await walk("");
  return { files, issues };
}

function readManifest(files: readonly AppFile[]): { manifest: AppManifest | null; issues: AppIssue[] } {
  const file = files.find((each) => each.path === APP_MANIFEST_FILE);
  if (!file) {
    return {
      manifest: null,
      issues: [issue("manifest_missing", `The folder has no ${APP_MANIFEST_FILE}.`, {
        hint: `Create ${APP_MANIFEST_FILE} at the top of the app folder with at least "id", "name", "version" and "runtime": 1. ${REFERENCE}`,
      })],
    };
  }
  const text = file.content.toString("utf8").replace(/^﻿/, "");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      manifest: null,
      issues: [issue("manifest_invalid", `${APP_MANIFEST_FILE} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, {
        file: APP_MANIFEST_FILE, hint: "Plain JSON only: double-quoted keys, no comments, no trailing commas.",
      })],
    };
  }
  const parsed = AppManifestSchema.safeParse(raw);
  if (parsed.success) return { manifest: parsed.data, issues: [] };
  const tree = parseTree(text);
  return {
    manifest: null,
    issues: parsed.error.issues.map((problem) => {
      const path = problem.path.map((part) => (typeof part === "symbol" ? String(part) : part));
      const node = tree && findNodeAtLocation(tree, path);
      const described = Object.entries(AppManifestSchema.shape).find(([key]) => key === path[0])?.[1].description;
      return issue("manifest_invalid", `${APP_MANIFEST_FILE}: ${path.length ? `${path.join(".")}: ` : ""}${problem.message}`, {
        file: APP_MANIFEST_FILE, line: node ? lineOf(text, node.offset) : undefined,
        hint: described ? `${path[0]}: ${described}` : REFERENCE,
      });
    }),
  };
}

const isElement = (node: Node): node is Element => node.nodeType === node.ELEMENT_NODE;

function elements(root: Element): Element[] {
  const found = [root];
  for (let index = 0; index < root.childNodes.length; index++) {
    const child = root.childNodes.item(index);
    if (child && isElement(child)) found.push(...elements(child));
  }
  return found;
}

/** Paints that say "whatever colour the surroundings have" or nothing at all. Plain black is how a one-colour drawing is often exported. */
const NO_COLOUR = new Set(["", "none", "currentcolor", "transparent", "inherit", "context-fill", "context-stroke", "black", "#000", "#000000"]);
const PAINT_ATTRIBUTES = new Set(["fill", "stroke", "color", "stop-color", "flood-color", "lighting-color"]);
/** Elements that give a drawing colours of its own. */
const COLOURED = new Set(["linearGradient", "radialGradient", "pattern", "image", "filter"]);
/** A picture inside the icon is its own data, never an address. */
const EMBEDDED_IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+$/;

/** The colours a `style` text sets, as far as they decide whether the drawing has colours of its own. */
function styleColours(css: string): string[] {
  return [...css.matchAll(/(?:^|[;{\s])(fill|stroke|color|stop-color|flood-color|background(?:-color)?)\s*:\s*([^;}]+)/gi)].map((match) => (match[2] ?? "").trim().toLowerCase());
}

/**
 * The app's icon: a self-contained SVG that can load and run nothing. One
 * drawn in the surrounding colour only is a glyph; one with colours,
 * gradients or a picture of its own is a full app icon.
 */
function checkIcon(path: string, content: Buffer): { icon: string | null; iconStyle: AppIconStyle; issues: AppIssue[] } {
  const hint = `Use one square SVG that holds everything it shows, for example <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" fill="#1f4fd8"/><path d="M152 176h208M152 256h208M152 336h128" stroke="#fff" stroke-width="40" stroke-linecap="round"/></svg>. The legalwork-app-icon skill shows how to design one.`;
  const invalid = (message: string) => ({ icon: null, iconStyle: "glyph" as const, issues: [issue("icon_invalid", `${path} ${message}`, { file: path, hint })] });
  if (extensionOf(path) !== ".svg") return invalid("is not an .svg file. Put a picture into an SVG as <image href=\"data:image/png;base64,…\"/>.");
  if (content.length > APP_ICON_MAX_BYTES) return invalid(`is larger than ${APP_ICON_MAX_BYTES / 1024} KB.`);
  const text = content.toString("utf8").replace(/^\uFEFF/, "").trim();
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) return invalid("has a DOCTYPE or entity declaration.");
  let root: Element | null;
  try {
    root = new DOMParser({ onError: onErrorStopParsing }).parseFromString(text, "image/svg+xml").documentElement;
  } catch (error) {
    return invalid(`is not well-formed XML: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }
  if (!root || root.localName !== "svg") return invalid("is not an SVG document: its root element must be <svg>.");
  const box = (root.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  if (box.length !== 4 || box.some((value) => !Number.isFinite(value)) || !((box[2] ?? 0) > 0) || !((box[3] ?? 0) > 0))
    return invalid("needs a viewBox on its <svg> element, for example viewBox=\"0 0 512 512\".");
  let coloured = false;
  let lettered = false;
  for (const element of elements(root)) {
    const name = element.localName ?? "";
    if (name === "script" || name === "foreignObject") return invalid(`contains <${name}>.`);
    if (name === "style") {
      const css = element.textContent ?? "";
      if (/@import|url\(/i.test(css)) return invalid("has a <style> that loads something (@import or url()).");
      if (styleColours(css).some((colour) => !NO_COLOUR.has(colour))) coloured = true;
    }
    if (COLOURED.has(name)) coloured = true;
    if (name === "text") lettered = true;
    for (let index = 0; index < element.attributes.length; index++) {
      const attribute = element.attributes.item(index);
      if (!attribute) continue;
      const local = attribute.localName ?? attribute.name;
      const value = attribute.value.trim();
      if (/^on/i.test(local)) return invalid(`has an event handler (${attribute.name}).`);
      if ((local === "href" || local === "src") && !value.startsWith("#") && !(name === "image" && EMBEDDED_IMAGE.test(value)))
        return invalid(`refers to something outside the file (${attribute.name}="${value.slice(0, 80)}"). Only #fragment references are allowed, and a picture only embedded as data:image/png, jpeg or webp;base64.`);
      if (/url\(\s*["']?(?!#)/i.test(value)) return invalid(`refers to something outside the file (${attribute.name}="${value.slice(0, 80)}").`);
      if (PAINT_ATTRIBUTES.has(local) && !NO_COLOUR.has(value.toLowerCase()) && !/^url\(/i.test(value)) coloured = true;
      if (local === "style" && styleColours(value).some((colour) => !NO_COLOUR.has(colour))) coloured = true;
    }
  }
  const issues: AppIssue[] = [];
  if (box[2] !== box[3]) issues.push(issue("icon_not_square", `${path} has a viewBox of ${box[2]} by ${box[3]}.`, { file: path, hint: "Make the viewBox square (for example 0 0 512 512) and centre the drawing in it." }));
  if (lettered) issues.push(issue("icon_text", `${path} uses <text>.`, { file: path, hint: "Text in an icon is drawn in whatever font the computer has and cannot be read at the size of a tab or the sidebar. Draw a letter as a path or from shapes, or leave it out." }));
  return { icon: text, iconStyle: coloured ? "full" : "glyph", issues };
}

/** The top-level properties of the object literal that opens at `open`, by the span of each value. */
function properties(code: string, masked: string, open: number): Map<string, { start: number; end: number }> {
  const found = new Map<string, { start: number; end: number }>();
  let depth = 0;
  let key: string | null = null;
  let value: { key: string; start: number } | null = null;
  for (let at = open; at < masked.length; at++) {
    const char = masked[at] ?? "";
    if (char === '"' || char === "'" || char === "`") {
      const close = masked.indexOf(char, at + 1);
      if (close === -1) break;
      if (depth === 1 && !value) key = code.slice(at + 1, close);
      at = close;
    } else if ("([{".includes(char)) depth++;
    else if (")]}".includes(char) || (char === "," && depth === 1)) {
      if (char !== ",") depth--;
      if (depth > 1 || (depth === 1 && char !== ",")) continue;
      if (value) found.set(value.key, { start: value.start, end: at });
      value = null;
      key = null;
      if (depth === 0) break;
    } else if (depth !== 1 || value) continue;
    else if (char === ":" && key !== null) value = { key, start: at + 1 };
    else if (/[\w$]/.test(char)) {
      let end = at;
      while (/[\w$]/.test(masked[end + 1] ?? "")) end++;
      key = masked.slice(at, end + 1);
      at = end;
    } else if (!/\s/.test(char)) key = null;
  }
  return found;
}

const literalIn = (code: string, span: { start: number; end: number } | undefined) =>
  span ? literalAt(code, span.start + (/^\s*/.exec(code.slice(span.start, span.end))?.[0].length ?? 0))?.value ?? null : null;

/** The plain strings of an array literal such as `["name", "dueOn"]`. */
function literalsIn(code: string, masked: string, span: { start: number; end: number } | undefined): string[] {
  const values: string[] = [];
  if (!span || !/^\s*\[/.test(masked.slice(span.start, span.end))) return values;
  for (let at = masked.indexOf("[", span.start) + 1; at < span.end; at++) {
    const literal = literalAt(code, at);
    if (!literal) continue;
    values.push(literal.value);
    at = literal.end - 1;
  }
  return values;
}

type ObjectUse = { objectId: string; write: boolean; by: string; file: string; line: number };
type FieldUse = { objectId: string; fieldId: string; file: string; line: number };
/** Fields a component shows with the records' relations resolved: the named ones, or the first `count` of the object. */
type ShownUse = { objectId: string; component: string; fields: string[] | null; count: number; file: string; line: number };

const RECORD_COMPONENTS = "RecordSelect|RecordMultiSelect|OptionSelect|OptionMultiSelect|FieldInput|FieldValue|RecordName|RecordForm|RecordTable";
/** How many of an object's fields a component shows when none are named (RecordTable: the first six). */
const SHOWN: Record<string, { list: string; count: number }> = {
  RecordForm: { list: "fields", count: Infinity }, RecordTable: { list: "columns", count: 6 }, FieldInput: { list: "field", count: 0 }, FieldValue: { list: "field", count: 0 },
};
const WRITES = "create|update|archive|restore";

type AreaUse = { area: AppArea; write: boolean; by: string; file: string; line: number; /** The member's projects: reading tasks is enough as well. */ projects?: true };
/** How a module reaches tasks, the calendar and its project's details through the kit: the export, the calls that write, and the ones that read. */
const AREA_USES: { area: AppArea; adapter: string; writes: string; reads: string; hooks: string }[] = [
  { area: "tasks", adapter: "tasks", writes: "create|update", reads: "list|get", hooks: "useTasks" },
  { area: "calendar", adapter: "calendar", writes: "add|addDeadline|update|confirm|remove", reads: "list", hooks: "useCalendar" },
  // An app only reads its project: no call writes (`(?!)` matches nothing).
  { area: "project", adapter: "projects", writes: "(?!)", reads: "current", hooks: "useProject" },
];

/** Where a module uses tasks, the calendar or its project's details. Only a name it takes from the kit counts: a variable of its own called `tasks` is no use. */
function areaUses({ path: file, code, masked, kitImports }: AppModule): AreaUse[] {
  const uses: AreaUse[] = [];
  const takes = (name: string) => kitImports.some((taken) => taken.name === name);
  for (const { area, adapter, writes, reads, hooks } of AREA_USES) {
    if (takes(adapter)) {
      for (const match of masked.matchAll(new RegExp(`(?<![\\w$])${adapter}\\s*\\.\\s*(${writes}|${reads})\\s*\\(`, "g"))) {
        const write = new RegExp(`^(?:${writes})$`).test(match[1] ?? "");
        uses.push({ area, write, by: write ? "changes" : "reads", file, line: lineOf(code, match.index) });
      }
    }
    if (takes(hooks)) {
      for (const match of masked.matchAll(new RegExp(`(?<![\\w$])${hooks}\\s*(?:\\.\\s*call\\s*\\(|\\()`, "g")))
        uses.push({ area, write: false, by: "reads", file, line: lineOf(code, match.index) });
    }
  }
  // The projects' names are in every task and calendar entry: an app that reads either may list them.
  if (takes("projects")) {
    for (const match of masked.matchAll(/(?<![\w$])projects\s*\.\s*list\s*\(/g)) uses.push({ area: "calendar", write: false, by: "lists", file, line: lineOf(code, match.index), projects: true });
  }
  if (takes("useProjects")) {
    for (const match of masked.matchAll(/(?<![\w$])useProjects\s*(?:\.\s*call\s*\(|\()/g)) uses.push({ area: "calendar", write: false, by: "lists", file, line: lineOf(code, match.index), projects: true });
  }
  // ui.openTask reads the task it opens.
  if (takes("ui")) {
    for (const match of masked.matchAll(/(?<![\w$])ui\s*\.\s*openTask\s*\(/g)) uses.push({ area: "tasks", write: false, by: "reads", file, line: lineOf(code, match.index) });
  }
  return uses;
}

const AREA_NAMES: Record<AppArea, string> = { tasks: "tasks", calendar: "the calendar", project: "the project's details" };

/** The Back Office objects and fields a module names with plain strings. */
function recordUses({ path: file, code, masked }: AppModule): { objects: ObjectUse[]; fields: FieldUse[]; shown: ShownUse[] } {
  const objects: ObjectUse[] = [];
  const fields: FieldUse[] = [];
  const shown: ShownUse[] = [];
  // db.table("matters") and db.object("matters"); a table that is written to, directly or through the variable it is kept in.
  for (const match of masked.matchAll(/(?<![\w$])db\s*\.\s*(table|object)\s*\(\s*(?=["'`])/g)) {
    const literal = literalAt(code, match.index + match[0].length);
    if (!literal) continue;
    const variable = /(?:const|let|var)\s+([\w$]+)\s*=\s*(?:[\w$]+\s*\.\s*)*$/.exec(masked.slice(0, match.index))?.[1];
    const write = match[1] === "table" && (
      new RegExp(`^\\s*\\)\\s*\\.\\s*(?:${WRITES})\\s*\\(`).test(masked.slice(literal.end)) ||
      (variable !== undefined && new RegExp(`(?<![.\\w$])${variable.replace(/\$/g, "\\$")}\\s*\\.\\s*(?:${WRITES})\\s*\\(`).test(masked)));
    objects.push({ objectId: literal.value, write, by: write ? `changes records of` : "reads", file, line: lineOf(code, match.index) });
  }
  // useRecords("matters"), which sucrase writes as _appkit.useRecords.call(void 0, "matters").
  for (const match of masked.matchAll(/(?<![\w$])(?:useRecords|useRecord|useObject|useProjectRecords)\s*(?:\.\s*call\s*\(\s*void 0\s*,|\()\s*(?=["'`])/g)) {
    const literal = literalAt(code, match.index + match[0].length);
    if (literal) objects.push({ objectId: literal.value, write: false, by: "reads", file, line: lineOf(code, match.index) });
  }
  // <RecordTable object="matters" …/>, which sucrase writes as jsx(_appkit.RecordTable, { object: "matters", … }).
  for (const match of masked.matchAll(new RegExp(`(?<![\\w$])(${RECORD_COMPONENTS})\\s*,\\s*\\{`, "g"))) {
    const component = match[1] ?? "";
    const props = properties(code, masked, match.index + match[0].length - 1);
    const objectId = literalIn(code, props.get("object"));
    if (!objectId) continue;
    const line = lineOf(code, match.index);
    const creates = props.has("allowCreate") && masked.slice(props.get("allowCreate")?.start, props.get("allowCreate")?.end).trim() !== "false";
    const write = component === "RecordForm" || creates;
    objects.push({ objectId, write, by: component === "RecordForm" ? "saves records of" : creates ? "creates records of" : "reads", file, line });
    const named = [literalIn(code, props.get("field")), ...literalsIn(code, masked, props.get("columns")), ...literalsIn(code, masked, props.get("fields"))];
    for (const fieldId of named) if (fieldId) fields.push({ objectId, fieldId, file, line });
    const shows = SHOWN[component];
    const list = shows && props.get(shows.list);
    // A list that is no literal names fields only at run time.
    if (shows && (!list || /^\s*\[/.test(masked.slice(list.start, list.end)) || shows.list === "field"))
      shown.push({ objectId, component, fields: list ? named.filter((each): each is string => each !== null) : null, count: shows.count, file, line });
  }
  return { objects, fields, shown };
}

/** What cannot work in the app's frame: it has no storage, loads nothing from a URL, and has no network unless app.json sets permissions.internet. */
function sandboxIssues(module: AppModule, internet: boolean): AppIssue[] {
  const issues: AppIssue[] = [];
  const { path: file, code, masked } = module;
  for (const match of masked.matchAll(/(?<![.\w$])(?:(?:window|globalThis|self)\s*\.\s*)?(localStorage|sessionStorage|indexedDB)\b(?!\s*:)|(?<![.\w$])document\s*\.\s*(cookie)\b/g)) {
    const what = match[1] ?? `document.${match[2]}`;
    issues.push(issue("storage_unavailable", `${file} uses ${what}, which the app's frame does not have: the access throws.`, {
      file, line: lineOf(code, match.index),
      hint: "Keep what the user is doing in React state, and everything that must last in Back Office records (db.table(…)).",
    }));
  }
  const network = (what: string, index: number) => issues.push(issue("network_blocked", `${file} uses ${what}. The app has no internet access, so this fails.`, {
    file, line: lineOf(code, index),
    hint: `An app's data comes from Back Office through db and the record hooks. If the app needs another service's data (a public API, for example), set "internet": true under permissions in ${APP_MANIFEST_FILE}; the member sees that in the App Store. A request that needs an API key goes through web.fetch from the kit instead, with the key declared under secrets. Otherwise remove the call.`,
  }));
  if (!internet) {
    for (const match of masked.matchAll(/(?<![.\w$])(?:(?:window|globalThis|self)\s*\.\s*)?(fetch)\s*\(|(?<![.\w$])(XMLHttpRequest|WebSocket|EventSource)\b|(?<![\w$])navigator\s*\.\s*(sendBeacon)\b/g))
      network(match[1] ?? match[2] ?? match[3] ?? "the network", match.index);
  }
  // <img src="https://…"> compiles to { src: "https://…" }; image.src = "https://…" assigns it. Not even an app with internet access loads one.
  for (const match of masked.matchAll(/(?<![\w$])(src|srcSet|poster)\s*(?::|=(?!=))\s*(?=["'`])/g)) {
    const url = literalAt(code, match.index + match[0].length)?.value ?? "";
    if (!/^\s*(?:https?:)?\/\//i.test(url)) continue;
    issues.push(issue("network_blocked", `${file} uses ${url} as ${match[1]}. An app's frame loads images and media only from the app's own files, so this fails.`, {
      file, line: lineOf(code, match.index),
      hint: internet
        ? "Put the file into the app's folder and import it, or embed it as a data: URL. To show an image from another service, request it with fetch and show it as a blob: URL (URL.createObjectURL)."
        : "Put the file into the app's folder and import it, or embed it as a data: URL.",
    }));
  }
  return issues;
}

/** Values packed into one text, where each belongs in a field of its own. */
function packedValueIssues({ path: file, code, masked, kitImports }: AppModule): AppIssue[] {
  // A request to another service sends its body as text: `body: JSON.stringify(…)` in web.fetch packs nothing kept.
  const requests = kitImports.some((taken) => taken.name === "web");
  return [...masked.matchAll(/(?<![.\w$])JSON\s*\.\s*(stringify|parse)\s*\(/g)]
    .filter((match) => !(requests && match[1] === "stringify" && /(?<![\w$])body\s*:\s*$/.test(masked.slice(Math.max(0, match.index - 40), match.index))))
    .map((match) =>
    issue("values_packed", `${file} uses JSON.${match[1]}. If this packs what the user entered into one Back Office field, or reads such a field, the values cannot be searched, filtered, shown or edited in Back Office.`, {
      file, line: lineOf(code, match.index),
      hint: "Declare one field per value in data.objects (number, date, select, currency, relation, …) and save them as separate values. A saved scenario or template is an object with a field per input; a list inside a record is a second object with a relation to its parent, or a textList field.",
    }));
}

function secretUndeclared(file: string, name: string, line: number): AppIssue {
  return issue("secret_undeclared", `${file} uses the secret "${name}", which ${APP_MANIFEST_FILE} does not declare.`, {
    file, line, hint: `Add { "name": "${name}", "description": "…", "hosts": ["…"] } under secrets in ${APP_MANIFEST_FILE}, with the host names the secret is sent to. Secret names are capitals, digits and _.`,
  });
}

function styleIssues(file: string, text: string): AppIssue[] {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  // An @import names its URL itself, with or without url(): one issue for it.
  return [...css.matchAll(/@import\b[^;]*|url\(\s*["']?(?!data:|#)/gi)].map((match) => issue("network_blocked", `${file} loads something with ${match[0].startsWith("@") ? "@import" : "url()"}. An app's styles load nothing from a URL, so this fails.`, {
    file, line: lineOf(css, match.index),
    hint: "Import further .css files from a module (import \"./other.css\") and embed images as data: URLs or inline SVG.",
  }));
}

function modelIssues(manifest: AppManifest, model: BackOfficeModel, fields: readonly FieldUse[], shown: readonly ShownUse[]): AppIssue[] {
  const issues: AppIssue[] = [];
  const declared = new Set(manifest.data.objects.map((object) => object.id));
  const live = model.objects.filter((object) => !object.archived).map((object) => object.id);
  for (const id of appReadableObjects(manifest.permissions)) {
    if (live.includes(id) || declared.has(id)) continue;
    const archived = model.objects.some((object) => object.id === id);
    issues.push(issue("object_unknown", `permissions.backOffice lists "${id}", which ${archived ? "the firm archived" : "is no object of the firm's Back Office"}.`, {
      file: APP_MANIFEST_FILE,
      hint: `The firm's objects are ${quoted(live)}. Use one of these IDs (legalwork_back_office_discover shows their fields), or declare "${id}" under data.objects so LegalWork can offer to add it.`,
    }));
  }
  const additions = appModelAdditions(model, manifest.data.objects);
  issues.push(...additions.conflicts);
  if (additions.conflicts.length) return issues;
  if (additions.objects.length || additions.fields.length) {
    const lacking = [
      ...(additions.objects.length ? [`the object${additions.objects.length > 1 ? "s" : ""} ${quoted(additions.objects)}`] : []),
      ...(additions.fields.length ? [`the field${additions.fields.length > 1 ? "s" : ""} ${quoted(additions.fields.map((field) => `${field.objectId}.${field.fieldId}`))}`] : []),
    ].join(" and ");
    issues.push(issue("data_setup_needed", `The firm's Back Office does not have ${lacking} yet.`, {
      file: APP_MANIFEST_FILE, hint: "Nothing to fix: LegalWork offers to add what is missing when the app is opened. Nothing existing is changed or removed.",
    }));
  }
  for (const use of fields) {
    const object = additions.model.objects.find((each) => each.id === use.objectId);
    if (!object || object.fields.some((field) => field.id === use.fieldId)) continue;
    issues.push(issue("field_unknown", `${use.file} names the field "${use.fieldId}" of "${use.objectId}", which has no such field.`, {
      file: use.file, line: use.line,
      hint: `The fields of "${use.objectId}" are ${quoted(object.fields.map((field) => field.id))}. Use one of these IDs, or declare the field under data.objects in ${APP_MANIFEST_FILE}.`,
    }));
  }
  // A relation shows the related record's name and offers records to pick: both read the target object.
  for (const use of shown) {
    const object = additions.model.objects.find((each) => each.id === use.objectId);
    const relations = (use.fields ? object?.fields.filter((field) => use.fields?.includes(field.id)) : object?.fields.slice(0, use.count)) ?? [];
    for (const field of relations) {
      if (field.type !== "relation" || !field.target || appCanRead(manifest.permissions, field.target)) continue;
      issues.push(issue("relation_unreadable", `${use.file}: ${use.component} shows "${use.objectId}.${field.id}", a relation to "${field.target}", which the app may not read.`, {
        file: use.file, line: use.line,
        hint: `Add "${field.target}" to permissions.backOffice.read in ${APP_MANIFEST_FILE}${use.fields ? "" : `, or name the fields the ${use.component} shows`}.`,
      }));
    }
  }
  return issues;
}

/** SHA-256 over every accepted file, by path: what LegalWork mounts is what was checked. */
export function digestOf(files: readonly AppFile[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort(byPath)) hash.update(`${file.path}\0${file.content.length}\0`).update(file.content);
  return hash.digest("hex");
}

/**
 * A fingerprint of what the folder holds for an app now: the files a check
 * would read, nothing compiled. Null when it is no folder. Equal fingerprints,
 * equal check.
 */
export async function folderFingerprint(folder: string): Promise<string | null> {
  const read = await readFolder(folder);
  return read ? digestOf(read.files) : null;
}

/** Whether a path inside an app folder can change what a check reads: not a hidden file, not under a folder a check leaves out. */
export function appFileMatters(path: string): boolean {
  return path.split(/[\\/]/).every((segment, index, all) => !segment.startsWith(".") && (index === all.length - 1 || !Object.hasOwn(SKIPPED_FOLDERS, segment)));
}

export async function validateAppFolder(folder: string, options: { model: BackOfficeModel | null }): Promise<AppValidation> {
  const read = await readFolder(folder);
  if (!read) {
    return {
      ok: false, manifest: null, files: [], bundle: null, icon: null, iconStyle: "glyph", digest: null,
      issues: [issue("folder_missing", "There is no folder at this path.", {
        hint: `Pass the folder that holds ${APP_MANIFEST_FILE}, relative to the project, for example Apps/my-app.`,
      })],
    };
  }
  const issues = [...read.issues];
  let files = read.files;
  const { manifest, issues: manifestIssues } = readManifest(files);
  issues.push(...manifestIssues);

  const modules: AppModule[] = [];
  const brokenJson = new Map<string, AppIssue[]>();
  for (const file of files) {
    const compiled = compileModule({ path: file.path, text: file.content.toString("utf8") });
    if (compiled.module) modules.push(compiled.module);
    else if (extensionOf(file.path) === ".json") brokenJson.set(file.path, compiled.issues);
    else issues.push(...compiled.issues);
  }

  // A .json file that is no JSON is the app's problem only when something imports it.
  const importable = new Set([...modules.map((module) => module.path), ...brokenJson.keys()]);
  const importedBroken = new Set<string>();
  for (const module of modules) {
    for (const { specifier, line } of module.imports) {
      if (ALLOWED_IMPORTS.includes(specifier)) continue;
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
        issues.push(issue("import_forbidden", `${module.path} imports "${specifier}".`, {
          file: module.path, line,
          hint: `Apps import only "react", "${APP_KIT_MODULE}" and their own files ("./…"). The runtime has no npm packages: use the kit's components and helpers, or write the code in the app.`,
        }));
        continue;
      }
      const target = resolveAppImport(module.path, specifier, importable);
      if (target && brokenJson.has(target)) importedBroken.add(target);
      if (target) continue;
      const other = resolveAppImport(module.path, specifier, new Set(files.map((file) => file.path)));
      issues.push(issue("import_unresolved", `${module.path} imports "${specifier}", which ${other ? "is no module" : "names no file of the app"}.`, {
        file: module.path, line,
        hint: other
          ? `${other} travels with the app but cannot be imported: only code, .json and .css files can. Write an SVG as JSX instead.`
          : `Paths are relative to ${module.path} and must stay inside the app folder. Create the file or correct the path.`,
      }));
    }
    for (const line of module.dynamicImports) {
      issues.push(issue("import_dynamic", `${module.path} loads a module at run time.`, {
        file: module.path, line, hint: "Use a static import at the top of the file: import { thing } from \"./thing\".",
      }));
    }
    for (const { name, line } of module.kitImports) {
      if (APP_KIT_EXPORTS.includes(name)) continue;
      const near = nearestKitExports(name);
      issues.push(issue("kit_export_unknown", `${module.path} takes "${name}" from ${APP_KIT_MODULE}, which has no such export.`, {
        file: module.path, line,
        hint: name === "default"
          ? `The kit has named exports only: import { Page, Button } from "${APP_KIT_MODULE}".`
          : `${near.length ? `Did you mean ${near.join(", ")}? ` : ""}${REFERENCE.replace("the full reference", "every export with its signature")}`,
      }));
    }
    issues.push(...(module.kind === "code" ? [...sandboxIssues(module, manifest?.permissions.internet ?? false), ...packedValueIssues(module)] : []));
  }
  for (const file of files) if (extensionOf(file.path) === ".css") issues.push(...styleIssues(file.path, file.content.toString("utf8")));
  for (const [path, problems] of brokenJson) {
    if (importedBroken.has(path)) issues.push(...problems);
    else if (path !== APP_MANIFEST_FILE) {
      issues.push(issue("file_ignored", `${path} is not valid JSON and was left out.`, { file: path, hint: "Nothing imports it. Delete it, or make it plain JSON if the app needs it." }));
      files = files.filter((file) => file.path !== path);
    }
  }

  let icon: string | null = null;
  let iconStyle: AppIconStyle = "glyph";
  if (manifest) {
    const entry = modules.find((module) => module.path === manifest.entry && module.kind === "code");
    if (!entry && !(files.some((file) => file.path === manifest.entry) && APP_CODE_EXTENSIONS.some((extension) => manifest.entry.endsWith(extension)))) {
      issues.push(issue("entry_missing", `The entry ${manifest.entry} is ${files.some((file) => file.path === manifest.entry) ? "no code file" : "not in the folder"}.`, {
        file: APP_MANIFEST_FILE, hint: `Create ${manifest.entry} with the app's root component as its default export, or point "entry" in ${APP_MANIFEST_FILE} at the module that has it.`,
      }));
    } else if (entry && !/(?<![\w$])exports\s*\.\s*default\s*=/.test(entry.masked) && !/_createNamedExportFrom\(\s*[\w$]+\s*,\s*'default'/.test(entry.code)) {
      issues.push(issue("entry_default_export", `${entry.path} has no default export.`, {
        file: entry.path, hint: "Export the app's root React component as default: export default function App() { return <Page title=\"…\">…</Page>; }",
      }));
    }
    const iconFile = files.find((file) => file.path === manifest.icon);
    if (iconFile) {
      const checked = checkIcon(iconFile.path, iconFile.content);
      icon = checked.icon;
      iconStyle = checked.iconStyle;
      issues.push(...checked.issues);
    } else {
      issues.push(issue("icon_missing", `The icon ${manifest.icon} is not in the folder.`, {
        file: APP_MANIFEST_FILE, hint: `Create ${manifest.icon}: a square SVG with a viewBox. LegalWork shows it in the App library, on the app's tab and in the sidebar. The legalwork-app-icon skill shows how to design one.`,
      }));
    }

    const uses = modules.filter((module) => module.kind === "code").map(recordUses);
    for (const use of uses.flatMap((each) => each.objects)) {
      if (use.write ? appCanWrite(manifest.permissions, use.objectId) : appCanRead(manifest.permissions, use.objectId)) continue;
      issues.push(issue("scope_undeclared", `${use.file} ${use.by} "${use.objectId}", but ${APP_MANIFEST_FILE} does not ${use.write ? "allow the app to write it" : "list it"}.`, {
        file: use.file, line: use.line,
        hint: use.write
          ? `Add "${use.objectId}" to permissions.backOffice.write in ${APP_MANIFEST_FILE}.`
          : `Add "${use.objectId}" to permissions.backOffice.read in ${APP_MANIFEST_FILE} (or to .write if the app also changes its records).`,
      }));
    }
    for (const use of modules.filter((module) => module.kind === "code").flatMap(areaUses)) {
      if (appMay(manifest.permissions, use.area, use.write ? "write" : "read")) continue;
      if (use.projects) {
        if (appMay(manifest.permissions, "tasks", "read")) continue;
        issues.push(issue("scope_undeclared", `${use.file} lists the member's projects, but ${APP_MANIFEST_FILE} asks for neither the calendar nor tasks.`, {
          file: use.file, line: use.line,
          hint: `Set "calendar" (or "tasks") to "read" or "write" under permissions in ${APP_MANIFEST_FILE}, whichever the app uses the projects for.`,
        }));
        continue;
      }
      const them = use.area === "tasks" ? "them" : "it";
      issues.push(issue("scope_undeclared", `${use.file} ${use.by} ${AREA_NAMES[use.area]}, but ${APP_MANIFEST_FILE} does not ${use.write ? `allow the app to change ${them}` : `ask for ${them}`}.`, {
        file: use.file, line: use.line,
        hint: use.write
          ? `Set "${use.area}": "write" under permissions in ${APP_MANIFEST_FILE}.`
          : `Set "${use.area}": "read" under permissions in ${APP_MANIFEST_FILE}${use.area === "project" ? "" : ` (or "write" if the app also changes ${them})`}.`,
      }));
    }
    const declared = new Set(manifest.secrets.map((secret) => secret.name));
    for (const module of modules.filter((each) => each.kind === "code")) {
      // Only the kit's secret(): a function of the app's own of that name is none of LegalWork's business.
      const kit = module.kitImports.some((taken) => taken.name === "secret");
      // Compiled, the call reads `_appkit.secret.call(void 0, "NAME")`.
      for (const match of kit ? module.masked.matchAll(/(?<![\w$])secret\s*(?:\.\s*call\s*\(\s*void\s+0\s*,|\()\s*(?=["'`])/g) : []) {
        const name = literalAt(module.code, match.index + match[0].length)?.value;
        if (name !== undefined && !declared.has(name)) issues.push(secretUndeclared(module.path, name, lineOf(module.code, match.index)));
      }
      for (const name of appSecretNames(module.code)) {
        if (!declared.has(name)) issues.push(secretUndeclared(module.path, name, lineOf(module.code, module.code.indexOf(appSecretPlaceholder(name)))));
      }
    }
    if (options.model) issues.push(...modelIssues(manifest, options.model, uses.flatMap((each) => each.fields), uses.flatMap((each) => each.shown)));
    else {
      issues.push(issue("model_unavailable", "Back Office could not be read, so the app's objects and fields were not checked against the firm's model.", {
        hint: "Nothing to fix in the app. Check its object and field IDs against legalwork_back_office_discover.",
      }));
    }
  }

  const seen = new Set<string>();
  const unique = issues.filter((each) => {
    const key = JSON.stringify([each.code, each.file, each.line, each.message]);
    return !seen.has(key) && Boolean(seen.add(key));
  });
  const sorted = [...unique.filter((each) => each.severity === "error"), ...unique.filter((each) => each.severity === "warning")];
  const bundle = bundleModules(modules.filter((module) => files.some((file) => file.path === module.path)));
  const digest = digestOf(files);
  if (manifest && icon !== null && !sorted.some((each) => each.severity === "error"))
    return { ok: true, manifest, files, bundle, icon, iconStyle, digest, issues: sorted };
  return { ok: false, manifest, files, bundle: null, icon, iconStyle, digest, issues: sorted };
}
