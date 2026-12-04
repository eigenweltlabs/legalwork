import { compileFunction } from "node:vm";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { transform, type Transform } from "sucrase";

import { issue } from "./issues.js";
import { APP_KIT_MODULE, APP_MODULES_GLOBAL, type AppIssue } from "./schema.js";

/**
 * Compiles an app's files into the one script its frame runs: a sequence of
 *   __legalworkApp.define(path, function (require, module, exports) { CommonJS })
 *   __legalworkApp.json(path, value)
 *   __legalworkApp.style(path, css)
 * and says what each module imports, so the registry can check it. Sucrase
 * keeps every statement on its line: a line in the compiled module is the
 * same line in the source.
 */

export type AppSource = { path: string; text: string };
export type AppModule = {
  path: string;
  kind: "code" | "json" | "style";
  /** The module as a statement of the bundle. */
  output: string;
  /** A code module's CommonJS body, and the same text with comments and the contents of literals blanked. */
  code: string;
  masked: string;
  /** Every module it requires, by the line that does. */
  imports: { specifier: string; line: number }[];
  /** The names it takes from @legalwork/app-kit. */
  kitImports: { name: string; line: number }[];
  /** Lines with an import() expression or a require() of something that is no plain string. */
  dynamicImports: number[];
};

const TRANSFORMS: Record<string, Transform[]> = {
  // No JSX in .ts: `<T>(value: T) => …` must stay a generic.
  ".tsx": ["typescript", "jsx", "imports"],
  ".ts": ["typescript", "imports"],
  ".jsx": ["jsx", "imports"],
  ".js": ["jsx", "imports"],
};

const REGEX_MAY_FOLLOW = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "instanceof", "yield", "await"]);

export function lineOf(text: string, index: number): number {
  let line = 1;
  for (let at = text.indexOf("\n"); at !== -1 && at < index; at = text.indexOf("\n", at + 1)) line++;
  return line;
}

/**
 * JavaScript with comment text and the contents of string, template and regex
 * literals replaced by spaces: same length and lines, quotes kept. What a scan
 * finds in it is code, never prose. For compiled modules (no JSX, no types).
 */
export function maskCode(code: string): string {
  const out = code.split("");
  const blank = (from: number, to: number) => {
    for (let at = from; at < to; at++) if (out[at] !== "\n") out[at] = " ";
  };
  /** Blanks template text from `from` up to its closing backtick or the next `${`. */
  const templateText = (from: number) => {
    let at = from;
    while (at < code.length && code[at] !== "`" && !(code[at] === "$" && code[at + 1] === "{")) at += code[at] === "\\" ? 2 : 1;
    at = Math.min(at, code.length);
    blank(from, at);
    return code[at] === "`" ? { next: at + 1, open: false } : { next: at + 2, open: at < code.length };
  };
  /** Brace depths at which an open template's `${ … }` ends. */
  const templates: number[] = [];
  let depth = 0;
  let previous = "";
  let at = 0;
  const template = (from: number) => {
    const text = templateText(from);
    if (text.open) templates.push(depth++);
    previous = text.open ? "{" : "`";
    at = text.next;
  };
  while (at < code.length) {
    const char = code[at] ?? "";
    if (/\s/.test(char)) at++;
    else if (char === "/" && code[at + 1] === "/") {
      const end = code.indexOf("\n", at);
      blank(at, end === -1 ? code.length : end);
      at = end === -1 ? code.length : end;
    } else if (char === "/" && code[at + 1] === "*") {
      const end = code.indexOf("*/", at + 2);
      blank(at, end === -1 ? code.length : end + 2);
      at = end === -1 ? code.length : end + 2;
    } else if (char === '"' || char === "'") {
      let end = at + 1;
      while (end < code.length && code[end] !== char && code[end] !== "\n") end += code[end] === "\\" ? 2 : 1;
      blank(at + 1, Math.min(end, code.length));
      previous = char;
      at = end + 1;
    } else if (char === "`") template(at + 1);
    else if (char === "}" && templates.length && templates[templates.length - 1] === depth - 1) {
      templates.pop();
      depth--;
      template(at + 1);
    } else if (char === "/" && (previous === "" || "(,=:[!&|?{};+-*%<>~^".includes(previous) || REGEX_MAY_FOLLOW.has(previous))) {
      let end = at + 1;
      let inClass = false;
      while (end < code.length && code[end] !== "\n" && (inClass || code[end] !== "/")) {
        if (code[end] === "\\") end++;
        else if (code[end] === "[") inClass = true;
        else if (code[end] === "]") inClass = false;
        end++;
      }
      // No closing slash on the line: a division after all.
      if (code[end] === "/") blank(at + 1, end);
      previous = code[end] === "/" ? ")" : "/";
      at = code[end] === "/" ? end + 1 : at + 1;
    } else if (/[\w$]/.test(char)) {
      let end = at + 1;
      while (end < code.length && /[\w$]/.test(code[end] ?? "")) end++;
      previous = code.slice(at, end);
      at = end;
    } else {
      if (char === "{") depth++;
      if (char === "}") depth--;
      previous = char;
      at++;
    }
  }
  return out.join("");
}

