import { createContext, use, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DialogPage } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";

/** A titled part of the details sidebar. */
export function DetailsSection({ title, action, className, children }: { title: string; action?: ReactNode; className?: string; children: ReactNode }) {
  return <section aria-label={title} className={cn("border-t border-border/70 px-3 py-3", className)}>
    <div className="flex h-7 items-center gap-1 pb-1 ps-2 pe-1">
      <h3 className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">{title}</h3>
      {action}
    </div>
    {children}
  </section>;
}

/** A section of a details page, inside the page's padding, drawn like the sidebar's own sections. */
export function PageSection(props: { title: string; action?: ReactNode; className?: string; children: ReactNode }) {
  return <DetailsSection {...props} className={cn("-mx-5 pb-0", props.className)} />;
}

/** Opens a page in the project details sidebar in place of its sections; null goes back. */
const DetailsPagesContext = createContext<((page: ReactNode) => void) | null>(null);
export const DetailsPages = DetailsPagesContext.Provider;
/** Null outside the details sidebar: there the same thing opens as a dialog. */
export function useDetailsPage() {
  return use(DetailsPagesContext);
}

/**
 * A page of the details sidebar with a back button. The dialog in it shows as
 * the page (DialogPage), so what opens from the details stays in the sidebar.
 */
export function DetailsPage({ onBack, children }: { onBack: () => void; children: ReactNode }) {
  return <div className="flex min-h-0 flex-1 flex-col" onKeyDown={event => {
    // Not an Escape meant for a menu or dialog the page opened: those are elsewhere in the document.
    if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing && event.target instanceof Node && event.currentTarget.contains(event.target)) {
      event.preventDefault(); onBack();
    }
  }}>
    <div className="flex h-12 shrink-0 items-center border-b border-border/70 px-3">
      <Button variant="ghost" size="sm" className="gap-1 ps-1.5 text-[13px] text-muted-foreground" onClick={onBack}>
        <ChevronLeft />{t("common.back")}
      </Button>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto"><DialogPage onClose={onBack}>{children}</DialogPage></div>
  </div>;
}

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
  onClick?: () => void;
  disabled?: boolean;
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
    ? <button type="button" className={cn(className, "hover:bg-muted disabled:opacity-60")} disabled={props.disabled} onClick={props.onClick}>{content}</button>
    : <div className={className}>{content}</div>;
}
