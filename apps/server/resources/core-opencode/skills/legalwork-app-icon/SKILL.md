---
name: legalwork-app-icon
description: >-
  Design the icon of a LegalWork app as a real app icon: a coloured tile with one bold symbol, drawn as a
  self-contained SVG. Use whenever you build an app (every app needs one), and when the user asks for a new,
  nicer, different or branded icon or logo for an app ("mach ein schöneres App-Icon", "use our logo", "other
  colours"). Not for icons inside an app's own screens.
---

# App icons

An app's `icon.svg` is its face: the tile in the App library, the picture on its tab and its entry in the sidebar.
Make it an app icon in the sense of a phone's home screen: a coloured square with one clear symbol, finished enough
to look good at 112 px and simple enough to be told apart at 16 px. A thin line drawing on nothing is not an app icon.

## What LegalWork does with it

- It shows the SVG as you drew it and **rounds the corners itself**. Draw a full square; never round the tile.
- The result of `legalwork_app_register` says how it took the icon: `app.icon` is `"full"` (its own colours: what you
  want) or `"glyph"` (one colour only: LegalWork tints it and puts it on a tile of its own choosing).
- The icon is checked: it must be one SVG file that holds everything it shows. No script, no `foreignObject`, no
  event handlers, no link to a file or address, at most 192 KB. `icon_invalid` names what to remove.

## The canvas

- `viewBox="0 0 512 512"`, no `width` or `height`.
- **Background:** one `<rect width="512" height="512">` from edge to edge, filled with a gradient of two close shades
  of one colour, lighter at the top left, darker at the bottom right.
- **Symbol:** one, centred on 256,256, about half the width (roughly 220 to 300 units across). Keep everything that
  matters inside the square from 96 to 416: the corners outside it are cut off.
- **Colours:** two or three. The background colour, the symbol in white or a very dark shade of the background, and
  at most one accent. The symbol must stand out clearly from the background.
- **Weight:** strokes of 28 units or more, gaps of 20 or more, round caps and joins. No hairlines, no small parts:
  at 16 px one unit is a thirtieth of a pixel.
- **Depth, lightly:** a white-to-clear gradient over the top half (the "shine" below) and the symbol once more in a
  dark shade, 10 units lower at about 20 % opacity, as its shadow. That is enough.
- **No text.** `<text>` is drawn in whatever font the computer has and cannot be read small (`icon_text` warns). A
  single letter the user wants is drawn as a path or built from shapes.

## How to design one

1. **Say the app's job in three words**, then pick the one object that stands for it:

   | The app is about | Symbols that work |
   | --- | --- |
   | deadlines, dates | calendar page, clock, hourglass |
   | KYC, conflicts, compliance | shield with check, fingerprint, seal |
   | intake, new matters | inbox tray, open door, plus on a folder |
   | time, fees, invoices | receipt, coins, stopwatch |
   | calculations | percent sign, abacus, scales |
   | documents, drafting | page with folded corner, pen, stamp |
   | matters, files | folder, briefcase, stack |
   | clients, contacts | two heads, address card, handshake |
   | knowledge, research | open book, lightbulb, magnifier |
   | courts, disputes | columns, gavel, scales |

   Combine at most two (a shield **with** a check). Do not illustrate a scene.
2. **Pick the colour** from what the user said (their firm's colours, "something calm"), else from the app's
   character. Pairs that work as a background, top left to bottom right:

   | Name | From | To | Symbol |
   | --- | --- | --- | --- |
   | Ink blue | `#4C7DFF` | `#1B3FC4` | white |
   | Emerald | `#2FD08C` | `#0A7F55` | white |
   | Amber | `#FFC247` | `#F0780A` | white |
   | Rose | `#FF7A90` | `#D81B60` | white |
   | Violet | `#8B5CF6` | `#5B21B6` | white |
   | Teal | `#2DD4BF` | `#0F766E` | white |
   | Slate | `#64748B` | `#1E293B` | white |
   | Paper | `#FFFFFF` | `#E3E8F1` | one strong colour |

   Give sibling apps of one firm different colours, so they are told apart at a glance.
3. **Build the symbol from simple shapes** with round numbers: rectangles with `rx`, circles, and paths of straight
   lines and arcs. Start from the templates below and change the symbol, not the structure.
4. **Register and read the result.** `app.icon` should be `"full"` and no issue should start with `icon_`. Tell the
   user the icon is on the app's tab and in the App library, and change it when they ask.

## Templates

Complete icons. Keep the frame (background, shine, shadow) and replace the symbol and the colours.

#### Shield with check, emerald

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2FD08C"/><stop offset="1" stop-color="#0A7F55"/></linearGradient>
    <linearGradient id="shine" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".22"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <rect width="512" height="512" fill="url(#shine)"/>
  <path d="M256 118 366 158v96c0 76-46 130-110 152-64-22-110-76-110-152v-96z" fill="#064E3B" opacity=".22" transform="translate(0 10)"/>
  <path d="M256 118 366 158v96c0 76-46 130-110 152-64-22-110-76-110-152v-96z" fill="#fff"/>
  <path d="m206 258 36 36 66-70" fill="none" stroke="#0A7F55" stroke-width="30" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
```

#### Calendar, ink blue with a red header

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4C7DFF"/><stop offset="1" stop-color="#1B3FC4"/></linearGradient>
    <linearGradient id="shine" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".22"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <rect width="512" height="512" fill="url(#shine)"/>
  <rect x="124" y="150" width="264" height="240" rx="40" fill="#0F2A8A" opacity=".25" transform="translate(0 10)"/>
  <rect x="124" y="150" width="264" height="240" rx="40" fill="#fff"/>
  <path d="M124 190a40 40 0 0 1 40-40h184a40 40 0 0 1 40 40v34H124z" fill="#FF5A5F"/>
  <rect x="176" y="118" width="28" height="64" rx="14" fill="#fff"/>
  <rect x="308" y="118" width="28" height="64" rx="14" fill="#fff"/>
  <circle cx="256" cy="304" r="44" fill="#1B3FC4"/>
</svg>
```

#### Document on paper: a light tile with a coloured symbol

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#E3E8F1"/></linearGradient>
    <linearGradient id="page" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8B5CF6"/><stop offset="1" stop-color="#5B21B6"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <path d="M168 112h124l84 84v176a32 32 0 0 1-32 32H168a32 32 0 0 1-32-32V144a32 32 0 0 1 32-32z" fill="#1E1B4B" opacity=".14" transform="translate(0 12)"/>
  <path d="M168 112h124l84 84v176a32 32 0 0 1-32 32H168a32 32 0 0 1-32-32V144a32 32 0 0 1 32-32z" fill="url(#page)"/>
  <path d="M292 112v52a32 32 0 0 0 32 32h52z" fill="#C4B5FD"/>
  <path d="M188 264h144M188 324h96" stroke="#fff" stroke-width="28" stroke-linecap="round"/>
</svg>
```

#### Percent sign, amber: a symbol drawn with strokes

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FFC247"/><stop offset="1" stop-color="#F0780A"/></linearGradient>
    <linearGradient id="shine" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".25"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <rect width="512" height="512" fill="url(#shine)"/>
  <g fill="none" stroke="#7A3300" stroke-opacity=".22" stroke-width="40" stroke-linecap="round" transform="translate(0 10)"><path d="M344 168 168 344"/><circle cx="184" cy="184" r="36"/><circle cx="328" cy="328" r="36"/></g>
  <g fill="none" stroke="#fff" stroke-width="40" stroke-linecap="round"><path d="M344 168 168 344"/><circle cx="184" cy="184" r="36"/><circle cx="328" cy="328" r="36"/></g>
</svg>
```

## The user's own logo or picture

- **An SVG logo:** copy its shapes into the icon, on a background that suits it (white, or the firm's colour), scaled
  and moved with a `transform` so it sits inside 96 to 416.
- **A PNG or JPEG:** put the picture into the SVG as data. Make it small first (at most 512 px wide, so the file
  stays under 192 KB), turn it into base64, and write:

  ```svg
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
    <rect width="512" height="512" fill="#FFFFFF"/>
    <image href="data:image/png;base64,PASTE_THE_BASE64_HERE" x="96" y="96" width="320" height="320" preserveAspectRatio="xMidYMid meet"/>
  </svg>
  ```

  `meet` shows the whole picture inside the box; a photo that should fill the tile gets `x="0" y="0" width="512"
  height="512"` and `slice`. Only `data:image/png`, `jpeg` and `webp` are accepted, never an address.

## A plain glyph, when the user asks for one

One colour, drawn with `currentColor`: LegalWork draws it in the sidebar's text colour and, in the App library, in
white on a coloured tile it picks.

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 5 6v5c0 4.5 3 8 7 10 4-2 7-5.500 7-10V6z"/><path d="m9 12 2 2 4-4"/></svg>
```

## Before you register

- One symbol, centred, inside 96 to 416, about half the tile wide.
- A full square background; no rounded corners of your own.
- No `<text>`, nothing thinner than 28 units, at most three colours.
- Every `id` you reference with `url(#…)` exists in `<defs>`; nothing points outside the file.
- Squint at it in your mind at the size of a tab: is it still that one thing?
