import { expect, test } from "bun:test";
import { dependencies } from "../package.json";
import { OPENUI_CATALOG, isLocalOpenUIProgram, schemas } from "./catalog";
import { dashboardProgram, storedDashboardProgram } from "./program";
import { dashboardComponentSchemas, dashboardProgramErrors } from "./validation";

test("the 1.x catalog describes the validator's positional contract for every component", () => {
  const rules = OPENUI_CATALOG.rules.join("\n");
  const version = dependencies["@openuidev/lang-core"];
  expect(version).toMatch(/^1\.\d+\.\d+$/);
  expect(dependencies["@openuidev/react-lang"]).toBe(version);
  expect(rules).toContain(`OpenUI Lang ${version.split(".")[0]}.x`);
  expect(rules).toContain("Named arguments are unsupported");
  expect(rules).toContain("no action props");
  const descriptors = dashboardComponentSchemas();
  expect(Object.keys(OPENUI_CATALOG.components).sort()).toEqual(Object.keys(descriptors).sort());
  for (const [component, schema] of Object.entries(schemas)) {
    expect(descriptors[component].parameterOrder).toEqual(Object.keys(schema.shape));
  }
  for (const value of ['Text(text="Hello")', 'Text(text:"Hello")', 'Stack([Text("One")], columns=2)']) {
    expect(dashboardProgramErrors("root = " + value, [])).not.toEqual([]);
  }
});

test("adapting a program twice preserves its content, literals, comments and host bindings", () => {
  const input = `# @Heading("ignore")
work = @Query("wiki_query", {name:"records"})
page = @Stack([@Text("Print @Text(1)"), @Metric("Total", @Count(work.rows))]) // @Badge(1)`;
  const adapted = dashboardProgram(input);
  if (!adapted) throw new Error("Missing adapted program");
  expect(adapted).toBe(`root = page
# @Heading("ignore")
work = Query("wiki_query", {name:"records"})
page = Stack([Text("Print @Text(1)"), Metric("Total", @Count(work.rows))]) // @Badge(1)`);
  expect(dashboardProgram(adapted)).toBe(adapted);
  expect(dashboardProgramErrors(input, ["records"])).toEqual([]);
  expect(dashboardProgramErrors(input, [])[0]?.message).toContain("records");
  expect(dashboardProgram('root = @Text("Typing @Text(')).toBe('root = Text("Typing @Text(');
  expect(dashboardProgram('root = Text("ready")\ncmd = Action([@ToAssistant("Follow up")])'))
    .toBe('root = Text("ready")\ncmd = Action([@ToAssistant("Follow up")])');
});

test("script sections, framed responses, mutations and unknown tool names stay unavailable", () => {
  for (const program of [
    ']]>openui:content?name=View\nroot = Text("Hi")\n]]>openui:end',
    'root = Text("Hi")]]>openui:scripts{"count":0}\n[]',
    'root = Text("Hi")\r\n]]>openui:scripts\r\n[]',
    'root = Text("Hi")\nwrite = Mutation("data", {})',
    'root = Text("Hi")\nwrite = @Mutation("data", {})',
    'root = Text("Hi")\ncode = Script("example")',
  ]) {
    expect(isLocalOpenUIProgram(program)).toBe(false);
    expect(dashboardProgram(program)).toBeNull();
    expect(dashboardProgramErrors(program, [])).not.toEqual([]);
  }
  expect(dashboardProgramErrors('data = @Query("remote", {name:"rows"})\nroot = Text("Hello")', ["rows"]))
    .toMatchObject([{ statementId: "data", code: "parse-failed" }]);
  const query = 'tool = "data"\nbinding = "rows"\nq = Query(tool, {name:binding})\nroot = Table(q.rows,[])';
  expect(dashboardProgramErrors(query, ["rows"])).toEqual([]);
  expect(dashboardProgramErrors(query, [])[0]?.message).toContain("rows");
  expect(dashboardProgramErrors(query.replace('"data"', '"remote"'), ["rows"])[0]?.statementId).toBe("q");
});

