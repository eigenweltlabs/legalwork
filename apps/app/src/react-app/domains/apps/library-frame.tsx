import type { ReactNode, Ref } from "react";
import { ChevronLeft, Search, type LucideIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { LibrarySwitch, type LibraryPlace } from "./library-switch";

/**
 * The frame the App library and Integrations share: a sidebar with the switch
 * at its top, the page on the right. Both draw it the same way, so the switch
 * and the page's top stay put when switching between them.
 */
export function LibraryFrame({ current, search, children, page, mainRef, testId }: {
  current: LibraryPlace;
  /** A search field under the switch. */
  search?: ReactNode;
  /** What the sidebar lists, under the switch (and search field). */
  children: ReactNode;
  page: ReactNode;
  mainRef?: Ref<HTMLElement>;
  testId?: string;
}) {
  return (
    <div className="@container/library h-full min-h-0 bg-background" data-testid={testId}>
      <div className="flex h-full min-h-0 flex-col @3xl/library:flex-row">
        <aside className="flex shrink-0 flex-col gap-3 border-b border-border/70 bg-muted/30 p-3 @3xl/library:w-56 @3xl/library:overflow-y-auto @3xl/library:border-b-0 @3xl/library:border-e">
          <LibrarySwitch current={current} />
          {search}
          {children}
        </aside>
        <main ref={mainRef} className="@container min-h-0 min-w-0 flex-1 overflow-auto">
          <div className="lw-page-content lw-page-top flex flex-col gap-7 pb-12">{page}</div>
        </main>
      </div>
    </div>
  );
}

export function LibrarySearch({ value, onChange, label }: { value: string; onChange: (value: string) => void; label: string }) {
  return (
    <div className="relative">
      <Search aria-hidden className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input type="search" value={value} onChange={(event) => onChange(event.target.value)} placeholder={label} aria-label={label} className="h-8 rounded-lg ps-8" />
    </div>
  );
}

/** A group's label in the sections; hidden while the sections run across the top of a narrow window. */
export function LibraryGroup({ label }: { label: string }) {
  return <p className="hidden px-2.5 pb-0.5 pt-3 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground/80 first:pt-1 @3xl/library:block">{label}</p>;
}

/** One section, or one entry of a list in the sections. `media` is a picture of its own in place of the icon. */
export function LibraryLink({ active, onSelect, icon: Icon, media, label, title, badge }: {
  active: boolean;
  onSelect: () => void;
  icon?: LucideIcon;
  media?: ReactNode;
  label: string;
  title?: string;
  badge?: ReactNode;
}) {
  return (
    <button type="button" aria-current={active ? "page" : undefined} title={title} onClick={onSelect}
      className={cn(
        "flex h-9 shrink-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/30 @3xl/library:w-full",
        active ? "bg-foreground/[0.08] font-medium text-foreground" : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
      )}>
      {media ?? (Icon ? <Icon aria-hidden className="size-[18px] shrink-0" strokeWidth={1.6} /> : null)}
      <span className="truncate">{label}</span>
      {badge}
    </button>
  );
}

export function LibraryBack({ onBack }: { onBack: () => void }) {
  return (
    <Button variant="secondary" size="icon-sm" className="rounded-full" aria-label={t("common.back")} title={t("common.back")} onClick={onBack}>
      <ChevronLeft className="rtl:rotate-180" />
    </Button>
  );
}

/** A page's large title, with what can be done on it to the right. */
export function LibraryTitle({ title, description, action, onBack }: { title: string; description?: string; action?: ReactNode; onBack?: () => void }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="min-w-0">
        {onBack ? <div className="mb-4"><LibraryBack onBack={onBack} /></div> : null}
        <h1 className="text-[30px] font-bold leading-tight tracking-[-0.035em]">{title}</h1>
        {description ? <p className="mt-1 max-w-prose text-sm leading-relaxed text-muted-foreground">{description}</p> : null}
      </div>
      {action}
    </header>
  );
}
