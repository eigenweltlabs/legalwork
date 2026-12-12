/** @jsxImportSource react */
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Loader2, Plus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { parseSpreadsheet, serializeSpreadsheet, type SpreadsheetRows } from "./artifact-spreadsheet-model";
import { cn } from "@/lib/utils";
import type { Data } from "./open-target";
import { t } from "@/i18n";

export type SpreadsheetEditorApi = { save: () => Promise<boolean>; getContent: () => Promise<Data>; discard: () => void; revision: () => string };

type ArtifactSpreadsheetEditorProps = {
  apiRef?: RefObject<SpreadsheetEditorApi | null>;
  onDirtyChange?: (dirty: boolean) => void;
  readOnly?: boolean;
  hideSave?: boolean;
  className?: string;
  name: string;
  content: Data;
  saving?: boolean;
  onSave: (payload: Data) => void | Promise<void>;
};

/** One cell: the h-8 input plus the row's bottom border. */
const ROW_HEIGHT = 33;
const MIN_COLUMN_WIDTH = 120;

function normalizeShape(rows: SpreadsheetRows): SpreadsheetRows {
  const width = rows.reduce((widest, row) => Math.max(widest, row.length), 1);

  return rows.map((row) => row.length === width ? row : Array.from({ length: width }, (_, index) => row[index] ?? ""));
}

/** Rows are never changed in place: an edit copies only its row, so unchanged rows are compared by reference. */
export function sameSpreadsheetRows(left: SpreadsheetRows, right: SpreadsheetRows): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((row, index) => {
    const other = right[index];
    return row === other || (other !== undefined && row.length === other.length && row.every((cell, column) => cell === other[column]));
  });
}

export function withCell(rows: SpreadsheetRows, rowIndex: number, columnIndex: number, value: string): SpreadsheetRows {
  const next = rows.slice();
  const row = [...(rows[rowIndex] ?? [])];
  row[columnIndex] = value;
  next[rowIndex] = row;
  return next;
}

interface UseSpreadsheetProps {
  name: string;
  content: Data;
  onSave: (payload: Data) => void | Promise<void>;
}

function useSpreadsheet({ name, content, onSave }: UseSpreadsheetProps) {
  // Parsed once per file content; the content is not part of a query key, which would hash the whole file on every render.
  const [parsed, setParsed] = useState<{ source: Data["data"]; rows?: SpreadsheetRows; error?: unknown }>({ source: content.data });
  useEffect(() => {
    let current = true;
    parseSpreadsheet({ name, content }).then(
      (data) => { if (current) setParsed({ source: content.data, rows: normalizeShape(data) }); },
      (error: unknown) => { if (current) setParsed({ source: content.data, error }); },
    );
    return () => { current = false; };
    // A new object with the same text is the same file: keyed on the text, not the object.
  }, [name, content.kind, content.data]);
  const fresh = parsed.source === content.data;
  const data = fresh ? parsed.rows : undefined;
  const error = fresh ? parsed.error : undefined;
  const isLoading = !data && !error;

  const [rows, setRows] = useState<SpreadsheetRows>([[""]]);
  const [baseRows, setBaseRows] = useState<SpreadsheetRows>([[""]]);
  const isDirty = !sameSpreadsheetRows(rows, baseRows);

  useEffect(() => {
    if (!data) {
      return;
    }

    setRows(data);
    setBaseRows(data);
  }, [data]);

  const { mutate: save, mutateAsync: saveAsync, isPending: isSaving } = useMutation({
    mutationFn: async () => {
      const saved = rows;
      await onSave(await serializeSpreadsheet(name, saved));
      return saved;
    },
    onSuccess: (saved) => {
      setBaseRows(saved);
    },
  });

  const updateCell = (rowIndex: number, columnIndex: number, value: string) => setRows((current) => withCell(current, rowIndex, columnIndex, value));
  const addRow = () => setRows((current) => [...current, Array.from({ length: Math.max(1, current[0]?.length ?? 1) }, () => "")]);
  const addColumn = () => setRows((current) => current.map((row) => [...row, ""]));
  const discard = () => setRows(baseRows);

  return { rows, error, isLoading, updateCell, addRow, addColumn, discard, isDirty, save, saveAsync, isSaving };
}

