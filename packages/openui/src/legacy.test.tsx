import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { OpenUIView } from "./runtime";
import { storedDashboardProgram } from "./program";
import { dashboardProgramErrors } from "./validation";

// These programs were accepted by the 0.4.1 validator and renderer. Keep the
// original source here, including layouts that predate the current guidance.
const legacyReport = `rows = [{title:"Aster",stage:"Review",amount:1234,count:2,path:"Aster.md"}]
root = Stack([
  Heading("Portfolio", 1), Text("Action([@Run(save)]) is text"),
  Stack([Metric("Budget","EUR 1234.00"), QueryMetric("Total",rows,"amount",{currency:"EUR",detail:"Net"})], {columns:2}),
  Card("Open work", [Badge("Pending","info"), Callout("Due today","Check terms","warning"),
    ActionList([{title:"Open task",href:"legalworktask://task-42"}]), Source("Aster.md","Evidence")], "Current matters"),
  Table(rows,[{field:"title",label:"Client"}],false),
  Board(rows,"stage","title",[{field:"amount",label:"Value"}],["Review","Closed"]),
  BarChart(rows,"title",["amount"]), HorizontalBarChart(rows,"title",["count"]),
  StackedBarChart(rows,"title",["amount","count"]), LineChart(rows,"title",["count"]),
  AreaChart(rows,"title",["amount"]), PieChart(rows,"title","count","Share","pie"),
  FunnelChart(rows,"stage","count"), RankedBars(rows,"title","amount","Ranking","EUR")
])`;

function render(program: string) {
  expect(dashboardProgramErrors(program, [])).toEqual([]);
  return renderToStaticMarkup(<OpenUIView program={program} locale="en" openSource={() => {}} />);
}

test("a 1.x dynamic child can resolve to one element even with the strict array schema", () => {
  const legacy = 'root = Stack([Card("State", true ? Text("Active") : Text("Inactive")), Stack(@First([Text("One"), Text("Two")]))])';
  const current = storedDashboardProgram(legacy, true);
  if (!current) throw new Error("Missing converted program");
  for (const program of [legacy, current]) {
    const html = render(program);
    expect(html).toContain("Active");
    expect(html).toContain("One");
    expect(html).not.toContain("Inactive");
    expect(html).not.toContain("Two");
  }
});

test("the 0.4.1 report catalog keeps its positional arguments and renders every adapter", () => {
  const html = render(legacyReport);
  for (const text of [
    "Portfolio", "Action([@Run(save)]) is text", "Budget", "Total", "€1,234.00", "Net", 'data-columns="2"',
    "Open work", "Current matters", "Pending", "Check terms", 'href="legalworktask://task-42"', "Evidence",
    "Client", "Aster", "Review", "Closed", "Share", "Ranking", "lw-view-ranking",
  ]) expect(html).toContain(text);
  for (const chart of ["bar", "horizontal", "stacked", "line", "area", "pie", "funnel"]) {
    expect(html).toContain(`data-chart="${chart}"`);
  }
});

test("0.4.1 chose the first component after values when root was omitted, with the last definition winning", () => {
  const html = render(`# root = Text("comment")
label = "root = inside a string"
values = [1, 2]
panel = Text("Old")
other = Text("Other")
panel = Stack([Text(label), Metric("Records", @Count(values)), Text('Updated')])`);
  expect(html).toContain("root = inside a string");
  expect(html).toContain("Records");
  expect(html).toContain("Updated");
  expect(html).not.toContain("Old");
  expect(html).not.toContain("Other");
});

test("explicit root aliases, skipped optional props, loops and action-shaped literals survive", () => {
  const html = render(`unrelated = Text("Unrelated")
root = page
page = Stack([Metric("Billed", 3, null, "EUR"), names, Text("Action([@ToAssistant(1)])")])
names = Stack(@Each(["One","Two"], item, Text(item)))`);
  for (const label of ["€3.00", "One", "Two", "Action([@ToAssistant(1)])"]) expect(html).toContain(label);
  expect(html).not.toContain("Unrelated");
});

test("0.4.1 accepted @ on components while ordinary functions and quoted text kept their meaning", () => {
  const html = render(String.raw`# @Heading("Comment")
values = [1,2]
total = @Count(values)
cmd = @Action([@ToAssistant("Follow up")])
page = @Stack([@Card("Notice", [@Metric("Clients", total),
  @Text ("Keep \"@Text(1)\""), @Text('Keep @Stack([])'), Text("Read ]]>openui:content literally")])])`);
  for (const text of ["Notice", "Clients", ">2<", "@Text(1)", "@Stack([])", "openui:content literally"]) {
    expect(html).toContain(text);
  }
  expect(html).not.toContain("Comment");
  expect(html).not.toContain("Follow up");
  expect(render('root = @Text("Hello")')).toContain("Hello");
});

test("an unused legacy action wrapper never turns a report into an interactive command", () => {
  const html = render('root = Text("Read only")\ncommand = Action([@ToAssistant("Follow up"), @OpenUrl("https://example.org")])');
  expect(html).toContain("Read only");
  expect(html).not.toContain("Follow up");
  expect(html).not.toContain("https://example.org");
  expect(html).not.toContain("<button");
});

test("the legacy fallback never overrides an explicit entry or relaxes local authoring checks", () => {
  for (const program of [
    'panel = Text("Valid")\nroot = Missing("Invalid")',
    'panel = Text("Valid")\nroot = absent',
    'panel = Missing("Invalid")\nchild = Text("Unrelated")',
    'panel = @Missing("Invalid")\nchild = Text("Unrelated")',
    'rows = [{title:"Missing component"}]',
    'panel = Stack([Text("One")], columns=2)',
    'root = Text(text:"Hello")',
    'q = Query("remote",{name:"items"})\npanel = Table(q.rows,[])',
    'q = Query("data",{name:"absent"})\npanel = Table(q.rows,[])',
    'panel = Text("unfinished',
    'panel = Text("Too long")'.padEnd(100_001),
  ]) expect(dashboardProgramErrors(program, ["items"]).length).toBeGreaterThan(0);
});
