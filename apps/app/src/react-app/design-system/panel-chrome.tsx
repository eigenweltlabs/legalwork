import { type ReactNode } from "react";
import { createPortal } from "react-dom";

import { cn } from "@/lib/utils";
import { IconTile } from "./surface";

type PanelHeaderProps = {
  title: string;
  titleContent?: ReactNode;
  /** Sits right after the title and takes the free space instead of it. */
  afterTitle?: ReactNode;
  icon?: ReactNode;
  meta?: ReactNode;
  children?: ReactNode;
  className?: string;
  wrapActions?: boolean;
  headerTarget?: HTMLElement | null;
};

/** Keep panel controls with their owning component while placing them in window chrome. */
export function PanelHeaderPortal({ target, children }: { target?: HTMLElement | null; children: ReactNode }) {
  return target ? createPortal(children, target) : children;
}

/** Shared compact chrome for file browsers and document previews. */
export function PanelHeader({ title, titleContent, afterTitle, icon, meta, children, className, wrapActions = false, headerTarget }: PanelHeaderProps) {
  return (
    <PanelHeaderPortal target={headerTarget}>
      <div className={cn("@container/panel-header shrink-0 titlebar-no-drag", headerTarget ? "h-full" : "bg-background/80 backdrop-blur-xl", className)}>
        <div className={cn(
          "flex h-(--lw-panel-toolbar-height) items-center gap-2 border-b border-border/70 pe-2 ps-4",
          headerTarget && "h-full border-b-0 ps-3 [&>svg]:size-4 [&>.lw-folder-icon]:size-4",
          // One line: when crowded the title gives way first, down to the icon, then the row scrolls sideways.
          wrapActions && !headerTarget && "no-scrollbar overflow-x-auto overflow-y-hidden [&>*]:shrink-0 [&>h2]:shrink",
        )}>
          {icon}
          <h2 className={cn("min-w-0 truncate text-[13px]", !afterTitle && "flex-1", "font-semibold tracking-[-0.01em] text-foreground")} title={title}>{titleContent ?? title}</h2>
          {afterTitle}
          {meta ? <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{meta}</span> : null}
          {children ? (
            <div className={cn(
              "flex shrink-0 items-center gap-0.5",
              wrapActions && !headerTarget && "ms-auto",
            )}>{children}</div>
          ) : null}
        </div>
      </div>
    </PanelHeaderPortal>
  );
}

type PanelEmptyStateProps = {
  icon: ReactNode;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
};

export function PanelEmptyState({ icon, title, description, children }: PanelEmptyStateProps) {
  return (
    <div className="flex h-full min-h-48 flex-1 flex-col items-center justify-center gap-4 px-7 py-10 text-center">
      <IconTile size="lg" variant="glass">{icon}</IconTile>
      <div className="max-w-64 space-y-1.5">
        <p className="text-[13px] font-medium text-foreground">{title}</p>
        {description ? <p className="text-xs leading-5 text-muted-foreground">{description}</p> : null}
      </div>
      {children}
    </div>
  );
}
