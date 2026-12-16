import * as React from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";

/** Below this many projects every row is rendered, as before. */
export const VIRTUAL_PROJECT_THRESHOLD = 40;
const ESTIMATED_ROW_HEIGHT = 36;

/** Rows near the visible part plus the rows that must stay mounted (open projects keep their state), in order. */
export function projectRowIndexes(range: Range, keep: number[]) {
  return [...new Set([...defaultRangeExtractor(range), ...keep])].sort((a, b) => a - b);
}

/** Height of the empty space before each rendered row and after the last one. */
export function virtualSpacers(rows: { start: number; end: number }[], totalSize: number, scrollMargin: number) {
  let cursor = scrollMargin;
  const before = rows.map(row => {
    const gap = Math.max(0, row.start - cursor);
    cursor = row.end;
    return gap;
  });
  return { before, after: Math.max(0, totalSize + scrollMargin - cursor) };
}

/**
 * Renders only the project rows near the visible part of the sidebar, plus the ones `keepMounted` names.
 * Rows stay in normal flow between spacers, so the Reorder group around them keeps working: it swaps
 * neighbours in the full list.
 */
export function VirtualProjectList<T>({ items, itemKey, keepMounted, scrollElement, renderItem }: {
  items: T[];
  itemKey: (item: T) => string;
  keepMounted: (item: T) => boolean;
  scrollElement: HTMLElement | null;
  renderItem: (item: T) => React.ReactNode;
}) {
  const startRef = React.useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = React.useState(0);
  // Sections above the list (pinned items, recent chats) change its offset in the scroll container.
  React.useLayoutEffect(() => {
    const start = startRef.current;
    if (!scrollElement || !start) return;
    const margin = Math.round(start.getBoundingClientRect().top - scrollElement.getBoundingClientRect().top + scrollElement.scrollTop);
    if (margin !== scrollMargin) setScrollMargin(margin);
  });
  const keep = items.flatMap((item, index) => keepMounted(item) ? [index] : []);
  const keepKey = keep.join(",");
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollElement,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    overscan: 8,
    scrollMargin,
    getItemKey: index => itemKey(items[index]),
    rangeExtractor: React.useCallback((range: Range) => projectRowIndexes(range, keep), [keepKey]),
  });
  const rows = virtualizer.getVirtualItems();
  const spacers = virtualSpacers(rows, virtualizer.getTotalSize(), scrollMargin);
  return <>
    <div ref={startRef} aria-hidden="true" />
    {rows.map((row, index) => <React.Fragment key={row.key}>
      {spacers.before[index] ? <div aria-hidden="true" style={{ height: spacers.before[index] }} /> : null}
      <div data-index={row.index} ref={virtualizer.measureElement} className="pb-px">{renderItem(items[row.index])}</div>
    </React.Fragment>)}
    <div aria-hidden="true" style={{ height: spacers.after }} />
  </>;
}
