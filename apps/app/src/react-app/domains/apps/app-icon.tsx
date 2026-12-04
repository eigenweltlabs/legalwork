import type { CSSProperties, ReactNode } from "react";
import type { AppIconStyle, AppSummary } from "@legalwork/types/apps";

import { cn } from "@/lib/utils";

/** What of an app its icon is drawn from. */
export type AppIconSource = Pick<AppSummary, "icon"> & { iconStyle?: AppIconStyle };

/**
 * The app's icon as a data URL. The SVG text only ever travels inside a
 * percent-encoded URL, so nothing of it is parsed as markup or CSS, and a
 * browser runs and loads nothing from an SVG it shows as an image.
 */
export function appIconUrl(svg: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/** The icon as a CSS mask image. */
export function appIconMask(svg: string): string {
  return `url("${appIconUrl(svg)}")`;
}

/**
 * An app's icon at the size of the text around it. A glyph is drawn in the
 * surrounding colour, like the rail's own icons; a full icon is shown as it
 * was drawn, with the rounded corners of an app icon.
 */
export function AppIcon({ app, className }: { app: AppIconSource; className?: string }) {
  if (app.iconStyle === "full")
    return <img alt="" aria-hidden draggable={false} src={appIconUrl(app.icon)} className={cn("inline-block size-[18px] shrink-0 rounded-[24%] object-cover", className)} />;
  const mask = appIconMask(app.icon);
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

/** The tile colours a glyph gets in the App library: a calm gradient and the glyph in white. */
const TILE_HUES = [212, 258, 328, 12, 38, 152, 186, 232] as const;

/** A steady pick for a name: the same app always gets the same tile. */
export function appTileHue(seed: string): number {
  let hash = 0;
  for (const character of seed) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) >>> 0;
  return TILE_HUES[hash % TILE_HUES.length] ?? TILE_HUES[0];
}

const TILE_SIZES = {
  sm: "size-10 rounded-[11px] [&_svg]:size-5",
  md: "size-14 rounded-[15px] [&_svg]:size-7",
  lg: "size-[72px] rounded-[19px] [&_svg]:size-9",
  xl: "size-28 rounded-[28px] [&_svg]:size-14",
} as const;
export type AppTileSize = keyof typeof TILE_SIZES;

const tileFrame = "relative inline-flex shrink-0 items-center justify-center overflow-hidden shadow-[0_1px_2px_rgb(0_0_0/0.08),0_6px_16px_-6px_rgb(0_0_0/0.22)] ring-1 ring-black/5 dark:ring-white/10";
/** A soft light from above, as on a glass tile. */
const tileSheen = "after:pointer-events-none after:absolute after:inset-0 after:bg-linear-to-b after:from-white/25 after:via-transparent after:to-black/10";

function tileGradient(hue: number): CSSProperties {
  return { backgroundImage: `linear-gradient(145deg, hsl(${hue} 78% 64%), hsl(${(hue + 18) % 360} 72% 46%))` };
}

/**
 * An app's icon as a tile, the way an app store shows it. A full icon fills
 * the tile; a glyph sits in white on a gradient picked from the app's ID.
 */
export function AppTile({ app, seed, size = "md", className }: { app: AppIconSource; seed: string; size?: AppTileSize; className?: string }) {
  if (app.iconStyle === "full") {
    return (
      <span className={cn(tileFrame, "bg-white", TILE_SIZES[size], className)}>
        <img alt="" aria-hidden draggable={false} src={appIconUrl(app.icon)} className="size-full object-cover" />
      </span>
    );
  }
  const mask = appIconMask(app.icon);
  return (
    <span className={cn(tileFrame, tileSheen, TILE_SIZES[size], className)} style={tileGradient(appTileHue(seed))}>
      <span aria-hidden className="size-1/2 bg-white"
        style={{
          maskImage: mask, maskSize: "contain", maskPosition: "center", maskRepeat: "no-repeat",
          WebkitMaskImage: mask, WebkitMaskSize: "contain", WebkitMaskPosition: "center", WebkitMaskRepeat: "no-repeat",
        }} />
    </span>
  );
}

/** A tile around any glyph: LegalWork's own apps, and an app whose icon is not known here. */
export function GlyphTile({ children, tone = "ink", seed, size = "md", className }: {
  children: ReactNode;
  /** ink: LegalWork's own, in the text colour. tint: a gradient picked from `seed`. */
  tone?: "ink" | "tint";
  seed?: string;
  size?: AppTileSize;
  className?: string;
}) {
  return (
    <span className={cn(tileFrame, tileSheen, TILE_SIZES[size], tone === "ink" ? "bg-foreground text-background" : "text-white", "[&_svg]:shrink-0 [&_svg]:stroke-[1.6]", className)}
      style={tone === "tint" ? tileGradient(appTileHue(seed ?? "")) : undefined}>
      {children}
    </span>
  );
}
