import { ChevronDown, ChevronUp, Search } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useStrings } from "../i18n";
import { reportUsage } from "../issues";
import { useAppContext } from "../sdk/context";
import { cn } from "../sdk/format";
import { useObject, useRecords } from "../sdk/hooks";
import { type QueryLookup, applyList } from "../sdk/query";
import { type Snapshot, store } from "../sdk/store";
import type { WireRecord } from "../sdk/wire";
import type { AppRecord, FieldDef, Where } from "../types";
import { Button } from "./controls";
import { ValueView } from "./field-input";
import { Alert, Empty, Skeleton } from "./layout";
import { fieldClass } from "./styles";
import { tableCellClass, tableHeadClass } from "./table";

/** Rows are put on screen in steps of this many as the user scrolls: every record is reachable, none is built before it is near. */
const ROWS_PER_STEP = 100;
const DEFAULT_COLUMNS = 6;
const NUMERIC = ["number", "currency"];

/** The lists the table's relation columns point at, so searching and sorting see the names once they are read. */
function useRelatedLists(objectIds: string): Snapshot<WireRecord[]>[] {
  const resources = useMemo(() => (objectIds ? objectIds.split("\n").map((id) => store.list(id, false)) : []), [objectIds]);
  const seen = useRef<Snapshot<WireRecord[]>[]>([]);
  const subscribe = useCallback((listener: () => void) => {
    const stops = resources.map((resource) => resource.subscribe(listener));
    return () => stops.forEach((stop) => stop());
  }, [resources]);
  const getSnapshot = useCallback(() => {
    const next = resources.map((resource) => resource.getSnapshot());
    if (next.length !== seen.current.length || next.some((snapshot, index) => snapshot !== seen.current[index])) seen.current = next;
    return seen.current;
  }, [resources]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** A live, sortable table of an object's records. */
export function RecordTable({ object, columns, where, sort, searchable = true, limit, archived, emptyText, onRowClick, rowActions }: {
  object: string; columns?: string[]; where?: Where; sort?: string; searchable?: boolean; limit?: number; archived?: boolean;
  emptyText?: string; onRowClick?: (record: AppRecord) => void; rowActions?: (record: AppRecord) => ReactNode;
}) {
  const t = useStrings();
  const { locale } = useAppContext();
  const model = useObject(object);
  const { records, loading, error, reload } = useRecords(object, { where, archived });
  const [query, setQuery] = useState("");
  // The column the user sorted by; until they do, the order the app asked for.
  const [chosen, setChosen] = useState<string | null>(null);
  const [steps, setSteps] = useState(1);
  const scroller = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLTableRowElement>(null);

  const listed = columns?.join("\n");
  const shown = useMemo((): FieldDef[] => {
    const fields = model.object?.fields ?? [];
    if (listed === undefined) return fields.filter((field) => field.type !== "file").slice(0, DEFAULT_COLUMNS);
    return listed.split("\n").flatMap((id) => fields.find((field) => field.id === id) ?? []);
  }, [model.object, listed]);
  useEffect(() => {
    if (!model.object) return;
    for (const id of listed?.split("\n") ?? [])
      if (id && !model.object.fields.some((field) => field.id === id)) reportUsage("kit_field", `RecordTable: "${object}" has no field "${id}".`, "Use field IDs of the object, as db.object() lists them.");
  }, [model.object, listed, object]);

  const related = useRelatedLists([...new Set(shown.flatMap((field) => (field.type === "relation" && field.target ? field.target : [])))].join("\n"));
  const order = chosen ?? sort;
  const rows = useMemo(() => {
    const lookup: QueryLookup = {
      fields: model.object?.fields,
      relatedName: (_objectId, id) => {
        const name = store.known(id)?.values.name;
        return typeof name === "string" && name ? name : undefined;
      },
      locale,
    };
    try {
      return applyList(records, { search: query, sort: order, limit }, lookup);
    } catch {
      return records;
    }
    // `related` is here so the rows are sorted and searched again once the names of related records arrive.
  }, [records, query, order, limit, model.object, locale, related]);

  useEffect(() => {
    setSteps(1);
    scroller.current?.scrollTo({ top: 0 });
  }, [query, order]);
  const visible = rows.slice(0, steps * ROWS_PER_STEP);
  const hasMore = visible.length < rows.length;
  useEffect(() => {
    const target = more.current;
    if (!hasMore || !target || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setSteps((count) => count + 1);
    }, { root: scroller.current, rootMargin: "600px 0px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasMore, visible.length]);

  if (model.error && !model.object) return <Alert tone="danger" title={t.loadFailed}>{model.error.message}</Alert>;
  if (error && !records.length) {
    return (
      <Alert tone="danger" title={t.loadFailed}>
        <span>{error.message}</span>
        <Button variant="outline" size="sm" icon="refresh-cw" onClick={reload}>{t.retry}</Button>
      </Alert>
    );
  }

  const pending = loading || model.loading;
  const sortedBy = order?.replace(/^-/, "");
  const descending = order?.startsWith("-") === true;
  const width = shown.length + (rowActions ? 1 : 0);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {(searchable || !pending) && (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          {searchable ? (
            <div className="relative w-full max-w-xs min-w-0">
              <Search aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t.search} aria-label={t.search}
                className={cn(fieldClass, "h-9 py-1 ps-9")} />
            </div>
          ) : <span />}
          {!pending && <span className="text-xs text-muted-foreground tabular-nums">{rows.length === records.length ? t.records(records.length) : t.recordsOf(rows.length, records.length)}</span>}
        </div>
      )}
      {!pending && !records.length ? <Empty title={emptyText ?? t.noRecords} /> : (
        <div ref={scroller} className="max-h-[max(18rem,calc(100dvh-14rem))] w-full min-w-0 overflow-auto rounded-[var(--lw-radius-xl)] border border-border bg-card">
          <table className="w-full border-separate border-spacing-0 text-sm">
            <thead>
              <tr>
                {shown.map((field) => {
                  const active = sortedBy === field.id;
                  return (
                    <th key={field.id} scope="col" aria-sort={active ? (descending ? "descending" : "ascending") : undefined}
                      className={cn(tableHeadClass, "sticky top-0 z-10 bg-card p-0 shadow-[inset_0_-1px_0_var(--border)]", NUMERIC.includes(field.type) ? "text-end" : "text-start")}>
                      <button type="button" title={t.sortBy(field.label)} onClick={() => setChosen(active && !descending ? `-${field.id}` : field.id)}
                        className={cn("flex h-10 w-full items-center gap-1 px-3 font-medium outline-none select-none hover:text-foreground focus-visible:text-foreground focus-visible:underline", NUMERIC.includes(field.type) && "justify-end", active && "text-foreground")}>
                        <span className="truncate">{field.label}</span>
                        {active && (descending ? <ChevronDown aria-hidden="true" className="size-3.5 shrink-0" /> : <ChevronUp aria-hidden="true" className="size-3.5 shrink-0" />)}
                      </button>
                    </th>
                  );
                })}
                {rowActions && <th scope="col" className={cn(tableHeadClass, "sticky top-0 z-10 w-px bg-card shadow-[inset_0_-1px_0_var(--border)]")}><span className="sr-only">{t.actions}</span></th>}
              </tr>
            </thead>
            <tbody>
              {pending ? [0, 1, 2, 3, 4].map((row) => (
                <tr key={row}>{Array.from({ length: Math.max(width, 3) }, (_, cell) => <td key={cell} className={tableCellClass}><Skeleton className="h-4 w-full max-w-40" /></td>)}</tr>
              )) : visible.map((record) => (
                <tr key={record.id} tabIndex={onRowClick ? 0 : undefined}
                  onClick={onRowClick && (() => onRowClick(record))}
                  onKeyDown={onRowClick && ((event) => {
                    if (event.key === "Enter" && event.target === event.currentTarget) onRowClick(record);
                  })}
                  className={cn("transition-colors hover:bg-muted/50 [&:not(:last-child)>td]:border-b [&:not(:last-child)>td]:border-border", onRowClick && "cursor-pointer outline-none focus-visible:bg-muted/70")}>
                  {shown.map((field) => (
                    <td key={field.id} className={cn(tableCellClass, "max-w-80 truncate whitespace-nowrap", NUMERIC.includes(field.type) ? "text-end" : "text-start", field.id === "name" && "font-medium")}>
                      <ValueView compact definition={field} value={record.values[field.id]} />
                    </td>
                  ))}
                  {rowActions && (
                    <td className={cn(tableCellClass, "w-px py-1 whitespace-nowrap")} onClick={(event) => event.stopPropagation()}>
                      <div className="flex items-center justify-end gap-1">{rowActions(record)}</div>
                    </td>
                  )}
                </tr>
              ))}
              {!pending && !rows.length && <tr><td colSpan={Math.max(width, 1)} className={cn(tableCellClass, "py-8 text-center text-muted-foreground")}>{t.noMatches}</td></tr>}
              {hasMore && <tr ref={more} aria-hidden="true"><td colSpan={Math.max(width, 1)} className="h-10" /></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