test("a conditional entry can select a component, while a list or arithmetic cannot serve as root", () => {
  expect(dashboardProgramErrors('$open = true\nroot = $open ? Text("Current") : Text("Former")', [])).toEqual([]);
  for (const expression of ['@Each([1,2], x, Metric("X",x))', 'Text("Value") + 2']) {
    expect(dashboardProgramErrors("root = " + expression, [])).not.toEqual([]);
  }
});

test("saving a legacy card beside a loop preserves the loop and still checks the card's contents", () => {
  const program = 'root = Stack([Card("One", entry), Stack(@Each(["A","B"], x, Text(x)))])\nentry = Text("Hello")';
  expect(dashboardProgramErrors(program, [])[0]?.hint).toContain("square brackets");
  expect(dashboardProgramErrors(program, [], true)).toEqual([]);
  expect(dashboardProgramErrors(program.replace('Text("Hello")', "42"), [], true)).not.toEqual([]);
});

test("the file migration upgrades nested single children, never quoted code, comments or arrays", () => {
  const legacy = [
    '# @Card("untouched", Text("example"))',
    'rows = @Query("data", {name:"records"})',
    'page = @Stack(@Card("Stack(Text(1))", entry, "Notes"), 2)',
    'entry = Stack([Card("One", Text("Hello, )")), Stack(@Each(["A","B"], x, Text(x)))])',
    'more = Card("Note", // this, stays )',
    '  Stack(Text("Nested")))',
  ].join("\n");
  const current = [
    '# legalwork-openui:1',
    'root = page',
    '# @Card("untouched", Text("example"))',
    'rows = Query("data", {name:"records"})',
    'page = Stack([Card("Stack(Text(1))", [entry], "Notes")], 2)',
    'entry = Stack([Card("One", [Text("Hello, )")]), Stack(@Each(["A","B"], x, Text(x)))])',
    'more = Card("Note", // this, stays )',
    '  [Stack([Text("Nested")])])',
  ].join("\n");
  expect(storedDashboardProgram(legacy, true)).toEqual(current);
  expect(storedDashboardProgram(current, true)).toEqual(current);
  expect(dashboardProgramErrors(current, ["records"])).toEqual([]);
  expect(dashboardProgram(current)).toBe(dashboardProgram(legacy));
  expect(dashboardProgramErrors('root = Stack(Text("Authoring"))', [])).not.toEqual([]);
  expect(dashboardProgramErrors('# legalwork-openui:1\nroot = Stack(Text("Bad marker"))', [], true)).not.toEqual([]);
  expect(dashboardProgramErrors('# legalwork-openui:1\n<script>x</script>', [])).not.toEqual([]);
  expect(dashboardProgram('# legalwork-openui:2\npage = Text("Newer release")')).toBeNull();
});

test("excessively nested input returns a diagnostic without interrupting the next dashboard", () => {
  for (const entry of ["root", "page"]) {
    const source = entry + " = " + "(".repeat(20000) + 'Text("Deep")' + ")".repeat(20000);
    expect(dashboardProgramErrors(source, [])[0]?.code).toBe("parse-failed");
    expect(dashboardProgramErrors('page = Text("Valid")', [])).toEqual([]);
  }
});

test("single-child migration follows forward aliases and grouping without changing array bindings", () => {
  const legacy = 'root = Stack((Card("Group", part)))\npart = next\nnext = content\ncontent = Text("Hello")';
  const upgraded = storedDashboardProgram(legacy, true);
  if (!upgraded) throw new Error("Missing converted program");
  expect(upgraded).toContain('Card("Group", [part])');
  expect(dashboardProgramErrors(upgraded, [])).toEqual([]);
  const list = legacy.replace('Text("Hello")', '[Text("Hello")]');
  expect(storedDashboardProgram(list, true)).toContain('Card("Group", part)');
  expect(dashboardProgramErrors('root = Stack((42))', [], true)).not.toEqual([]);
  expect(dashboardProgramErrors('root = Stack(a)\na = b\nb = a', [], true)).not.toEqual([]);
});
