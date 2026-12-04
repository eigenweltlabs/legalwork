import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { Tabs as BaseTabs } from "@base-ui/react/tabs";
import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import { X } from "lucide-react";
import { type ReactNode, isValidElement } from "react";
import { useStrings } from "../i18n";
import { cn } from "../sdk/format";
import { fieldActionClass } from "./styles";

/** A hint on hover and focus. */
export function Tooltip({ content, children }: { content: ReactNode; children?: ReactNode }) {
  // A DOM element carries the hover and focus handlers itself. Anything else (a kit Button calls its onClick
  // without the event Base UI's handlers read) gets a wrapper, which hears focus within it as well.
  const direct = isValidElement(children) && typeof children.type === "string";
  return (
    <BaseTooltip.Root>
      <BaseTooltip.Trigger render={direct ? children : <span className="inline-flex max-w-full" />}>{direct ? undefined : children}</BaseTooltip.Trigger>
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner side="top" sideOffset={6} className="isolate z-50">
          <BaseTooltip.Popup className="w-fit max-w-[min(20rem,var(--available-width))] origin-(--transform-origin) rounded-[var(--lw-radius-md)] bg-foreground px-2.5 py-1.5 text-xs leading-relaxed text-background shadow-sm transition-[opacity,scale] duration-[var(--lw-duration-fast)] ease-[var(--lw-ease-out)] data-starting-style:scale-[0.98] data-starting-style:opacity-0 data-ending-style:scale-[0.98] data-ending-style:opacity-0 motion-reduce:transition-none">
            {content}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}

const DIALOG_SIZES = { sm: "max-w-sm", md: "max-w-lg", lg: "max-w-2xl" };

/** A modal inside the app's frame. Tall content scrolls between the heading and the footer. */
export function Dialog({ open, onOpenChange, title, description, footer, size = "md", children }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; description?: string; footer?: ReactNode;
  size?: keyof typeof DIALOG_SIZES; children?: ReactNode;
}) {
  const t = useStrings();
  return (
    <BaseDialog.Root open={open === true} onOpenChange={(next) => onOpenChange(next)}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="fixed inset-0 z-50 bg-overlay backdrop-blur-[3px] transition-opacity duration-[var(--lw-duration-slow)] ease-[var(--lw-ease-out)] data-starting-style:opacity-0 data-ending-style:opacity-0 motion-reduce:transition-none" />
        <BaseDialog.Popup className={cn(
          "lw-popover fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[var(--lw-radius-3xl)] border border-border text-sm text-popover-foreground outline-none transition-[opacity,scale] duration-[var(--lw-duration-slow)] ease-[var(--lw-ease-out)] data-starting-style:scale-[0.98] data-starting-style:opacity-0 data-ending-style:scale-[0.98] data-ending-style:opacity-0 motion-reduce:transition-none",
          DIALOG_SIZES[size],
        )}>
          <div className="flex items-start gap-3 px-5 pt-5">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <BaseDialog.Title className="font-heading text-lg leading-snug font-medium tracking-[-0.02em]">{title}</BaseDialog.Title>
              {description && <BaseDialog.Description className="text-sm leading-relaxed text-muted-foreground">{description}</BaseDialog.Description>}
            </div>
            <BaseDialog.Close aria-label={t.close} className={cn(fieldActionClass, "-me-1 size-7")}><X aria-hidden="true" /></BaseDialog.Close>
          </div>
          {children === undefined || children === null ? <div className="h-4 shrink-0" /> : <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>}
          {footer && <div className="flex flex-col-reverse gap-2 border-t border-border bg-muted/20 px-5 py-3 sm:flex-row sm:justify-end">{footer}</div>}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}

/** Switches between panels. Uncontrolled unless `value` is given. */
export function Tabs({ tabs, value, onChange }: { tabs: { id: string; label: string; content: ReactNode }[]; value?: string; onChange?: (id: string) => void }) {
  return (
    <BaseTabs.Root {...(value === undefined ? { defaultValue: tabs[0]?.id } : { value })} onValueChange={(next) => onChange?.(String(next))} className="flex min-w-0 flex-col gap-4">
      <div className="-mx-1 overflow-x-auto px-1">
        <BaseTabs.List className="inline-flex h-9 w-fit items-center gap-1 rounded-[var(--lw-radius-xl)] border border-border/60 bg-muted/65 p-1 text-muted-foreground">
          {tabs.map((tab) => (
            <BaseTabs.Tab key={tab.id} value={tab.id}
              className="inline-flex h-full items-center justify-center rounded-[var(--lw-radius-md)] border border-transparent px-3 text-sm font-medium whitespace-nowrap text-muted-foreground outline-none transition-[background-color,border-color,color,box-shadow] duration-[var(--lw-duration-fast)] ease-[var(--lw-ease-out)] select-none hover:text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 data-active:border-border/70 data-active:bg-background data-active:text-foreground motion-reduce:transition-none">
              {tab.label}
            </BaseTabs.Tab>
          ))}
        </BaseTabs.List>
      </div>
      {tabs.map((tab) => <BaseTabs.Panel key={tab.id} value={tab.id} className="min-w-0 outline-none">{tab.content}</BaseTabs.Panel>)}
    </BaseTabs.Root>
  );
}
