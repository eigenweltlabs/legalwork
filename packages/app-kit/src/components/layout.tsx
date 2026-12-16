import { LoaderCircle } from "lucide-react";
import type { ReactNode } from "react";
import { useStrings } from "../i18n";
import { cn } from "../sdk/format";
import type { IconName, Tone } from "../types";
import { Icon } from "./icon";

const PAGE_WIDTHS = { narrow: "max-w-2xl", default: "max-w-5xl", wide: "max-w-[72rem]", full: "max-w-none" };

/** The app's outer frame: the one place that scrolls. */
export function Page({ title, description, actions, width = "default", children }: {
  title: string; description?: string; actions?: ReactNode; width?: keyof typeof PAGE_WIDTHS; children?: ReactNode;
}) {
  return (
    <div className="h-full overflow-x-hidden overflow-y-auto">
      <div className={cn("mx-auto flex min-h-full w-full min-w-0 flex-col gap-6 px-4 py-6 sm:px-6 sm:py-8", PAGE_WIDTHS[width])}>
        <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="min-w-0 flex-1 basis-56">
            <h1 className="font-heading text-xl leading-tight font-semibold text-foreground sm:text-2xl">{title}</h1>
            {description && <p className="mt-1.5 max-w-prose text-sm leading-relaxed text-muted-foreground">{description}</p>}
          </div>
          {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
        </header>
        <div className="flex min-w-0 flex-1 flex-col gap-6">{children}</div>
      </div>
    </div>
  );
}

export function Section({ title, description, actions, children }: { title?: string; description?: string; actions?: ReactNode; children?: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-3">
      {(title || description || actions) && (
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
          <div className="min-w-0 flex-1 basis-48">
            {title && <h2 className="font-heading text-base font-medium tracking-[-0.015em] text-foreground">{title}</h2>}
            {description && <p className="mt-0.5 text-sm leading-relaxed text-muted-foreground">{description}</p>}
          </div>
          {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

const GAPS = { 1: "gap-1", 2: "gap-2", 3: "gap-3", 4: "gap-4", 6: "gap-6", 8: "gap-8" };
const ALIGN = { start: "items-start", center: "items-center", end: "items-end", stretch: "items-stretch" };
const JUSTIFY = { start: "justify-start", center: "justify-center", end: "justify-end", between: "justify-between" };

export function Stack({ direction = "column", gap = 4, align, justify, wrap, className, children }: {
  direction?: "column" | "row"; gap?: keyof typeof GAPS; align?: keyof typeof ALIGN; justify?: keyof typeof JUSTIFY;
  wrap?: boolean; className?: string; children?: ReactNode;
}) {
  return (
    <div className={cn("flex min-w-0", direction === "row" ? "flex-row" : "flex-col", GAPS[gap], align && ALIGN[align], justify && JUSTIFY[justify], wrap && "flex-wrap", className)}>
      {children}
    </div>
  );
}

// The frame is as wide as its pane, so these breakpoints follow the pane: a project tab gets one column.
const COLUMNS = { 1: "grid-cols-1", 2: "grid-cols-1 sm:grid-cols-2", 3: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3", 4: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4" };

export function Grid({ columns = 2, gap = 4, className, children }: { columns?: keyof typeof COLUMNS; gap?: 2 | 3 | 4 | 6; className?: string; children?: ReactNode }) {
  return <div className={cn("grid min-w-0 *:min-w-0", COLUMNS[columns], GAPS[gap], className)}>{children}</div>;
}

export function Card({ className, children }: { className?: string; children?: ReactNode }) {
  return <div className={cn("lw-panel flex min-w-0 flex-col gap-4 rounded-[var(--lw-radius-2xl)] border border-border bg-card py-5 text-sm text-card-foreground", className)}>{children}</div>;
}

export function CardHeader({ children }: { children?: ReactNode }) {
  return <div className="flex flex-col gap-1 px-5">{children}</div>;
}

export function CardTitle({ children }: { children?: ReactNode }) {
  return <div className="font-heading text-base font-medium tracking-[-0.015em]">{children}</div>;
}

export function CardDescription({ children }: { children?: ReactNode }) {
  return <div className="text-sm leading-relaxed text-muted-foreground">{children}</div>;
}

export function CardContent({ className, children }: { className?: string; children?: ReactNode }) {
  return <div className={cn("min-w-0 px-5", className)}>{children}</div>;
}

export function CardFooter({ children }: { children?: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2 px-5">{children}</div>;
}

export function Separator() {
  return <div role="separator" className="h-px w-full shrink-0 bg-border" />;
}

export function Empty({ title, description, icon = "inbox", action }: { title: string; description?: string; icon?: IconName; action?: ReactNode }) {
  return (
    <div className="flex w-full min-w-0 flex-col items-center justify-center gap-4 rounded-[var(--lw-radius-2xl)] border border-border bg-muted/15 p-8 text-center text-balance">
      <div className="lw-icon-tile flex size-11 shrink-0 items-center justify-center rounded-[var(--lw-radius-xl)] border border-border text-muted-foreground">
        <Icon name={icon} size={20} />
      </div>
      <div className="flex max-w-sm flex-col items-center gap-1.5">
        <div className="font-heading text-base font-medium tracking-[-0.015em]">{title}</div>
        {description && <div className="text-sm leading-relaxed text-muted-foreground">{description}</div>}
      </div>
      {action}
    </div>
  );
}

type AlertTone = "info" | "success" | "warning" | "danger";
const ALERT_TONES: Record<AlertTone, { icon: IconName; frame: string; title: string }> = {
  info: { icon: "info", frame: "border-border", title: "text-foreground" },
  success: { icon: "check-circle", frame: "border-success/30", title: "text-success-ink" },
  warning: { icon: "alert-triangle", frame: "border-warning/35", title: "text-warning-ink" },
  danger: { icon: "x-circle", frame: "border-destructive/30", title: "text-danger-ink" },
};

export function Alert({ tone = "info", title, children }: { tone?: AlertTone; title: string; children?: ReactNode }) {
  const look = ALERT_TONES[tone];
  return (
    <div role={tone === "danger" || tone === "warning" ? "alert" : "status"}
      className={cn("grid w-full min-w-0 grid-cols-[auto_1fr] gap-x-2.5 gap-y-1 rounded-[var(--lw-radius-xl)] border bg-card px-4 py-3 text-start text-sm", look.frame)}>
      <Icon name={look.icon} className={cn("mt-0.5", look.title)} />
      <div className={cn("min-w-0 font-medium", look.title)}>{title}</div>
      {children !== undefined && children !== null && children !== false && (
        <div className="col-start-2 flex min-w-0 flex-col items-start gap-2 text-sm leading-relaxed text-muted-foreground">{children}</div>
      )}
    </div>
  );
}

const BADGE_TONES: Record<Tone, string> = {
  neutral: "border-border bg-transparent text-muted-foreground",
  info: "bg-brand-soft text-foreground",
  success: "bg-success-soft text-success-ink",
  warning: "bg-warning-soft text-warning-ink",
  danger: "bg-danger-soft text-danger-ink",
};

export function Badge({ tone = "neutral", children }: { tone?: Tone; children?: ReactNode }) {
  return (
    <span className={cn("inline-flex h-5 w-fit max-w-full shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border border-transparent px-2 text-xs font-medium whitespace-nowrap", BADGE_TONES[tone])}>
      {children}
    </span>
  );
}

export function Spinner({ label }: { label?: string }) {
  const t = useStrings();
  return (
    <span role="status" className="inline-flex items-center gap-2 text-sm text-muted-foreground">
      <LoaderCircle aria-hidden="true" className="size-4 shrink-0 motion-safe:animate-spin" />
      {label ?? <span className="sr-only">{t.loading}</span>}
    </span>
  );
}

/** A grey bar where content is on its way. */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cn("rounded-[var(--lw-radius-md)] bg-muted motion-safe:animate-pulse", className)} />;
}
