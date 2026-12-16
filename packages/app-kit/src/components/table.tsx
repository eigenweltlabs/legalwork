import type { ReactNode } from "react";
import { cn } from "../sdk/format";

/** A plain table for data the app computed itself. It scrolls sideways in a narrow frame. */
export function Table({ children }: { children?: ReactNode }) {
  return (
    <div className="w-full min-w-0 overflow-x-auto rounded-[var(--lw-radius-xl)] border border-border bg-card">
      <table className="w-full caption-bottom border-collapse text-sm">{children}</table>
    </div>
  );
}

export function TableHeader({ children }: { children?: ReactNode }) {
  return <thead className="[&_tr]:border-b [&_tr]:border-border [&_tr]:hover:bg-transparent">{children}</thead>;
}

export function TableBody({ children }: { children?: ReactNode }) {
  return <tbody className="[&_tr:last-child]:border-0">{children}</tbody>;
}

export function TableRow({ onClick, children }: { onClick?: () => void; children?: ReactNode }) {
  return (
    <tr onClick={onClick && (() => onClick())} className={cn("border-b border-border transition-colors hover:bg-muted/50", onClick && "cursor-pointer")}>
      {children}
    </tr>
  );
}

export const tableHeadClass = "h-10 px-3 align-middle text-xs font-medium whitespace-nowrap text-muted-foreground";
export const tableCellClass = "px-3 py-2.5 align-middle";

export function TableHead({ align = "left", children }: { align?: "left" | "right"; children?: ReactNode }) {
  return <th scope="col" className={cn(tableHeadClass, align === "right" ? "text-end" : "text-start")}>{children}</th>;
}

export function TableCell({ align = "left", children }: { align?: "left" | "right"; children?: ReactNode }) {
  return <td className={cn(tableCellClass, align === "right" ? "text-end tabular-nums" : "text-start")}>{children}</td>;
}
