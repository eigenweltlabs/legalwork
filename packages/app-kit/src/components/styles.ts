// Class recipes the kit's controls share. They follow LegalWork's own
// components (apps/app/src/components/ui): white and graphite, fine borders,
// one focus treatment, colour only for status.

/** The look of anything the user types into or picks from. */
export const fieldClass =
  "lw-field w-full min-w-0 rounded-[var(--lw-radius-lg)] border border-border bg-background px-3 text-sm text-foreground outline-none transition-[border-color,background-color,box-shadow] duration-[var(--lw-duration-fast)] ease-[var(--lw-ease-out)] motion-reduce:transition-none placeholder:text-placeholder focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20 disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-muted/60 disabled:opacity-50 data-disabled:pointer-events-none data-disabled:bg-muted/60 data-disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/15";

/** The same look for a box that holds an input and more (chips, a currency, a clear button). */
export const fieldGroupClass =
  "lw-field w-full min-w-0 rounded-[var(--lw-radius-lg)] border border-border bg-background text-sm text-foreground transition-[border-color,background-color,box-shadow] duration-[var(--lw-duration-fast)] ease-[var(--lw-ease-out)] motion-reduce:transition-none focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20 has-disabled:pointer-events-none has-disabled:bg-muted/60 has-disabled:opacity-50 has-aria-invalid:border-destructive has-aria-invalid:ring-2 has-aria-invalid:ring-destructive/15";

/** A list that floats over the page: select, combobox, record picker. It stays inside the frame. */
export const popupClass =
  "lw-popover z-50 max-h-[min(var(--available-height),22rem)] min-w-(--anchor-width) max-w-(--available-width) origin-(--transform-origin) overflow-y-auto overscroll-contain rounded-[var(--lw-radius-xl)] border border-border p-1 text-sm text-popover-foreground outline-none transition-[opacity,scale] duration-[var(--lw-duration-fast)] ease-[var(--lw-ease-out)] data-starting-style:scale-[0.98] data-starting-style:opacity-0 data-ending-style:scale-[0.98] data-ending-style:opacity-0 motion-reduce:transition-none";

export const popupItemClass =
  "relative flex w-full min-w-0 cursor-default items-center gap-2 rounded-[var(--lw-radius-md)] px-2.5 py-1.5 text-sm outline-none select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0";

export const popupEmptyClass = "px-2.5 py-2 text-sm text-muted-foreground empty:hidden";

/** The small buttons inside a field: clear, open, remove a chip. */
export const fieldActionClass =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-[var(--lw-radius-sm)] text-muted-foreground outline-none transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30 [&_svg]:size-3.5";

export const chipClass =
  "inline-flex h-6 max-w-full min-w-0 items-center gap-0.5 rounded-[var(--lw-radius-sm)] border border-border bg-muted ps-2 pe-0.5 text-xs font-medium text-foreground outline-none data-highlighted:border-ring focus-within:border-ring";
