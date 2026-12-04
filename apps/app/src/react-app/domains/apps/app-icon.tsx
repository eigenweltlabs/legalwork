import { cn } from "@/lib/utils";

/**
 * The app's icon as a CSS mask image. The SVG text only ever travels inside a
 * percent-encoded data URL, so nothing of it is parsed as markup or CSS.
 */
export function appIconMask(svg: string): string {
  return `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`;
}

/** Draws an app's checked icon in the surrounding text colour, like the rail's own icons. */
export function AppIcon({ svg, className }: { svg: string; className?: string }) {
  const mask = appIconMask(svg);
  return (
    <span
      aria-hidden
      className={cn("inline-block size-[18px] shrink-0 bg-current", className)}
      style={{
        maskImage: mask, maskSize: "contain", maskPosition: "center", maskRepeat: "no-repeat",
        WebkitMaskImage: mask, WebkitMaskSize: "contain", WebkitMaskPosition: "center", WebkitMaskRepeat: "no-repeat",
      }}
    />
  );
}
