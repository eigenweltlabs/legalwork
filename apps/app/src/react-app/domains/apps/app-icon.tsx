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

/**
 * The outline of a current macOS and iOS app icon in a 100 × 100 box: a square
 * with continuous corners (radius 22.37 %), each corner drawn as three curves.
 */
export const APP_ICON_SHAPE = "M34.2 0L65.8 0C75.65 0 80.57 0 85.87 1.68C91.66 3.78 96.22 8.34 98.32 14.13C100 19.43 100 24.35 100 34.2L100 65.8C100 75.65 100 80.57 98.32 85.87C96.22 91.66 91.66 96.22 85.87 98.32C80.57 100 75.65 100 65.8 100L34.2 100C24.35 100 19.43 100 14.13 98.32C8.34 96.22 3.78 91.66 1.68 85.87C0 80.57 0 75.65 0 65.8L0 34.2C0 24.35 0 19.43 1.68 14.13C3.78 8.34 8.34 3.78 14.13 1.68C19.43 0 24.35 0 34.2 0Z";
const shapeMask = `url("${appIconUrl(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none"><path d="${APP_ICON_SHAPE}"/></svg>`)}")`;

/** The colours a tile comes in, each as a system app icon carries it: lighter at the top, deeper at the bottom. */
const TILE_COLORS = {
  blue: ["#009aff", "#0079ff"],
  green: ["#55f270", "#1bc737"],
  red: ["#ff5a52", "#f7281e"],
  pink: ["#ff5f9a", "#f0277a"],
  orange: ["#ffab2e", "#ff7f00"],
  yellow: ["#ffd322", "#ffb300"],
  purple: ["#b25fe6", "#8a37c4"],
  indigo: ["#7270f2", "#4a48cc"],
  teal: ["#3fd0e0", "#14a3bf"],
  mint: ["#2fe0d0", "#00b3a6"],
  gray: ["#9b9b9f", "#7b7b7f"],
  white: ["#fefefe", "#ececec"],
} as const satisfies Record<string, readonly [string, string]>;
export type AppTileColor = keyof typeof TILE_COLORS;

/** The colours an app without one of its own is given. */
const SEEDED_COLORS = ["blue", "green", "red", "pink", "orange", "purple", "indigo", "teal", "mint"] as const satisfies readonly AppTileColor[];

/** A steady pick for a name: the same app always gets the same tile. */
export function appTileColor(seed: string): AppTileColor {
  let hash = 0;
  for (const character of seed) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) >>> 0;
  return SEEDED_COLORS[hash % SEEDED_COLORS.length] ?? SEEDED_COLORS[0];
}

/** A tile colour's two stops, top and bottom. */
export function appTileStops(color: AppTileColor): readonly [string, string] {
  return TILE_COLORS[color];
}

const TILE_SIZES = { sm: "size-10", md: "size-14", lg: "size-[72px]", xl: "size-28" } as const;
export type AppTileSize = keyof typeof TILE_SIZES;

/**
 * The tile itself: the icon outline, filled from top to bottom, with light
 * caught along its edge. It casts no shadow.
 */
function Tile({ color, edge = color === "white" ? "line" : "light", size, className, children }: {
  color: AppTileColor;
  /** light: a bright rim, strongest at the top. line: a hairline, for a tile that could vanish into a white page. */
  edge?: "light" | "line";
  size: AppTileSize;
  className?: string;
  children: ReactNode;
}) {
  const [top, bottom] = TILE_COLORS[color];
  return (
    <span className={cn("relative inline-flex shrink-0 items-center justify-center", TILE_SIZES[size], className)}
      style={{ backgroundImage: `linear-gradient(${top}, ${bottom})`, maskImage: shapeMask, maskSize: "100% 100%", WebkitMaskImage: shapeMask, WebkitMaskSize: "100% 100%" }}>
      {children}
      {/* Half of the stroke lies outside the outline and is cut off with it. */}
      <svg aria-hidden viewBox="0 0 100 100" preserveAspectRatio="none"
        className={cn("pointer-events-none absolute inset-0 size-full", edge === "light" && "[mask-image:linear-gradient(to_bottom,black,rgb(0_0_0/0.25))]")}>
        <path d={APP_ICON_SHAPE} fill="none" stroke={edge === "light" ? "white" : "black"} strokeOpacity={edge === "light" ? 0.55 : 0.12} strokeWidth={2} vectorEffect="non-scaling-stroke" />
      </svg>
    </span>
  );
}

/**
 * An app's icon as a tile, the way an app store shows it. A full icon fills
 * the tile; a glyph sits in white on a colour picked from the app's ID.
 */
export function AppTile({ app, seed, size = "md", className }: { app: AppIconSource; seed: string; size?: AppTileSize; className?: string }) {
  if (app.iconStyle === "full") {
    return (
      <Tile color="white" size={size} className={className}>
        <img alt="" aria-hidden draggable={false} src={appIconUrl(app.icon)} className="size-full object-cover" />
      </Tile>
    );
  }
  const mask = appIconMask(app.icon);
  return (
    <Tile color={appTileColor(seed)} size={size} className={className}>
      <span aria-hidden className="size-[62%]"
        style={{
          backgroundImage: "linear-gradient(#fff, rgb(255 255 255 / 0.84))",
          maskImage: mask, maskSize: "contain", maskPosition: "center", maskRepeat: "no-repeat",
          WebkitMaskImage: mask, WebkitMaskSize: "contain", WebkitMaskPosition: "center", WebkitMaskRepeat: "no-repeat",
        }} />
    </Tile>
  );
}

/** A tile around any glyph: LegalWork's own apps, a category, and an app whose icon is not known here. */
export function GlyphTile({ children, color, seed, size = "md", className }: {
  children: ReactNode;
  /** The tile's colour. Without one, it is picked from the seed. */
  color?: AppTileColor;
  /** Picks the colour: the same seed always gets the same tile. */
  seed?: string;
  size?: AppTileSize;
  className?: string;
}) {
  const tile = color ?? appTileColor(seed ?? "");
  return (
    <Tile color={tile} size={size} className={className}>
      {/* On a colour, a drawn glyph is white with a body of frosted glass. On white, a picture stands as it is. */}
      <span className={cn("flex size-[62%] items-center justify-center [&>*]:size-full", tile === "white" ? "text-[#6e6e73]" : "text-white [&>svg]:fill-white/25 [&>svg]:stroke-[1.9]")}>
        {children}
      </span>
    </Tile>
  );
}