/** The plain string literal that starts at `index` (no escapes, no substitutions), or null. */
export function literalAt(code: string, index: number): { value: string; end: number } | null {
  const quote = code[index];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  const end = code.indexOf(quote, index + 1);
  if (end === -1) return null;
  const value = code.slice(index + 1, end);
  return /[\\\n]/.test(value) || (quote === "`" && value.includes("${")) ? null : { value, end: end + 1 };
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const PARAMETERS = ["require", "module", "exports"];
const positive = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined);

/** Where sucrase stopped: error.loc.line. */
const sucraseLine = (error: unknown) => {
  const loc: unknown = error instanceof Error ? Reflect.get(error, "loc") : null;
  return positive(loc && typeof loc === "object" ? Reflect.get(loc, "line") : null);
};

/**
 * Where the compiled module does not parse. Bun names it in the stack, under
 * the Function constructor's two-line header; Node only through its vm, whose
 * stack opens with "<file>:<line>".
 */
function parseLine(path: string, code: string, error: unknown): number | undefined {
  const bun = /at <parse> \(:(\d+)\)/.exec(error instanceof Error ? (error.stack ?? "") : "");
  if (bun) return positive(Number(bun[1]) - 2);
  try {
    compileFunction(code, PARAMETERS, { filename: path });
  } catch (located) {
    return positive(Number(/^[^\n]*:(\d+)\n/.exec(located instanceof Error ? (located.stack ?? "") : "")?.[1]));
  }
  return undefined;
}

function compileError(path: string, error: unknown, line: number | undefined): AppIssue {
  const message = (error instanceof Error ? error.message : String(error)).replace(/^Error transforming [^:]*: /, "");
  return issue("compile_error", `${path} does not compile: ${message}`, {
    file: path, line, hint: "Fix the syntax at this line. Every file is compiled on its own into a CommonJS module, so there is no top-level await and no import.meta.",
  });
}

