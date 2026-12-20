import { parseExpression, split, tokenize, type ASTNode } from "@openuidev/lang-core";
import { isLocalOpenUIProgram, schemas } from "./catalog.js";

// The v1 JSON envelope is strict even on old clients. A language comment keeps
// the version with the program, including through copies and historic embeds.
export const DASHBOARD_PROGRAM_HEADER = "# legalwork-openui:1\n";

// 0.4.1 skipped these calls when looking for the first component. An unknown
// component must still fail validation, never select an unrelated later panel.
const legacyNonComponents = new Set([
  "Query", "Mutation", "Action", "Run", "ToAssistant", "OpenUrl", "Set", "Reset", "Each",
  "Count", "First", "Last", "Sum", "Avg", "Min", "Max", "Sort", "Filter", "Round", "Abs", "Floor", "Ceil",
]);

// 0.4.1 accepted @Text(...) as Text(...). In 1.x @ denotes a function.
// Consume quoted spans (including unfinished streams) and comments verbatim.
const quotedOrCommentOrCall = /"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|(?:#|\/\/)[^\n]*|@([A-Z]\w*)(?=[ \t\r]*\()/g;

// Early saves passed one component directly to Stack or Card. Delimiters in
// strings and comments cannot end a parameter. Only wrap a whole component
// call or a reference to one, leaving arrays, @Each and scalars untouched.
function bracketChildren(source: string, components: Set<string>) {
  const tokens = /"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|(?:#|\/\/)[^\n]*|(?:([@$]?\w+)\s*)?\(|[@$]?\w+|\S/g;
  const stack: { untilChild: number; seen?: boolean; start?: number }[] = [];
  const insertions = new Map<number, string>();
  let end = 0;
  for (const match of source.matchAll(tokens)) {
    const [token, call] = match;
    if (token.startsWith("#") || token.startsWith("//")) continue;
    const frame = stack.at(-1);
    const closes = token === ")" || token === "]" || token === "}";
    if (frame && (token === "," || closes)) {
      if (frame.start !== undefined) {
        insertions.set(frame.start, "[");
        insertions.set(end, "]");
      }
      frame.start = undefined;
      frame.untilChild--;
      if (closes) stack.pop();
    } else {
      const grouping = token === "(" && frame?.untilChild === 0 && !frame.seen;
      if (frame?.untilChild === 0) {
        const single = call ? Object.hasOwn(schemas, call) : components.has(token);
        frame.start = !frame.seen && single ? match.index : undefined;
        frame.seen = true;
      }
      if (token.endsWith("(") || token === "[" || token === "{")
        stack.push({ untilChild: call === "Stack" || grouping ? 0 : call === "Card" ? 1 : -1 });
    }
    end = match.index + token.length;
  }
  if (!insertions.size) return source;
  let output = "", offset = 0;
  for (const [index, bracket] of [...insertions].sort(([a], [b]) => a - b)) {
    output += source.slice(offset, index) + bracket;
    offset = index;
  }
  return output + source.slice(offset);
}

/** Current files go directly to the renderer. Only unversioned inputs need
 * the importer, including chat, history, read-only files and partial streams. */
export function dashboardProgram(program: string, allowLegacyLayout = true): string | null {
  if (program.startsWith(DASHBOARD_PROGRAM_HEADER)) {
    const body = program.slice(DASHBOARD_PROGRAM_HEADER.length);
    return program.length <= 100_000 && isLocalOpenUIProgram(body) ? body : null;
  }
  if (/^\s*# legalwork-openui:/.test(program) || !isLocalOpenUIProgram(program)) return null;
  const source = program.includes("@") ? program.replace(quotedOrCommentOrCall, (match, name?: string) =>
    name && (name === "Query" || Object.hasOwn(schemas, name)) ? name : match) : program;
  const layouts = allowLegacyLayout && /\b(?:Stack|Card)\s*\(/.test(source);
  if (!layouts && /^\s*root\s*=/.test(source)) return source;

  // 0.4.1 used the first component when root was absent. Resolve statements
  // with the language parser. Map retains first position and last definition.
  const definitions = new Map(split(tokenize(source)).map(statement => [statement.id, statement.tokens]));
  const components = new Set<string>();
  const aliases = new Map<string, string[]>();
  for (const [id, tokens] of definitions) {
    if (id.startsWith("$")) continue;
    let expression: ASTNode;
    try { expression = parseExpression(tokens); }
    catch { return source; } // Let the validator report an unfinished expression.
    if (expression.k === "Comp" && !legacyNonComponents.has(expression.name)) components.add(id);
    if (expression.k === "Ref") {
      const names = aliases.get(expression.n) ?? [];
      names.push(id);
      aliases.set(expression.n, names);
    }
  }
  const first = components.values().next().value;
  // Only actual components can supply an implicit root. Expand references
  // afterwards. Set iteration visits each reachable alias once, even in cycles.
  for (const id of components) for (const alias of aliases.get(id) ?? []) components.add(alias);
  const body = layouts ? bracketChildren(source, components) : source;
  return first && !definitions.has("root") ? "root = " + first + "\n" + body : body;
}

/** Callers validate the complete marked program before writing it. */
export function storedDashboardProgram(program: string, allowLegacyLayout: boolean): string | null {
  const source = dashboardProgram(program, allowLegacyLayout);
  return source === null ? null : DASHBOARD_PROGRAM_HEADER + source;
}
