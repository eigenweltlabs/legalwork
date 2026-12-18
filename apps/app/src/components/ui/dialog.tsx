import * as React from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog"

import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { XIcon } from "lucide-react"
import { t } from "@/i18n";

/**
 * Inside DialogPage, a dialog is a page of a side panel instead of a window
 * over the app: `page` until its Dialog, `root` until its DialogContent,
 * `content` inside it. A dialog that page opens is a dialog again.
 */
const DialogPageContext = React.createContext<{ stage: "page" | "root" | "content"; close: () => void } | null>(null)

/** True inside a dialog shown as a page (DialogPage): it is drawn like the side panel then. */
function useDialogPage() {
  return React.use(DialogPageContext) !== null
}

/** Shows the dialog inside it as a page of a side panel; closing it goes back. */
function DialogPage({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  return <DialogPageContext.Provider value={{ stage: "page", close: onClose }}>{children}</DialogPageContext.Provider>
}

function Dialog({ ...props }: DialogPrimitive.Root.Props) {
  const page = React.use(DialogPageContext)
  if (page?.stage === "page") {
    const { children } = props
    return props.open === false ? null : <DialogPageContext.Provider value={{ stage: "root", close: page.close }}>
      {typeof children === "function" ? children({ payload: undefined }) : children}
    </DialogPageContext.Provider>
  }
  return <DialogPageContext.Provider value={null}><DialogPrimitive.Root data-slot="dialog" {...props} /></DialogPageContext.Provider>
}

function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({ ...props }: DialogPrimitive.Portal.Props) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({ ...props }: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  scoped = false,
  ...props
}: DialogPrimitive.Backdrop.Props & { scoped?: boolean }) {
  return (
    <DialogPrimitive.Backdrop
      data-slot="dialog-overlay"
      className={cn(
        "inset-0 isolate z-50",
        scoped ? "absolute" : "lw-overlay fixed bg-[var(--lw-overlay)] backdrop-blur-[3px] transition-opacity duration-[var(--lw-duration-slow)] ease-[var(--lw-ease-out)] data-starting-style:opacity-0 data-ending-style:opacity-0 motion-reduce:transition-none",
        className
      )}
      {...props}
    />
  )
}

function DialogContent({
  className,
  portalClassName,
  keepMounted,
  container,
  pageClassName,
  children,
  showCloseButton = true,
  ...props
}: DialogPrimitive.Popup.Props & {
  showCloseButton?: boolean
  /** Styles the portal container, including nested popups. */
  portalClassName?: string
  keepMounted?: boolean
  /** Constrain the backdrop and popup to a positioned workspace pane. */
  container?: DialogPrimitive.Portal.Props["container"]
  /** Its layout as a page of a side panel (DialogPage), instead of the window's. */
  pageClassName?: string
}) {
  const page = React.use(DialogPageContext)
  if (page?.stage === "root") {
    return (
      <DialogPageContext.Provider value={{ stage: "content", close: page.close }}>
        <div data-slot="dialog-content" className={cn("flex min-w-0 flex-col gap-3 px-5 py-4 text-[13px] [&>*]:min-w-0", pageClassName)}>{children}</div>
      </DialogPageContext.Provider>
    )
  }
  return (
    <DialogPortal className={portalClassName} keepMounted={keepMounted} container={container}>
      <DialogOverlay scoped={Boolean(container)} />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        className={cn(
          "lw-popover fixed top-1/2 start-1/2 z-50 grid w-[calc(100%-2rem)] max-w-md -translate-x-1/2 rtl:translate-x-1/2 -translate-y-1/2 gap-6 overflow-hidden rounded-[var(--lw-radius-3xl)] border border-border bg-[var(--lw-glass-strong)] p-6 text-sm text-popover-foreground outline-none transition-[opacity,transform,scale] duration-[var(--lw-duration-slow)] ease-[var(--lw-ease-out)] sm:max-w-md data-starting-style:opacity-0 data-starting-style:scale-[0.98] data-ending-style:opacity-0 data-ending-style:scale-[0.98] motion-reduce:transition-none",
          container && "absolute",
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            render={
              <Button
                variant="ghost"
                className="absolute top-4 end-4"
                size="icon-sm"
              />
            }
          >
            <XIcon
            />
            <span className="sr-only">{t("common.close")}</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-1.5", className)}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  const page = React.use(DialogPageContext)
  if (page?.stage === "content") {
    return (
      <div data-slot="dialog-footer" {...props}
        className={cn("flex flex-wrap items-center justify-end gap-2 border-t border-border/70 pt-3 [&_[data-slot=button]]:h-8 [&_[data-slot=button]]:px-3 [&_[data-slot=button]]:text-[13px]", className)}>
        {children}
        {showCloseButton && <Button variant="outline" onClick={page.close}>{t("common.close")}</Button>}
      </div>
    )
  }
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "-mx-6 -mb-6 flex flex-col-reverse gap-2 rounded-b-[var(--lw-radius-3xl)] border-t bg-muted/20 p-4 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close render={<Button variant="outline" />}>
          {t("common.close")}
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  const page = React.use(DialogPageContext)
  if (page?.stage === "content") {
    return <h2 data-slot="dialog-title" className="text-[15px] leading-snug font-semibold tracking-[-0.01em] [overflow-wrap:anywhere]">{props.children}</h2>
  }
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn(
        "font-heading text-lg leading-snug font-medium tracking-[-0.02em]",
        className
      )}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: DialogPrimitive.Description.Props) {
  const page = React.use(DialogPageContext)
  if (page?.stage === "content") {
    return <p data-slot="dialog-description" className="text-[13px] leading-relaxed text-muted-foreground">{props.children}</p>
  }
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        "text-sm leading-relaxed text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogPage,
  useDialogPage,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
