import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { AppIcon, AppTile, GlyphTile, appIconUrl } from "../src/react-app/domains/apps/app-icon";

const GLYPH = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 6h16"/></svg>';
const FULL = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" fill="#1f4fd8"/><path d="M152 256h208" stroke="#fff" stroke-width="40"/></svg>';

describe("an app's icon", () => {
  test("travels only inside a percent-encoded data URL", () => {
    const url = appIconUrl('<svg onload="x()"><script>"</script></svg>');
    expect(url.startsWith("data:image/svg+xml;utf8,")).toBe(true);
    expect(url).not.toMatch(/[<>"]/);
  });

  test("a glyph is drawn in the surrounding colour; a full icon is shown as the picture it is", () => {
    const glyph = renderToStaticMarkup(<AppIcon app={{ icon: GLYPH, iconStyle: "glyph" }} />);
    expect(glyph).toContain("bg-current");
    expect(glyph).toContain("mask-image");
    expect(glyph).not.toContain("<img");
    // An app registered before icons could be full ones says nothing about its style.
    expect(renderToStaticMarkup(<AppIcon app={{ icon: GLYPH }} />)).toBe(glyph);
    const full = renderToStaticMarkup(<AppIcon app={{ icon: FULL, iconStyle: "full" }} />);
    expect(full).toContain("<img");
    expect(full).toContain(appIconUrl(FULL).replaceAll("&", "&amp;"));
    expect(full).not.toContain("mask-image");
    // Never as markup of the page.
    expect(full).not.toContain("<rect");
  });

  test("in the library every icon is a tile: a full icon fills it, a glyph gets a colour of its app's own", () => {
    const full = renderToStaticMarkup(<AppTile app={{ icon: FULL, iconStyle: "full" }} seed="kyc-check" />);
    expect(full).toContain("<img");
    expect(full).not.toContain("linear-gradient");
    const glyph = renderToStaticMarkup(<AppTile app={{ icon: GLYPH, iconStyle: "glyph" }} seed="kyc-check" />);
    expect(glyph).toContain("linear-gradient");
    expect(glyph).toContain("bg-white");
    expect(renderToStaticMarkup(<AppTile app={{ icon: GLYPH }} seed="kyc-check" />)).toBe(glyph);
    expect(renderToStaticMarkup(<AppTile app={{ icon: GLYPH }} seed="fee-calculator" />)).not.toBe(glyph);
    expect(renderToStaticMarkup(<GlyphTile><svg /></GlyphTile>)).toContain("bg-foreground");
  });
});
