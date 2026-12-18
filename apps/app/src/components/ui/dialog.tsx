import * as React from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog"

import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { XIcon } from "lucide-react"
import { t } from "@/i18n";

function Dialog({ ...props }: DialogPrimitive.Root.Props) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />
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

/**
 * A flyout opens out of a side panel instead of the middle of the window: its
 * right edge beside the panel (the closest `data-flyout-edge`), level with the
 * row it came from, and kept inside the window.
 */
function useFlyoutPlacement(from: HTMLElement | null | undefined, popup: HTMLDivElement | null) {
  const [style, setStyle] = React.useState<React.CSSProperties>()
  React.useLayoutEffect(() => {
    if (!from || !popup) return
    const gap = 8
    const place = () => {
      const edge = (from.closest("[data-flyout-edge]") ?? from).getBoundingClientRect()
      const height = popup.offsetHeight
      setStyle({
        top: Math.max(gap, Math.min(from.getBoundingClientRect().top - gap, window.innerHeight - height - gap)),
        left: "auto",
        right: window.innerWidth - edge.left + gap,
        maxWidth: edge.left - 2 * gap,
        maxHeight: window.innerHeight - 2 * gap,
      })
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(popup)
    window.addEventListener("resize", place)
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", place)
    }
  }, [from, popup])
  return style
}

function DialogContent({
  className,
  portalClassName,
  keepMounted,
  container,
  flyout,
  ref,
  style,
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
  /** The row of a side panel the dialog opens out of, beside the panel, instead of in the middle. */
  flyout?: HTMLElement | null
  ref?: React.Ref<HTMLDivElement>
}) {
  const [popup, setPopup] = React.useState<HTMLDivElement | null>(null)
  const placement = useFlyoutPlacement(flyout, popup)
  const setRef = React.useCallback((node: HTMLDivElement | null) => {
    setPopup(node)
    if (typeof ref === "function") ref(node)
    else if (ref) ref.current = node
  }, [ref])
  return (
    <DialogPortal className={portalClassName} keepMounted={keepMounted} container={container}>
      <DialogOverlay scoped={Boolean(container)} className={cn(flyout && "bg-transparent backdrop-blur-none")} />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        ref={setRef}
        className={cn(
          "lw-popover fixed top-1/2 start-1/2 z-50 grid w-[calc(100%-2rem)] max-w-md -translate-x-1/2 rtl:translate-x-1/2 -translate-y-1/2 gap-6 overflow-hidden rounded-[var(--lw-radius-3xl)] border border-border bg-[var(--lw-glass-strong)] p-6 text-sm text-popover-foreground outline-none transition-[opacity,transform,scale] duration-[var(--lw-duration-slow)] ease-[var(--lw-ease-out)] sm:max-w-md data-starting-style:opacity-0 data-starting-style:scale-[0.98] data-ending-style:opacity-0 data-ending-style:scale-[0.98] motion-reduce:transition-none",
          container && "absolute",
          className,
          flyout && "translate-x-0 translate-y-0 rtl:translate-x-0 shadow-xl transition-[opacity,translate] data-starting-style:translate-x-2 data-starting-style:scale-100 data-ending-style:translate-x-2 data-ending-style:scale-100",
          flyout && !placement && "invisible"
        )}
        style={placement && typeof style !== "function" ? { ...style, ...placement } : style}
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
