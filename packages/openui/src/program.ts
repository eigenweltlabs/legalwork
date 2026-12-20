import { parseExpression, split, tokenize, type ASTNode } from "@openuidev/lang-core";
import { isLocalOpenUIProgram, schemas } from "./catalog.js";

// 0.4.1 skipped these calls when looking for the first component. An unknown
// component must still fail validation, never select an unrelated later panel.
const legacyNonComponents = new Set([
  "Query", "Mutation", "Action", "Run", "ToAssistant", "OpenUrl", "Set", "Reset", "Each",
  "Count", "First", "Last", "Sum", "Avg", "Min", "Max", "Sort", "Filter", "Round", "Abs", "Floor", "Ceil",
]);

// 0.4.1 accepted @Text(...) as Text(...). In 1.x @ denotes a function.
// Consume quoted spans (including unfinished streams) and comments verbatim.
const quotedOrCommentOrCall = /"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|(?:#|\/\/)[^\n]*|@([A-Z]\w*)(?=[ \t\r]*\()/g;

/**
 * Adapt legalwork-1 programs on use, including previews, historical embeds and
 * files synced after installation. Never change the source used for revisions,
 * save receipts or sharing a file with an older client.
 *
 * 0.4.1 used the first component when root was absent. 1.x needs an explicit
 * entry. Use the language's tokenizer so comments, strings and nested calls
 * cannot supply a fake entry. Map retains first position and last definition.
 */
export function dashboardProgram(program: string): string | null {
  if (!isLocalOpenUIProgram(program)) return null;
  const source = program.includes("@") ? program.replace(quotedOrCommentOrCall, (match, name?: string) =>
    name && (name === "Query" || Object.hasOwn(schemas, name)) ? name : match) : program;
  if (/^\s*root\s*=/.test(source)) return source;
  const statements = split(tokenize(source));
  if (statements.some(statement => statement.id === "root")) return source;
  const definitions = new Map(statements.map(statement => [statement.id, statement.tokens]));
  for (const [id, tokens] of definitions) {
    if (id.startsWith("$")) continue;
    let expression: ASTNode;
    try {
      expression = parseExpression(tokens);
    } catch {
      // Let the renderer and validator report an unparseable expression.
      return source;
    }
    if (expression.k === "Comp" && !legacyNonComponents.has(expression.name)) {
      return `root = ${id}\n${source}`;
    }
  }
  return source;
}
