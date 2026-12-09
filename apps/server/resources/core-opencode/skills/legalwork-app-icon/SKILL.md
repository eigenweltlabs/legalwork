---
name: legalwork-app-icon
description: >-
  Design the icon of a LegalWork app as a real app icon: a coloured tile with one bold symbol, drawn as a
  self-contained SVG. Use whenever you build an app (every app needs one), and when the user asks for a new,
  nicer, different or branded icon or logo for an app ("mach ein schöneres App-Icon", "use our logo", "other
  colours"), or gives you a picture to use as the icon ("nimm das als Icon" with an attached SVG or PNG). Not for
  icons inside an app's own screens.
---

# App icons

An app's `icon.svg` is its face: the tile in the App library, the picture on its tab and its entry in the sidebar.
Make it look like the icon of a current Mac or iPhone app: a square filled with one bright colour, lighter at the top
and deeper at the bottom, and on it one bold white symbol. Finished enough to look good at 112 px, simple enough to be
told apart at 16 px. No shadows. A thin line drawing on nothing is not an app icon.

## What LegalWork does with it

- It shows the SVG as you drew it, **cuts it to the outline of a system app icon** (a square with smoothly rounded
  corners) and lights its rim. Draw a full square; never round the tile, and never draw a rim, a shine or a shadow
  of your own.
- The result of `legalwork_app_register` says how it took the icon: `app.icon` is `"full"` (its own colours: what you
  want) or `"glyph"` (one colour only: LegalWork tints it and puts it on a tile of its own choosing).
- The icon is checked: it must be one SVG file that holds everything it shows. No script, no `foreignObject`, no
  event handlers, no link to a file or address, at most 192 KB. `icon_invalid` names what to remove.

## The canvas

- `viewBox="0 0 512 512"`, no `width` or `height`.
- **Background:** one `<rect width="512" height="512">` from edge to edge, filled with a gradient from top to bottom
  (`x1="0" y1="0" x2="0" y2="1"`): the bright shade of a colour at the top, the deeper shade of the same colour at
  the bottom. Use a pair from the table below.
- **Symbol:** one, centred on 256,256, about 60 % of the width (roughly 260 to 320 units across). Keep everything
  that matters inside the square from 96 to 416: the corners outside it are cut off.
- **Colours:** two or three. The background colour, the symbol in white, and details inside the symbol in the
  background's deeper shade. On a white tile the symbol carries the colour.
- **Weight:** filled shapes before outlines. Strokes of 28 units or more, gaps of 20 or more, round caps and joins.
  No hairlines, no small parts: at 16 px one unit is a thirtieth of a pixel.
- **Depth, as glass:** never a shadow, a glow or a shine. A symbol of two parts gets its depth from layers: the part
  behind in white at 45 % opacity (`fill-opacity=".45"`), the part in front in solid white, overlapping it.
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
   character. These are the colours of the system's own app icons, top to bottom:

   | Name | Top | Bottom | Symbol |
   | --- | --- | --- | --- |
   | Blue | `#009AFF` | `#0079FF` | white |
   | Green | `#55F270` | `#1BC737` | white |
   | Red | `#FF5A52` | `#F7281E` | white |
   | Pink | `#FF5F9A` | `#F0277A` | white |
   | Orange | `#FFAB2E` | `#FF7F00` | white |
   | Yellow | `#FFD322` | `#FFB300` | white |
   | Purple | `#B25FE6` | `#8A37C4` | white |
   | Indigo | `#7270F2` | `#4A48CC` | white |
   | Teal | `#3FD0E0` | `#14A3BF` | white |
   | Mint | `#2FE0D0` | `#00B3A6` | white |
   | Graphite | `#9B9B9F` | `#7B7B7F` | white |
   | White | `#FEFEFE` | `#ECECEC` | one strong colour from this table, and near-black `#1C1C1E` |

   A firm's own colour works the same way: its bright shade at the top, a slightly deeper one at the bottom. Never a
   dark, a dull or a pastel tile. Give sibling apps of one firm different colours, so they are told apart at a glance.
3. **Build the symbol from simple shapes** with round numbers: rectangles with `rx`, circles, and paths of straight
   lines and arcs. Start from the templates below and change the symbol, not the structure.
4. **Register and read the result.** `app.icon` should be `"full"` and no issue should start with `icon_`. Tell the
   user the icon is on the app's tab and in the App library, and change it when they ask.

## Templates

Complete icons. Keep the frame (one background from top to bottom, nothing else around the symbol) and replace the
symbol and the colours.

#### Shield with check, green

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#55F270"/><stop offset="1" stop-color="#1BC737"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <path d="M256 108 376 152v102c0 82-50 140-120 164-70-24-120-82-120-164V152z" fill="#fff"/>
  <path d="m202 262 38 38 70-76" fill="none" stroke="#1BC737" stroke-width="34" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
```

#### Calendar, white with a red header

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FEFEFE"/><stop offset="1" stop-color="#ECECEC"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <rect width="512" height="132" fill="#FF404A"/>
  <g fill="#1C1C1E"><circle cx="136" cy="228" r="22"/><circle cx="216" cy="228" r="22"/><circle cx="296" cy="228" r="22"/><circle cx="376" cy="228" r="22"/><circle cx="136" cy="308" r="22"/><circle cx="216" cy="308" r="22"/><circle cx="376" cy="308" r="22"/><circle cx="136" cy="388" r="22"/><circle cx="216" cy="388" r="22"/><circle cx="296" cy="388" r="22"/></g>
  <circle cx="296" cy="308" r="30" fill="#FF404A"/>
</svg>
```

#### Documents, blue: depth from two layers of glass

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#009AFF"/><stop offset="1" stop-color="#0079FF"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <rect x="184" y="100" width="212" height="268" rx="36" fill="#fff" fill-opacity=".45"/>
  <rect x="116" y="148" width="212" height="268" rx="36" fill="#fff"/>
  <path d="M164 228h116M164 284h116M164 340h68" stroke="#0079FF" stroke-width="28" stroke-linecap="round"/>
</svg>
```

#### Percent sign, orange: a symbol drawn with strokes

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFAB2E"/><stop offset="1" stop-color="#FF7F00"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <g fill="none" stroke="#fff" stroke-width="44" stroke-linecap="round"><path d="M352 160 160 352"/><circle cx="180" cy="180" r="40"/><circle cx="332" cy="332" r="40"/></g>
</svg>
```

## The user's own logo or picture

A picture the user gives you for the icon (attached to the chat, a file in the project, or SVG pasted into their
message) is the icon. Use it as it is: never redraw it, never put a design of your own in its place, and never ask
where it should go. Read the file they attached (the message names where its bytes are saved), write the app's
`icon.svg` from it, register, and tell them only that the app has their icon now.

- **An SVG:** keep its shapes, colours and gradients exactly as they are. An SVG that is already a finished square
  icon (it fills its square, with its own background) becomes `icon.svg` whole: only give it a `viewBox` if it has
  none (`0 0 width height`) and drop `width` and `height`. A logo on nothing goes, whole, into one
  `<g transform="translate(x y) scale(s)">` on the 512 canvas, over a background that suits it (white, or the
  firm's colour): `s` is 320 divided by the larger side of its own `viewBox`, and `x`, `y` centre it, so it sits
  inside 96 to 416. Keep its `<defs>`. Take out only what the check refuses (scripts, `foreignObject`, a `DOCTYPE`,
  event handlers, fonts and pictures loaded from an address), and tell the user when that changes how it looks.
  Letters in it that are `<text>` show in whatever font the computer has: say so, and offer to draw them as shapes.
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
white on a tile in one of the colours above, which it picks.

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 5 6v5c0 4.5 3 8 7 10 4-2 7-5.500 7-10V6z"/><path d="m9 12 2 2 4-4"/></svg>
```

## Before you register

- One symbol, centred, inside 96 to 416, about 60 % of the tile wide.
- A full square background from top to bottom in one bright colour; no rounded corners, rim, shine or shadow of
  your own.
- No `<text>`, nothing thinner than 28 units, at most three colours.
- Every `id` you reference with `url(#…)` exists in `<defs>`; nothing points outside the file.
- Squint at it in your mind at the size of a tab: is it still that one thing?