function kitNames(code: string, masked: string): AppModule["kitImports"] {
  const names = new Map<string, number>();
  const add = (name: string, index: number) => {
    if (!names.has(name)) names.set(name, lineOf(code, index));
  };
  // var _appkit = require('@legalwork/app-kit'); var kit = _interopRequireWildcard(_appkit);
  const modules = new Set<string>();
  for (const match of masked.matchAll(/\b(?:var|const|let)\s+([\w$]+)\s*=\s*require\s*\(\s*(?=["'`])/g))
    if (literalAt(code, match.index + match[0].length)?.value === APP_KIT_MODULE && match[1]) modules.add(match[1]);
  for (const match of masked.matchAll(/\b(?:var|const|let)\s+([\w$]+)\s*=\s*_interopRequireWildcard\(\s*([\w$]+)\s*\)/g))
    if (modules.has(match[2] ?? "") && match[1]) modules.add(match[1]);
  for (const match of masked.matchAll(/_interopRequireDefault\(\s*([\w$]+)\s*\)/g))
    if (modules.has(match[1] ?? "")) add("default", match.index);
  // export { Button } from "@legalwork/app-kit" becomes _createNamedExportFrom(_appkit, 'Button', 'Button').
  for (const match of masked.matchAll(/_createNamedExportFrom\(\s*([\w$]+)\s*,\s*(?=["'`])/g)) {
    if (!modules.has(match[1] ?? "")) continue;
    const local = literalAt(code, match.index + match[0].length);
    const imported = local && literalAt(code, local.end + (/^\s*,\s*/.exec(code.slice(local.end))?.[0].length ?? 0));
    if (imported) add(imported.value, match.index);
  }
  for (const module of modules)
    for (const match of masked.matchAll(new RegExp(`(?<![.\\w$])${escaped(module)}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, "g")))
      if (match[1]) add(match[1], match.index);
  return [...names].map(([name, line]) => ({ name, line }));
}

function compileCode(path: string, text: string, transforms: Transform[]): { module: AppModule | null; issues: AppIssue[] } {
  let code: string;
  try {
    code = transform(text, { transforms, jsxRuntime: "automatic", production: true, preserveDynamicImport: true, filePath: path }).code;
  } catch (error) {
    return { module: null, issues: [compileError(path, error, sucraseLine(error))] };
  }
  try {
    // Parsed as the frame wraps it, never run: what it would refuse (a top-level await, import.meta) is refused here.
    new Function(...PARAMETERS, code);
  } catch (error) {
    return { module: null, issues: [compileError(path, error, parseLine(path, code, error))] };
  }
  const masked = maskCode(code);
  const imports: AppModule["imports"] = [];
  const dynamicImports: number[] = [];
  for (const match of masked.matchAll(/(?<![.\w$])require\s*\(\s*/g)) {
    const literal = literalAt(code, match.index + match[0].length);
    if (literal) imports.push({ specifier: literal.value, line: lineOf(code, match.index) });
    else dynamicImports.push(lineOf(code, match.index));
  }
  for (const match of masked.matchAll(/(?<![.\w$])import\s*\(/g)) dynamicImports.push(lineOf(code, match.index));
  return {
    module: {
      path, kind: "code", code, masked, imports, dynamicImports, kitImports: kitNames(code, masked),
      output: `${APP_MODULES_GLOBAL}.define(${JSON.stringify(path)}, function (require, module, exports) {${code}\n});`,
    },
    issues: [],
  };
}

const asset = (path: string, kind: "json" | "style", output: string): AppModule =>
  ({ path, kind, output, code: "", masked: "", imports: [], kitImports: [], dynamicImports: [] });

/** One file as a module of the bundle; null for a file that is none (Markdown, SVG) or does not compile. */
export function compileModule(file: AppSource): { module: AppModule | null; issues: AppIssue[] } {
  const extension = /\.[^./]+$/.exec(file.path)?.[0] ?? "";
  const transforms = TRANSFORMS[extension];
  if (transforms) return compileCode(file.path, file.text, transforms);
  if (extension === ".css")
    return { module: asset(file.path, "style", `${APP_MODULES_GLOBAL}.style(${JSON.stringify(file.path)}, ${JSON.stringify(file.text)});`), issues: [] };
  if (extension !== ".json") return { module: null, issues: [] };
  const errors: ParseError[] = [];
  const text = file.text.replace(/^﻿/, "");
  const value: unknown = parse(text, errors, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false });
  const first = errors[0];
  if (first || value === undefined) {
    return {
      module: null,
      issues: [issue("compile_error", `${file.path} is not valid JSON${first ? `: ${printParseErrorCode(first.error)}` : ""}.`, {
        file: file.path, line: first ? lineOf(text, first.offset) : undefined,
        hint: "A .json file must be plain JSON: double-quoted keys, no comments, no trailing commas.",
      })],
    };
  }
  return { module: asset(file.path, "json", `${APP_MODULES_GLOBAL}.json(${JSON.stringify(file.path)}, ${JSON.stringify(value)});`), issues: [] };
}

/** The script a frame runs: every module, in the order of their paths. */
export function bundleModules(modules: readonly AppModule[]): string {
  return [...modules].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)).map((module) => module.output).join("\n");
}
