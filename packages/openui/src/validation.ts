import { createLibrary, createStreamingParser, defineComponent, enrichErrors, isElementNode, type OpenUIError, type ParseResult } from "@openuidev/lang-core";
import { readableLayouts, schemas } from "./catalog.js";
import { dashboardProgram } from "./program.js";

// Server and bundled agent tools must stay offline even if the host opts in.
process.env.OPENUI_TELEMETRY_DISABLED = "1";

function validationSchema(layouts?: typeof readableLayouts) {
  return createLibrary({
    components: Object.entries({ ...schemas, ...layouts }).map(([name, props]) =>
      defineComponent({ name, props, description: "", component: null })
    ),
  }).toJSONSchema();
}
const schema = validationSchema();
let savedSchema: typeof schema | undefined;
const names = Object.keys(schemas);

// The parser defers type checks on unions. A legacy single child must be an
// actual component, never a scalar or plain object accepted by the union.
function readableLayout(node: unknown): boolean {
  if (!isElementNode(node) || !Object.hasOwn(readableLayouts, node.typeName)) return true;
  const { children } = node.props;
  // Sibling expressions such as Stack(@Each(...)) produce their array at runtime.
  if (node.hasDynamicProps && children && typeof children === "object" && "k" in children) return true;
  return Array.isArray(children) ? children.every(readableLayout) : isElementNode(children) && readableLayout(children);
}

export function dashboardComponentSchemas(component?: string) {
  const entries = Object.entries(schemas).filter(([name]) => component === undefined || name === component);
  return Object.fromEntries(entries.map(([name, props]) => [
    name, { ...schema.$defs?.[name], parameterOrder: Object.keys(props.shape) },
  ]));
}

/** Use the renderer's parser on the complete program before resolving any queries or writing a file. */
export function dashboardProgramErrors(program: string, bindings: string[], allowLegacyLayout = false): OpenUIError[] {
  const issue = (message: string): OpenUIError => ({ source: "parser", code: "parse-failed", message });
  const source = dashboardProgram(program);
  if (source === null) return [issue("Use the bundled OpenUI language without scripts or hosted response bundles.")];
  // Match Renderer on a finished stream. Parser state belongs to this input only.
  let result: ParseResult;
  try {
    result = createStreamingParser(schema).set(source, true);
    if (allowLegacyLayout && result.meta.errors.some(error => error.path === "/children" && error.code === "type-mismatch")) {
      const saved = createStreamingParser(savedSchema ??= validationSchema(readableLayouts)).set(source, true);
      if (saved.root && !saved.meta.errors.length && readableLayout(saved.root)) result = saved;
    }
  } catch {
    return [issue("The dashboard could not be parsed. Simplify deeply nested expressions and check the syntax.")];
  }
  const errors = enrichErrors(result.meta.errors, schema, names);
  for (const error of errors) {
    if (error.path === "/children" && (error.component === "Card" || error.component === "Stack")) {
      error.hint = "Wrap children in square brackets, including a single chart or table.";
    }
  }
  if (result.meta.incomplete) errors.push(issue("Complete the unfinished OpenUI expression."));
  if (!result.root && result.rootExpression?.k !== "Ternary" && !errors.length) errors.push(issue("Assign a dashboard component to root."));
  if (result.meta.unresolved.length) errors.push(issue("Define these referenced statements: " + result.meta.unresolved.join(", ")));
  for (const query of result.queryStatements) {
    const name = query.argsAST?.k === "Obj" ? query.argsAST.entries.find(([key]) => key === "name")?.[1] : undefined;
    if (query.toolAST?.k !== "Str" || !["data", "wiki_query"].includes(query.toolAST.v)) {
      errors.push({ ...issue("Read a named binding with Query(\"data\", {name:\"binding\"})."), statementId: query.statementId });
    } else if (name?.k === "Str" && !bindings.includes(name.v)) {
      errors.push({ ...issue(`Unknown data binding "${name.v}". Supply it in queries or datasets.`), statementId: query.statementId });
    }
  }
  return errors;
}
