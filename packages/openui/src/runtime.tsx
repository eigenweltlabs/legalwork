import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createLibrary, defineComponent, Renderer, useIsQueryLoading } from "@openuidev/react-lang";
import { Card } from "@openuidev/react-ui/Card";
import { CardHeader } from "@openuidev/react-ui/CardHeader";
import { TextContent } from "@openuidev/react-ui/TextContent";
import { OverviewCardBlock } from "@openuidev/react-ui/OverviewCardBlock";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@openuidev/react-ui/Table";
import { AreaChart, BarChart, FunnelChart, HorizontalBarChart, LineChart, PieChart } from "@openuidev/react-ui/Charts";
import { Tag } from "@openuidev/react-ui/Tag";
import { Callout } from "@openuidev/react-ui/Callout";
import { Input } from "@openuidev/react-ui/Input";
import { ThemeProvider } from "@openuidev/react-ui/ThemeProvider";
import { BackOfficeMoneySchema, backOfficeMajorAmount } from "@legalwork/types/back-office";
import { OPENUI_CATALOG, schemas, SourceOwnerSchema, type SourceOwner } from "./catalog";
import { dashboardProgram } from "./program";

type Row = Record<string, unknown>;
type Column = { field: string; label: string };
export type BoardActions = {
  canMove: (row: Row, field: string) => boolean;
  move: (row: Row, field: string, value: string) => Promise<void>;
};
const Host = createContext<{ locale?: string; openLink?: (href: string) => void; openSource?: (path: string, owner?: SourceOwner, binding?: string) => void; boardActions?: BoardActions; streaming: boolean }>({ streaming: false });
const numberFormats = new Map<string, Intl.NumberFormat>();
function formatNumber(value: number, locale?: string, currency?: string) {
  const key = [locale, currency].join(":");
  let formatter = numberFormats.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, currency ? { style: "currency", currency } : { maximumFractionDigits: 10 });
    numberFormats.set(key, formatter);
  }
  return formatter.format(value);
}
export function formatMetric(value: unknown, locale?: string, currency?: string) {
  if (typeof value === "number") return formatNumber(value, locale, currency);
  // Older saved programs sometimes embedded the amount and ISO code as text.
  const amount = typeof value === "string" && /^(?:([A-Z]{3})\s+)?(-?(?:0|[1-9]\d*)(?:\.\d+)?)$/.exec(value.trim());
  if (amount && Number.isFinite(Number(amount[2]))) return formatNumber(Number(amount[2]), locale, currency ?? amount[1]);
  return value == null ? "–" : String(value);
}
function MetricCard({ label, value, currency, detail }: { label: string; value: unknown; currency?: string; detail?: string }) {
  const { locale } = useContext(Host);
  return <OverviewCardBlock className={currency ? "lw-view-metric lw-view-metric-money" : "lw-view-metric"} items={[{ top: label, bottom: { value: formatMetric(value, locale, currency), subtext: detail } }]} />;
}
function fieldLabel(field: string) { return field.replace(/^properties\./, "").replace(/_/g, " ").replace(/\b\w/g, letter => letter.toUpperCase()); }
function stageTone(value: unknown): "neutral" | "info" | "success" | "warning" | "danger" {
  const text = String(value).toLowerCase();
  return /overdue|over budget|high|blocked/.test(text) ? "danger" : /awaiting|review|hold|onboarding/.test(text) ? "warning" : /active|complete|current/.test(text) ? "success" : /progress|retainer|scoping/.test(text) ? "info" : "neutral";
}
function display(value: unknown, locale?: string): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" && Number.isFinite(value)) return formatNumber(value, locale);
  if (Array.isArray(value)) return value.map(item => display(item, locale)).join(", ");
  if (typeof value === "object") {
    const money = BackOfficeMoneySchema.safeParse(value);
    return money.success ? formatNumber(backOfficeMajorAmount(money.data), locale, money.data.currency) : JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? (locale === "de" ? "Ja" : "Yes") : (locale === "de" ? "Nein" : "No");
  return String(value);
}
function SourceButton({ path, sourceOwner, binding, available, children }: { path: unknown; sourceOwner?: unknown; binding?: string; available?: unknown; children: ReactNode }) {
  const host = useContext(Host);
  const owner = SourceOwnerSchema.safeParse(sourceOwner);
  return available !== false && typeof path === "string" && host.openSource && !host.streaming
    ? <button type="button" className="lw-view-source" onClick={() => host.openSource?.(path, owner.success ? owner.data : undefined, binding)}>{children}</button>
    : <span>{children}</span>;
}
function ActionList({ rows, emptyText = "No items" }: { rows: Row[]; emptyText?: string }) {
  const host = useContext(Host);
  if (!rows.length) return <p className="lw-view-muted">{emptyText}</p>;
  return <ul className="lw-view-actions">{rows.slice(0, 1000).map((row, index) => {
    const title = display(row.title);
    const href = row.__viewSourceAvailable !== false && typeof row.href === "string" && safeActionHref(row.href) ? row.href : null;
    return <li key={index}>
      <div className="lw-view-action-heading">{href && !host.streaming ? <a href={href} className="lw-view-source" target="_blank" rel="noopener noreferrer" onClick={event => {
        if (host.openLink) { event.preventDefault(); host.openLink(href); }
        else if (!href.startsWith("https://")) event.preventDefault();
      }}>{title}</a> : <strong>{title}</strong>}{row.priority ? <Tag text={display(row.priority)} variant={stageTone(row.priority)} size="sm" /> : null}</div>
      {row.detail ? <p className="lw-view-prose">{display(row.detail)}</p> : null}
      {row.meta ? <p className="lw-view-muted">{display(row.meta)}</p> : null}
    </li>;
  })}</ul>;
}
export function safeActionHref(href: string) {
  if (/^legalworktask:\/\/[\w-]+\/?$/.test(href)) return true;
  try { const url = new URL(href); return url.protocol === "https:" && !url.username && !url.password; } catch { return false; }
}