/** Only the cells in view are mounted: a CSV of 10,000 rows renders the same few hundred inputs as one of 30. */
function SpreadsheetGrid({ rows, readOnly, disabled, onChange }: { rows: SpreadsheetRows; readOnly?: boolean; disabled: boolean; onChange: (row: number, column: number, value: string) => void }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewWidth, setViewWidth] = useState(0);
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setViewWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const columns = rows[0]?.length ?? 1;
  // Few columns share the panel's width, as the table did; many scroll sideways.
  const columnWidth = Math.max(MIN_COLUMN_WIDTH, Math.floor(viewWidth / columns));
  const rowVirtualizer = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current, estimateSize: () => ROW_HEIGHT, overscan: 4 });
  const columnVirtualizer = useVirtualizer({ horizontal: true, count: columns, getScrollElement: () => scrollRef.current, estimateSize: () => columnWidth, overscan: 1 });
  useLayoutEffect(() => { columnVirtualizer.measure(); }, [columnVirtualizer, columnWidth]);
  const visibleColumns = columnVirtualizer.getVirtualItems();

  return (
    <div ref={scrollRef} className="lw-document-scroll min-h-0 flex-1 overflow-auto">
      <div role="grid" aria-rowcount={rows.length} aria-colcount={columns} className="relative text-xs" style={{ height: rowVirtualizer.getTotalSize(), width: columnVirtualizer.getTotalSize() }}>
        {rowVirtualizer.getVirtualItems().map((row) => (
          <div key={row.key} role="row" aria-rowindex={row.index + 1} className="absolute left-0 top-0 w-full border-b border-border" style={{ height: ROW_HEIGHT, transform: `translateY(${row.start}px)` }}>
            {visibleColumns.map((column) => (
              <div key={column.key} role="gridcell" aria-colindex={column.index + 1} className={cn("absolute top-0 h-8", column.index > 0 && "border-l border-border")} style={{ left: column.start, width: column.size }}>
                <input
                  className="h-8 w-full bg-transparent px-2 text-foreground outline-none focus:bg-muted/50"
                  readOnly={readOnly}
                  disabled={disabled}
                  value={rows[row.index]?.[column.index] ?? ""}
                  onChange={(event) => onChange(row.index, column.index, event.target.value)}
                />
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export function ArtifactSpreadsheetEditor(props: ArtifactSpreadsheetEditorProps) {
  const { rows, error, isLoading, updateCell, addRow, addColumn, discard, isDirty, save, saveAsync, isSaving } = useSpreadsheet(props);
  const saving = props.saving || isSaving;

  useEffect(() => { props.onDirtyChange?.(isDirty); }, [isDirty, props.onDirtyChange]);
  useEffect(() => {
    if (!props.apiRef) return;
    props.apiRef.current = { revision: () => JSON.stringify(rows), getContent: () => serializeSpreadsheet(props.name, rows), discard, save: async () => {
      if (props.readOnly || isLoading || saving) return false;
      if (isDirty) await saveAsync();
      props.onDirtyChange?.(false);
      return true;
    } };
    return () => { if (props.apiRef) props.apiRef.current = null; };
  }, [props.apiRef, props.readOnly, props.onDirtyChange, isLoading, saving, isDirty, saveAsync, rows, props.name, discard]);

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4 text-sm text-muted-foreground">
        {error instanceof Error ? error.message : t("artifact.parse_failed")}
      </div>
    );
  }

  return (
    <div className={cn("flex h-full min-h-0 flex-col", props.className)}>
      {!props.readOnly && <div className="flex shrink-0 items-center gap-2 px-3 py-2 border-b border-border">
        <Button variant="ghost" size="xs" onClick={addRow} disabled={saving}><Plus className="size-3" /> Row</Button>
        <Button variant="ghost" size="xs" onClick={addColumn} disabled={saving}><Plus className="size-3" /> Column</Button>
        <div className="min-w-0 flex-1" />
        <Button variant="ghost" size="xs" onClick={discard} disabled={!isDirty || saving}>Discard</Button>
        {!props.hideSave && <Button variant="default" size="xs" onClick={() => save()} disabled={!isDirty || saving}>{saving ? "Saving" : "Save"}</Button>}
      </div>}
      <SpreadsheetGrid rows={rows} readOnly={props.readOnly} disabled={saving} onChange={updateCell} />
    </div>
  );
}
