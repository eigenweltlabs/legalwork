import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * One line of the project details sidebar, the same in every section: a muted
 * icon, the text, and a muted label at the end. A row that opens something
 * without a label ends in a chevron. Without an icon the text still lines up.
 */
export function DetailsRow(props: {
  icon?: ReactNode;
  label: ReactNode;
  title?: string;
  detail?: ReactNode;
  /** Gets the row, for what opens out of it. */
  onClick?: (row: HTMLElement) => void;
  disabled?: boolean;
  /** The row opens a dialog. */
  dialog?: boolean;
  /** An empty or loading line. */
  muted?: boolean;
  className?: string;
}) {
  const content = <>
    <span aria-hidden className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4">{props.icon}</span>
    <span className={cn("min-w-0 flex-1 truncate", props.muted && "text-muted-foreground")} title={props.title}>{props.label}</span>
    {props.detail !== undefined ? <span className="shrink-0 text-xs text-muted-foreground">{props.detail}</span>
      : props.onClick ? <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden /> : null}
  </>;
  const className = cn("flex h-8 w-full min-w-0 items-center gap-2.5 rounded-md px-2 text-left text-[13px]", props.className);
  return props.onClick
    ? <button type="button" className={cn(className, "hover:bg-muted disabled:opacity-60")} disabled={props.disabled} aria-haspopup={props.dialog ? "dialog" : undefined} onClick={event => props.onClick?.(event.currentTarget)}>{content}</button>
    : <div className={className}>{content}</div>;
}