function DataTable({ rows, columns, searchable = true }: { rows: Row[]; columns: Column[]; searchable?: boolean }) {
  const { locale } = useContext(Host);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ field: string; desc: boolean } | null>(null);
  const visible = useMemo(() => {
    const next = rows.slice(0, 1000).filter(row => !search || columns.some(col => display(row[col.field], locale).toLocaleLowerCase().includes(search.toLocaleLowerCase())));
    return sort ? next.sort((a, b) => (typeof a[sort.field] === "number" && typeof b[sort.field] === "number" ? Number(a[sort.field]) - Number(b[sort.field]) : display(a[sort.field]).localeCompare(display(b[sort.field]), undefined, { numeric: true })) * (sort.desc ? -1 : 1)) : next;
  }, [rows, columns, search, sort, locale]);
  return <div className="lw-view-table">{searchable && rows.length > 5 && <Input aria-label="Filter displayed rows" placeholder="Filter displayed rows…" value={search} onChange={event => setSearch(event.target.value)} />}
    <Table><TableHeader><TableRow>{columns.map(col => <TableHead key={col.field}><button type="button" onClick={() => setSort(current => ({ field: col.field, desc: current?.field === col.field && !current.desc }))}>{col.label}{sort?.field === col.field ? sort.desc ? " ↓" : " ↑" : ""}</button></TableHead>)}</TableRow></TableHeader><TableBody>{visible.map((row, i) => <TableRow key={typeof row.path === "string" ? row.path : i}>{columns.map((col, j) => <TableCell key={col.field} className={typeof row[col.field] === "number" ? "lw-view-number" : undefined}>{j === 0 ? <SourceButton path={row.path} sourceOwner={row.__viewSourceOwner} binding={typeof row.__viewBinding === "string" ? row.__viewBinding : undefined} available={row.__viewSourceAvailable}>{display(row[col.field], locale)}</SourceButton> : /(?:stage|status|priority)$/.test(col.field) && typeof row[col.field] === "string" ? <Tag text={display(row[col.field], locale)} variant={stageTone(row[col.field])} size="sm" /> : display(row[col.field], locale)}</TableCell>)}</TableRow>)}</TableBody></Table>
    {!visible.length && <p className="lw-view-muted">No matching records</p>}
  </div>;
}
function Board({ rows, groupBy, titleField, fields = [], groupOrder = [] }: { rows: Row[]; groupBy: string; titleField: string; fields?: Column[]; groupOrder?: string[] }) {
  const host = useContext(Host);
  const actions = host.streaming ? undefined : host.boardActions;
  const dragging = useRef<Row | null>(null);
  const moving = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const groups = new Map<string, Row[]>();
  for (const row of rows.slice(0, 1000)) { const key = display(row[groupBy]); groups.set(key, [...(groups.get(key) ?? []), row]); }
  const stages = [...new Set([...groupOrder, ...groups.keys()])];
  const move = async (row: Row, value: string) => {
    if (!actions?.canMove(row, groupBy) || moving.current || !stages.includes(value) || value === display(row[groupBy])) return;
    moving.current = true; setPending(true); setError("");
    try { await actions.move(row, groupBy, value); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { moving.current = false; setPending(false); }
  };
  return <div>{error && <p role="alert" className="lw-view-board-error">{error}</p>}<div className="lw-view-board" aria-busy={pending}>{stages.map(name => {
    const items = groups.get(name) ?? [];
    return <section key={name} className={`lw-view-board-column${dropTarget === name ? " lw-view-board-drop" : ""}`} onDragOver={event => {
      if (dragging.current && actions?.canMove(dragging.current, groupBy) && !moving.current) { event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "move"; setDropTarget(name); }
    }} onDragLeave={() => setDropTarget(null)} onDrop={event => {
      if (!dragging.current) return;
      event.preventDefault(); event.stopPropagation(); setDropTarget(null);
      if (dragging.current) void move(dragging.current, name);
      dragging.current = null;
    }}><div className="lw-view-board-heading"><Tag text={name || "Unassigned"} variant={stageTone(name)} size="sm" /><span className="lw-view-board-count">{items.length}</span></div><div className="lw-view-board-items">{items.map((row, i) => {
      const editable = Boolean(actions?.canMove(row, groupBy));
      const title = display(row[titleField]) || "Untitled";
      return <article key={typeof row.path === "string" ? row.path : i} draggable={editable && !pending} onDragStart={event => { if (!editable || pending) { event.preventDefault(); return; } event.stopPropagation(); dragging.current = row; event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", title); }} onDragEnd={() => { dragging.current = null; setDropTarget(null); }}>
        <Card width="full" variant="sunk" className="lw-view-board-card"><SourceButton path={row.path} sourceOwner={row.__viewSourceOwner} binding={typeof row.__viewBinding === "string" ? row.__viewBinding : undefined} available={row.__viewSourceAvailable}><strong>{title}</strong></SourceButton>{fields.map(field => <div className="lw-view-board-field" key={field.field}><span>{field.label}</span><span>{display(row[field.field])}</span></div>)}
          {editable && <select className="lw-view-board-stage" aria-label={`Move ${title} to stage`} disabled={pending} value={name} onChange={event => void move(row, event.target.value)}>{stages.map(stage => <option key={stage} value={stage}>{stage || "Unassigned"}</option>)}</select>}
        </Card>
      </article>;
    })}{!items.length && <p className="lw-view-board-empty">No records</p>}</div></section>;
  })}</div></div>;
}
const chartPalette = ["#7465df", "#17a89d", "#508de0", "#d68b4c", "#b26caa", "#7f9d56", "#70849d", "#a99adf"];
type ChartKind = "bar" | "horizontal" | "stacked" | "area" | "line" | "pie" | "funnel";
function HorizontalRankingPlot(props: ComponentProps<typeof HorizontalBarChart>) {
  const frame = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(264);
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const measure = () => setHeight(element.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // OpenUI uses the numeric plot height to size its scroll area and place its axis.
  return <div ref={frame} className="lw-view-ranking-plot"><HorizontalBarChart {...props} height={height} /></div>;
}
function Chart({ kind, rows, category, series, title, shape = "donut" }: { kind: ChartKind; shape?: "pie" | "donut"; rows: Row[]; category: string; series: string[]; title?: string }) {
  const { locale } = useContext(Host);
  const categoryName = fieldLabel(category);
  const seriesNames = series.map(fieldLabel);
  const data = rows.slice(0, 1000).flatMap(row => {
    const entry: Record<string, string | number> = { [categoryName]: display(row[category], locale) || (locale === "de" ? "Nicht zugeordnet" : "Unassigned") };
    for (const field of series) if (typeof row[field] === "number" && Number.isFinite(row[field])) entry[fieldLabel(field)] = row[field];
    return Object.keys(entry).length > 1 ? [entry] : [];
  });
  const common = { data, categoryKey: categoryName, height: 264, customPalette: chartPalette, legend: series.length > 1 };
  function plot() {
    switch (kind) {
      case "horizontal": return <HorizontalRankingPlot {...common} internalLine={false} barRadius={5} maxBarWidth={28} />;
      case "bar": case "stacked": return <BarChart {...common} variant={kind === "stacked" ? "stacked" : "grouped"} internalLine={false} barRadius={5} maxBarWidth={52} />;
      case "line": return <LineChart {...common} />;
      case "area": return <AreaChart {...common} variant="linear" />;
      case "pie": return <PieChart {...common} dataKey={seriesNames[0]} variant={shape} legend format="number" cornerRadius={3} paddingAngle={1} />;
      case "funnel": return <FunnelChart {...common} dataKey={seriesNames[0]} orientation="horizontal" edges="curved" legend showPercentage />;
    }
  }
  return <section className="lw-view-chart" data-chart={kind}>{title && <h3>{title}</h3>}{data.length ? plot() : <p className="lw-view-muted">No numeric data to display</p>}<details><summary>{locale === "de" ? "Diagrammdaten anzeigen" : "View chart data"}</summary><DataTable rows={data} columns={[categoryName, ...seriesNames].map(field => ({ field, label: field }))} searchable={false} /></details></section>;
}

function RankedBars({ rows, category, value, title, currency }: { rows: Row[]; category: string; value: string; title?: string; currency?: string }) {
  const { locale } = useContext(Host);
  const ranked = rows.flatMap(row => {
    const amount = row[value];
    if (amount != null && (typeof amount !== "number" || !Number.isFinite(amount))) return [];
    return [{ label: display(row[category], locale) || (locale === "de" ? "Nicht zugeordnet" : "Unassigned"), amount: typeof amount === "number" ? amount : null }];
  }).sort((a, b) => (b.amount ?? -Infinity) - (a.amount ?? -Infinity));
  const max = Math.max(0, ...ranked.map(row => row.amount ?? 0));
  const min = Math.min(0, ...ranked.map(row => row.amount ?? 0));
  const range = max - min || 1;
  return <section className="lw-view-chart">{title && <h3>{title}</h3>}
    {ranked.length ? <ol className="lw-view-ranking">{ranked.map(({ label, amount }, index) => <li key={index}>
      <div className="lw-view-rank-label"><span>{label}</span><strong>{amount === null ? (locale === "de" ? "Ohne Wert" : "No recorded value") : formatMetric(amount, locale, currency)}</strong></div>
      <div className="lw-view-rank-track" aria-hidden="true">{amount !== null && <span style={{ insetInlineStart: `${(Math.min(0, amount) - min) / range * 100}%`, width: `${Math.abs(amount) / range * 100}%` }} />}</div>
    </li>)}</ol> : <p className="lw-view-muted">No numeric data to display</p>}</section>;
}

// Query references are null until the renderer resolves them, despite the catalog's
// final-value schema. Do not mount a data component into a permanent error boundary.
function RowsReady({ rows, children }: { rows: Row[] | null | undefined; children: ReactNode }) {
  const loading = useIsQueryLoading();
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  const { streaming } = useContext(Host);
  if (rows != null) return children;
  // Queries start after the first commit; keep that initial frame recoverable.
  if (!mounted || loading || streaming) return <p className="lw-view-query-status" role="status">Loading data…</p>;
  return <p className="lw-view-board-error" role="alert">This view's data is unavailable. Check the dataset name and rows binding.</p>;
}

// A conditional or @First can yield a single element at runtime even when
// the static children schema requires an array.
function childList(value: unknown) {
  return Array.isArray(value) ? value : value == null ? [] : [value];
}
export const openUILibrary = createLibrary({ id: OPENUI_CATALOG.id, components: [
  defineComponent({ name: "Stack", props: schemas.Stack, description: "Responsive layout", component: ({ props, renderNode }) => {
    const columns = typeof props.columns === "object" ? props.columns?.columns : props.columns;
    const count = Math.min(4, Math.max(1, Math.round(columns ?? 1)));
    return <div className="lw-view-stack" data-columns={count} style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}>
      {childList(props.children).map((child, i) => <div className="lw-view-stack-item" key={i}>{renderNode(child)}</div>)}
    </div>;
  } }),
  defineComponent({ name: "Card", props: schemas.Card, description: "Titled card", component: ({ props, renderNode }) => <Card width="full" className="lw-view-card"><CardHeader title={props.title} subtitle={props.subtitle} /><div className="lw-view-card-body">{childList(props.children).map((child, i) => <div key={i}>{renderNode(child)}</div>)}</div></Card> }),
  defineComponent({ name: "Heading", props: schemas.Heading, description: "Section heading", component: ({ props }) => props.level === 1 ? <h1 className="lw-view-title">{props.text}</h1> : <h2 className="lw-view-heading">{props.text}</h2> }),
  defineComponent({ name: "Text", props: schemas.Text, description: "Plain prose", component: ({ props }) => <TextContent variant="clear"><p className="lw-view-prose">{props.text}</p></TextContent> }),
  defineComponent({ name: "Metric", props: schemas.Metric, description: "Metric with context", component: ({ props }) => <MetricCard {...props} /> }),
  defineComponent({ name: "QueryMetric", props: schemas.QueryMetric, description: "Single aggregate value", component: ({ props }) => {
    const options = typeof props.currency === "string" ? { currency: props.currency } : props.currency;
    const value = props.rows?.length === 1 ? props.rows[0][props.field] : null;
    return <RowsReady rows={props.rows}><MetricCard label={props.label} value={value} currency={options?.currency} detail={props.detail ?? options?.detail} /></RowsReady>;
  } }),
  defineComponent({ name: "RankedBars", props: schemas.RankedBars, description: "Ranked categories with exact values", component: ({ props }) => <RowsReady rows={props.rows}><RankedBars {...props} /></RowsReady> }),
  defineComponent({ name: "HorizontalBarChart", props: schemas.HorizontalBarChart, description: "Category ranking", component: ({ props }) => <RowsReady rows={props.rows}><Chart {...props} kind="horizontal" /></RowsReady> }),
  defineComponent({ name: "StackedBarChart", props: schemas.StackedBarChart, description: "Stacked comparison", component: ({ props }) => <RowsReady rows={props.rows}><Chart {...props} kind="stacked" /></RowsReady> }),
  defineComponent({ name: "AreaChart", props: schemas.AreaChart, description: "Shaded time series", component: ({ props }) => <RowsReady rows={props.rows}><Chart {...props} kind="area" /></RowsReady> }),
  defineComponent({ name: "FunnelChart", props: schemas.FunnelChart, description: "Ordered stages", component: ({ props }) => <RowsReady rows={props.rows}><Chart rows={props.rows} category={props.category} series={[props.value]} title={props.title} kind="funnel" /></RowsReady> }),
  defineComponent({ name: "ActionList", props: schemas.ActionList, description: "Source-linked actions", component: ({ props }) => <RowsReady rows={props.rows}><ActionList {...props} /></RowsReady> }),
  defineComponent({ name: "Table", props: schemas.Table, description: "Data table", component: ({ props }) => <RowsReady rows={props.rows}><DataTable {...props} /></RowsReady> }),
  defineComponent({ name: "Board", props: schemas.Board, description: "Grouped stage board", component: ({ props }) => <RowsReady rows={props.rows}><Board {...props} /></RowsReady> }),
  defineComponent({ name: "BarChart", props: schemas.BarChart, description: "Bar chart", component: ({ props }) => <RowsReady rows={props.rows}><Chart {...props} kind="bar" /></RowsReady> }),
  defineComponent({ name: "LineChart", props: schemas.LineChart, description: "Line chart", component: ({ props }) => <RowsReady rows={props.rows}><Chart {...props} kind="line" /></RowsReady> }),
  defineComponent({ name: "PieChart", props: schemas.PieChart, description: "Donut chart", component: ({ props }) => <RowsReady rows={props.rows}><Chart rows={props.rows} category={props.category} series={[props.value]} title={props.title} shape={props.shape} kind="pie" /></RowsReady> }),
  defineComponent({ name: "Badge", props: schemas.Badge, description: "Status", component: ({ props }) => <Tag text={props.text} variant={props.tone} size="sm" /> }),
  defineComponent({ name: "Callout", props: schemas.Callout, description: "Notice", component: ({ props }) => <Callout title={props.title} description={props.description} variant={props.tone ?? "info"} /> }),
  defineComponent({ name: "Source", props: schemas.Source, description: "Local source", component: ({ props }) => <SourceButton path={props.path} binding={props.binding}>{props.label ?? props.path}</SourceButton> }),
] });
export function OpenUIView({ program, query, openSource, openLink, boardActions, streaming = false, dark = false, locale, onError }: { program: string; query?: (name: string) => Promise<unknown>; openLink?: (href: string) => void; openSource?: (path: string, owner?: SourceOwner, binding?: string) => void; boardActions?: BoardActions; streaming?: boolean; dark?: boolean; locale?: string; onError?: (message: string) => void }) {
  const themeId = `lw-openui-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const toolProvider = useMemo(() => {
    const resolve = async (args: Record<string, unknown>) => {
      if (typeof args.name !== "string" || !query) throw new Error("Data is unavailable for this preview");
      return query(args.name);
    };
    const providers = { data: resolve, wiki_query: resolve };
    // Imported files can reach Renderer without going through authoring.
    // Only the two host bindings should resolve when it looks up a tool by name.
    Object.setPrototypeOf(providers, null);
    return providers;
  }, [query]);
  const source = useMemo(() => dashboardProgram(program), [program]);
  if (source === null) return <div role="alert">This view contains an unsupported program format.</div>;
  return <div className="lw-openui" id={themeId}>
    <ThemeProvider mode={dark ? "dark" : "light"} cssSelector={`#${themeId}`}>
      <Host.Provider value={{ openSource, openLink, boardActions, streaming, locale }}>
        <Renderer response={source} library={openUILibrary} isStreaming={streaming} toolProvider={toolProvider}
          publishObservability={false}
          queryLoader={<span className="lw-view-query-status" role="status">Updating…</span>}
          onError={errors => { if (!streaming) onError?.(errors.map(error => error.message).join("\n")); }} />
      </Host.Provider>
    </ThemeProvider>
  </div>;
}
