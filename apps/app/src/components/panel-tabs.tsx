import * as React from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { Reorder, useReducedMotion } from "motion/react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { t } from "@/i18n"

type PanelTabListProps<Value> = Omit<
  React.ComponentProps<typeof Reorder.Group<Value, "div">>,
  "as" | "axis" | "onReorder" | "values"
> & {
  onReorder: (newOrder: Value[]) => void;
  values: Value[];
};

function PanelTabList<Value>({ className, ...props }: PanelTabListProps<Value>) {
  return (
    <Reorder.Group<Value, "div">
      as="div"
      axis="x"
      className={cn("lw-panel-tab-list flex min-w-0 items-center gap-1", className)}
      {...props}
    />
  );
}

function PanelTabItem({ className, ...props }: React.ComponentProps<typeof Reorder.Item>) {
  const reduceMotion = useReducedMotion();
  return (
    <Reorder.Item
      as="div"
      layout="position"
      transition={reduceMotion ? { duration: 0 } : { type: "spring", stiffness: 420, damping: 36 }}
      dragElastic={0}
      dragListener={false}
      className={cn("lw-panel-tab-item group relative w-40 min-w-28 shrink", className)}
      {...props}
    />
  );
}

/**
 * The scrolling viewport around a PanelTabList (its direct parent). Tabs shrink
 * first; once they no longer fit, the wheel scrolls sideways and arrows appear
 * at the hidden ends.
 */
function PanelTabScroller({ children }: { children: React.ReactNode }) {
  const strip = React.useRef<HTMLDivElement>(null);
  const viewport = React.useRef<HTMLDivElement>(null);
  const reduceMotion = useReducedMotion();
  const [hidden, setHidden] = React.useState({ overflow: false, start: false, end: false });
  const update = React.useCallback(() => {
    const element = viewport.current;
    if (!element) return;
    const overflow = element.scrollWidth > element.clientWidth + 1;
    const start = element.scrollLeft > 1;
    const end = element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
    setHidden(previous => previous.overflow === overflow && previous.start === start && previous.end === end ? previous : { overflow, start, end });
  }, []);
  // Tabs open, close and rename on re-render; the pane resizes without one.
  React.useLayoutEffect(update);
  React.useEffect(() => {
    const bar = strip.current;
    const element = viewport.current;
    if (!bar || !element) return;
    const observer = new ResizeObserver(update);
    observer.observe(element);

    // React delegates wheel events passively. Handle the whole strip, including
    // the arrows and gaps, before a surrounding page can scroll vertically.
    const onWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey) return;
      const { deltaMode, deltaX, deltaY } = event;
      if (Math.abs(deltaY) <= Math.abs(deltaX) || element.scrollWidth <= element.clientWidth) return;

      // A line moves one tab height. Horizontal trackpad input stays native.
      const unit = deltaMode === WheelEvent.DOM_DELTA_LINE ? element.clientHeight
        : deltaMode === WheelEvent.DOM_DELTA_PAGE ? element.clientWidth : 1;
      event.preventDefault();
      element.scrollLeft += deltaY * unit;
    };
    bar.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      bar.removeEventListener("wheel", onWheel);
      observer.disconnect();
    };
  }, [update]);
  const scroll = (direction: -1 | 1) => {
    const element = viewport.current;
    element?.scrollBy({ left: direction * element.clientWidth * 0.8, behavior: reduceMotion ? "auto" : "smooth" });
  };
  const arrow = (direction: -1 | 1) => (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className="shrink-0 text-muted-foreground"
      aria-label={t(direction < 0 ? "panel_tabs.scroll_left" : "panel_tabs.scroll_right")}
      title={t(direction < 0 ? "panel_tabs.scroll_left" : "panel_tabs.scroll_right")}
      disabled={!(direction < 0 ? hidden.start : hidden.end)}
      onClick={() => scroll(direction)}
    >
      {direction < 0 ? <ChevronLeft /> : <ChevronRight />}
    </Button>
  );
  // Both arrows stay while the tabs overflow, so reaching an end never resizes the strip mid-scroll.
  return (
    <div ref={strip} className="flex min-w-0 items-center gap-1 self-stretch">
      {hidden.overflow && arrow(-1)}
      <div ref={viewport} className="no-scrollbar min-w-0 overflow-x-auto" onScroll={update}>
        {children}
      </div>
      {hidden.overflow && arrow(1)}
    </div>
  );
}

type PanelTabProps = Omit<React.ComponentProps<typeof Button>, "size" | "variant"> & {
  active?: boolean;
};

function PanelTab({ active, className, ...props }: PanelTabProps) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-pressed={active}
      className={cn(
        "h-8 w-full min-w-0 justify-start gap-2 rounded-lg border border-transparent px-2.5 pr-8 text-left text-xs font-normal text-muted-foreground hover:bg-background/70 hover:text-foreground",
        active && "border-[color-mix(in_srgb,var(--lw-border)_96%,var(--lw-text-primary))] bg-background font-medium text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:bg-background",
        className,
      )}
      {...props}
    />
  );
}

type PanelTabCloseProps = Omit<React.ComponentProps<typeof Button>, "children" | "size" | "title" | "variant"> & {
  active?: boolean;
  label: string;
  onClose: () => void;
};

function PanelTabClose({
  active,
  className,
  label,
  onClick,
  onClose,
  onPointerDown,
  ...props
}: PanelTabCloseProps) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className={cn(
        "absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100",
        active && "opacity-100 hover:bg-muted hover:text-foreground",
        className,
      )}
      title={t("panel_tabs.close_tab")}
      aria-label={t("panel_tabs.close_tab_named", { label })}
      onClick={(event) => {
        event.stopPropagation();
        onClick?.(event);

        if (!event.defaultPrevented) {
          onClose();
        }
      }}
      onPointerDown={(event) => {
        event.stopPropagation();
        onPointerDown?.(event);
      }}
      {...props}
    >
      <X />
    </Button>
  );
}

export { PanelTabList, PanelTabItem, PanelTabScroller, PanelTab, PanelTabClose };
