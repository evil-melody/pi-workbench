---
name: genoffice-pptx-embed
description: Embed GenOffice's headless TypeScript pptx/docx/xlsx engines into a browser or Tauri (webview) app — bundling the engine without Node globals, rendering the RenderTree to SVG/canvas, and verifying output headlessly. Use when integrating genspark-ai/genoffice, replacing a custom OOXML renderer, or debugging PPTX preview fidelity (missing decoration layers, swallowed word spaces, misplaced pictures, empty archive).
agent_created: true
---

# GenOffice engine embedding (browser / Tauri)

GenOffice (`github.com/genspark-ai/genoffice`, Apache-2.0) ships **Electron apps** (`apps/*`) plus
**headless TS packages** that are the reusable part:

| Package | Role | Node deps |
|---|---|---|
| `@genoffice/pptx-engine` | OOXML parse: master→layout→slide inheritance, rels, `cxnSp`, custGeom, tables, media | `node:crypto`, `node:zlib`, `Buffer`, `node:fs`(unused paths) |
| `@genoffice/pptx-render` | `buildRenderSlide(slide, size, {fitWidthPx, media, metrics})` → RenderTree | none |
| `@genoffice/pptx-ops` | edit/write-back ops | some |
| `packages/ui`, `apps/*` | React + react-konva | **skip** |

Keep your own shell (Tauri + Vue/React). Take only `pptx-engine` + `pptx-render` (+ `pptx-ops` later).

## Pipeline

```
openPptx(bytes) -> OpenedPptx {deck:{slides,size}, archive}
  deck.slides[i] --buildRenderSlide--> RenderSlide {background, nodes[]}
  RenderSlide --emitter--> SVG | canvas
```
Key RenderTree facts: run `x`/`baselineY` are **absolute within the text box content origin** and run
advances are **already cumulative** (do not re-accumulate). Pictures expose `dataUrl` + `srcRect`.
Nodes carry `box.centerX/centerY/rotationDeg/flipH/flipV` for pivot transforms.

## Non-obvious pitfalls (all cost real debugging time)

1. **Never inject `Buffer` globally.** engine uses `Buffer` ~84×. esbuild `inject` rewrites JSZip too,
   flipping `jszip/lib/support.js` `nodebuffer = typeof Buffer !== "undefined"` to true → the browser
   takes Node-inflate branches → **empty archive** (`pptx: missing ppt/presentation.xml`).
   Fix: scope it in a plugin `onLoad({filter: /packages\/.*\/src\/.*\.ts$/})` that prepends
   `const Buffer = <shim>`; implement `from/alloc/concat/isBuffer/byteLength`, `toString('utf8'|'base64'|'binary'|'hex')`.
   Also alias `node:crypto|zlib|fs|stream/promises` to a tiny shim (`createHash('sha256')` + passthrough).
2. **One font stack for measurement AND drawing.** canvas `ctx.font = '20px "Montserrat"'` (missing →
   sans-serif) vs SVG `font-family="Montserrat"` (missing → document default serif) produces mismatched
   advances → **swallowed word spaces / overlapping lines**. Export a single
   `fontStack(fam) = '"X", "Helvetica Neue", Arial, sans-serif'` used by both.
3. **Load webfonts BEFORE layout.** `document.fonts.ready` is not enough (Google Fonts faces are lazy):
   run a throwaway `buildRenderSlide` pass to collect `run.fontFamily`, then
   `await document.fonts.load('400 48px "X"', 'Ag')` per weight/style, then re-layout with a **fresh**
   metrics provider (cached pre-font widths are stale).
4. **Nested `<svg viewBox>` is the `srcRect` crop trick.** Emitters that draw `<svg x=0 y=0 width=w
   viewBox="l t w h" preserveAspectRatio="none"><image x=0 y=0 width=1 height=1 …/></svg>` need host CSS
   `.canvas > svg { width:100% }` — a plain descendant selector `.canvas svg` blows the nested svg up to
   full page size and misplaces the picture layer.
5. **Pictures need an explicit translate.** A `pivotWrap(box, inner)` helper that only emits
   rotate/flip will render every picture at the slide origin (overlapping the text column). Wrap with
   `translate(box.x, box.y)` first.
6. **Text insets belong to the box, not the run.** Runs are content-origin; add `text.insets.l/t` to
   `box.x/box.y` when placing the text group.

## Headless verification (fast, no eyeballing)

- Ship the harness as **HTML + sibling JS**, not a 900KB inline `<script>`: `--dump-dom` on an inline
  script reads a mid-async race state. Put a build timestamp on the script src to defeat caching.
- Useful flags: `--headless --disable-gpu --allow-file-access-from-files --virtual-time-budget=40000
  --dump-dom "<file://…/harness.html?only=7&w=1400&runs=1>"` (`--allow-file-access-from-files` lets the
  page `fetch()` a sibling `.pptx` over `file://`). Avoid `--headless=new` + `--virtual-time-budget`
  (hangs) and avoid a `--user-data-dir` profile when you just need one shot.
- Add a `?runs=1` mode that dumps the RenderTree node boxes + run geometry into a `<pre>`: verifying
  `x_next == x + width` catches layout/emitter bugs far faster than screenshots. Guard the dumper
  (`d.runs ?? []`) — non-text nodes have no `lines`.
- Diagnose "wrong picture position" by comparing picture `box` vs text `box` in that dump, then grep the
  emitted SVG for `<image`/nested `<svg` attributes.

## Incremental rendering

73 slides × 1280px with all media inlined is heavy: render a first batch (≈6) synchronously, append the
rest on demand (`RenderTree` is per-slide and cheap; media resolution is what costs).

For offline desktop apps, bundle the deck's fonts (FontFace + opentype metrics) instead of relying on
Google Fonts, so metrics are deterministic without network.
