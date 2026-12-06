import * as React from "react"
import { defaultRangeExtractor, useVirtualizer, type Range, type VirtualItem } from "@tanstack/react-virtual"

import { getSessionScrollState, useSessionScrollStore } from "@/react-app/domains/session/surface/scroll-store"

/**
 * A long chat keeps only the rows near the viewport in the DOM. Rendering
 * every loaded message made each streamed update, scroll step and history
 * page lay out and paint hundreds of rows.
 */

const revealers = new WeakMap<HTMLElement, (messageId: string) => boolean>()

/** Scrolls an unmounted message into the rendered range. False when it is not loaded. */
export function revealTranscriptMessage(container: HTMLElement, messageId: string) {
  return revealers.get(container)?.(messageId) ?? false
}

export const VIRTUAL_TRANSCRIPT_ATTRIBUTE = "data-virtual-transcript"
export const TRANSCRIPT_TAIL_ATTRIBUTE = "data-transcript-tail"

const ROW_GAP_PX = 8
const OVERSCAN_ROWS = 4

type VirtualTranscriptProps<T> = {
  items: T[]
  scrollRef: React.RefObject<HTMLDivElement | null>
  sessionId: string
  itemKey: (item: T) => string
  messageIds: (item: T) => string[]
  estimateSize: (item: T) => number
  renderItem: (item: T) => React.ReactNode
}

/** Index range of the rows that hold the current text selection. */
function useSelectedRows(list: React.RefObject<HTMLDivElement | null>) {
  const [rows, setRows] = React.useState<readonly [number, number] | null>(null)
  React.useEffect(() => {
    const rowOf = (node: Node | null) => {
      const element = node instanceof Element ? node : node?.parentElement
      const row = element?.closest<HTMLElement>("[data-transcript-row]")
      return row && list.current?.contains(row) ? Number(row.dataset.transcriptRow) : null
    }
    const update = () => {
      const selection = document.getSelection()
      const anchor = selection && !selection.isCollapsed ? rowOf(selection.anchorNode) : null
      const focus = selection && !selection.isCollapsed ? rowOf(selection.focusNode) : null
      const next = anchor === null || focus === null ? null : [Math.min(anchor, focus), Math.max(anchor, focus)] as const
      setRows(current => current?.[0] === next?.[0] && current?.[1] === next?.[1] ? current : next)
    }
    document.addEventListener("selectionchange", update)
    return () => document.removeEventListener("selectionchange", update)
  }, [list])
  return rows
}

export function VirtualTranscript<T>({ items, scrollRef, sessionId, itemKey, messageIds, estimateSize, renderItem }: VirtualTranscriptProps<T>) {
  const listRef = React.useRef<HTMLDivElement>(null)
  const selected = useSelectedRows(listRef)
  // Distance of the list from the top of the scrolled content (padding).
  const [scrollMargin, setScrollMargin] = React.useState(0)
  React.useLayoutEffect(() => {
    if (listRef.current) setScrollMargin(listRef.current.offsetTop)
  }, [sessionId])
  const latest = React.useRef({ items, itemKey, messageIds, estimateSize })
  latest.current = { items, itemKey, messageIds, estimateSize }

  const rangeExtractor = React.useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range)
    if (!selected) return indexes
    // Rows of a selection stay mounted, so it survives scrolling and copies whole.
    const kept = new Set(indexes)
    for (let index = selected[0]; index <= Math.min(selected[1], range.count - 1); index += 1) kept.add(index)
    return [...kept].sort((a, b) => a - b)
  }, [selected])

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: index => latest.current.itemKey(latest.current.items[index]!),
    estimateSize: index => latest.current.estimateSize(latest.current.items[index]!),
    gap: ROW_GAP_PX,
    overscan: OVERSCAN_ROWS,
    scrollMargin,
    rangeExtractor,
    // Open at the newest message (or at the saved reading position): the end
    // is rendered first instead of the first rows of the window.
    initialOffset: () => {
      const saved = getSessionScrollState(useSessionScrollStore.getState().sessions, sessionId)
      return saved.mode === "manual" ? saved.scrollTop : Number.MAX_SAFE_INTEGER
    },
    // Scroll events update the range in a normal render instead of a
    // synchronous one inside each event.
    useFlushSync: false,
  })
  // Only rows wholly above the viewport move the view when they are measured;
  // a tool card expanding in sight grows downwards like ordinary content.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
    item.end <= (instance.scrollOffset ?? 0)

  React.useEffect(() => {
    const container = scrollRef.current
    if (!container) return
    revealers.set(container, (messageId) => {
      const index = latest.current.items.findIndex(item => latest.current.messageIds(item).includes(messageId))
      if (index < 0) return false
      virtualizer.scrollToIndex(index, { align: "start" })
      return true
    })
    return () => { revealers.delete(container) }
  }, [scrollRef, virtualizer])

  // Rows inserted or removed above the view (an older history page, a reset
  // to the latest page) keep the row the reader is looking at in place.
  const previous = React.useRef<{ keys: string[]; measurements: VirtualItem[] } | null>(null)
  React.useLayoutEffect(() => {
    const keys = items.map(item => itemKey(item))
    const before = previous.current
    previous.current = { keys, measurements: virtualizer.measurementsCache }
    const container = scrollRef.current
    if (!before || !container || before.keys[0] === keys[0] || keys.length === 0) return
    if (getSessionScrollState(useSessionScrollStore.getState().sessions, sessionId).mode !== "manual") return
    const offset = container.scrollTop
    const index = new Map(keys.map((key, position) => [key, position]))
    const anchor = before.measurements.find(item => item.end > offset && index.has(String(item.key)))
    if (!anchor) return
    const now = virtualizer.measurementsCache[index.get(String(anchor.key)) ?? -1]
    if (now && now.start !== anchor.start) container.scrollTop = offset + now.start - anchor.start
  }, [items, itemKey, scrollRef, sessionId, virtualizer])

  const rows = virtualizer.getVirtualItems()
  const lastIndex = items.length - 1
  return (
    <div
      ref={listRef}
      {...{ [VIRTUAL_TRANSCRIPT_ATTRIBUTE]: "" }}
      className="relative w-full [overflow-anchor:none]"
      style={{ height: virtualizer.getTotalSize() }}
    >
      {rows.map(row => (
        <div
          key={row.key}
          data-index={row.index}
          data-transcript-row={row.index}
          ref={virtualizer.measureElement}
          className="absolute inset-x-0 top-0"
          style={{ transform: `translateY(${row.start - scrollMargin}px)` }}
          {...(row.index === lastIndex ? { [TRANSCRIPT_TAIL_ATTRIBUTE]: "" } : {})}
        >
          {renderItem(items[row.index]!)}
        </div>
      ))}
    </div>
  )
}
