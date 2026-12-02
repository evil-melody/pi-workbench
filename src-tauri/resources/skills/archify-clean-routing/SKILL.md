---
name: archify-clean-routing
description: Regenerate archify architecture diagrams so no two arrows share a coincident segment and no arrow runs through a component box. Use when an archify diagram's lines look messy, tangled, or overlap; when arrows pass through boxes; when you need to re-layout a diagram with fan-out (one node to many) or long skip edges; or when verifying an archify HTML diagram's wiring before delivery.
agent_created: true
---

# Archify clean routing

Rebuild archify `architecture` diagrams with **guaranteed-collinear-free** orthogonal
wiring. Crossings are allowed; **coincident segments and arrows through boxes are not.**

## Why naive archify routing looks messy

`renderers/architecture/render-architecture.mjs` has **no lane-offset logic**:

1. Every edge anchors at a side's **center point**. Two edges leaving the same side of a
   node therefore start at the *same pixel* → their stubs coincide.
2. With `route: auto`, if the source and target x-centers align the renderer draws a
   **straight line through any box in between** (e.g. a fan-out to 3 vertically stacked
   children draws one long vertical through the first two).

`archify check` does **not** catch either defect — it only verifies single/finite SVG,
arrow orthogonality, and legend clearance. You need your own verifier.

## Hard constraint

Because anchors are side centers, **each (node, side) may carry at most one edge**, and
incoming/outgoing edges must **share that pool** or their stubs meet at one point.
With 4 sides, a node supports at most 4 edges total. If a layout needs more, the
**layout is wrong** — restructure it (see Recipes).

## Workflow

```
1. Recover the graph   →  archify_extract pattern, or read the source .json if you built it
2. Author positions    →  generous gutters: >=150px between columns/rows
3. buildArch(...)      →  assets/router.mjs assigns fromSide/toSide/via by route search
4. render              →  archify.mjs render architecture <json> <html>
5. verify              →  assets/verify.mjs   (overlaps=0, crossings=0)
6. archify check       →  all 4 checks PASS
```

### 3–5, concretely

```bash
N=/Users/tatsuma/.workbuddy/binaries/node/versions/22.22.2-3/bin/node
S=~/.workbuddy/skills/archify-clean-routing/assets

# author a builder that imports the router and writes the archify JSON
$N ./my-builder.mjs                      # -> /tmp/nX.json

cd ~/.workbuddy/skills/archify
$N bin/archify.mjs render architecture /tmp/nX.json "/abs/path/diagram.html"

# MUST be 0 / 0
$N $S/verify.mjs "/abs/path/diagram.html"

$N bin/archify.mjs check "/abs/path/diagram.html"
```

`assets/dump_paths.mjs <html>` prints every arrow's `d` — use it to debug a specific
offending path (the verifier reports arrows by their start=>end coordinate pair).

## assets/router.mjs

`buildArch({ title, subtitle, output, viewBox, components, boundaries, edges })`

- `components`: `{ id, type, label, sublabel?, pos:[x,y], size:[w,h] }`
- `edges`: `{ from, to, variant? }` — `fromSide`/`toSide`/`via` are derived, do not pass them
- returns the archify `architecture` JSON document

Algorithm per edge, in ascending center-to-center distance order (so adjacent chain
edges claim their natural side first and only skip/shortcut edges are forced onto
detour corridors):

1. Candidates = preferred sides by direction, minus sides already used by this node
   (shared in/out pool).
2. For each `(fromSide, toSide)` pair, build the orthogonal path (`via` corners in the
   gutter between the boxes).
3. Accept the first path that is orthogonal, **box-clear**, and **free of coincident
   segments**. Otherwise try the next pair; last resort relaxes only the coincidence test.

Lanes are allocated uniquely per gutter band, centre-biased.

## Recipes

| Symptom | Cause | Fix |
|---|---|---|
| N edges from one node share a stub | children collinear with parent on the same axis | move the parent **beside** the children (mid-height for a vertical stack, mid-row for a horizontal row) so sides right/bottom/top are all usable |
| line drawn through a box | aligned centers, straight route | router rejects it; ensure a gutter exists between them |
| node needs >4 anchors | >4 edges (e.g. 3 dimensions → pod *and* pod → 2 consumers) | insert a **merge node** (semantically: "三维度合并") to reduce the hub's degree |
| `legend_clearance` FAIL | `meta.viewBox` height too small, so the auto legend at `viewBox[1]-16` lands in the arrow band | raise viewBox height so the legend sits >=30px below the lowest arrow, or omit viewBox and let archify auto-fit |
| `check` passes but diagram looks wrong | `check` never inspects collisions | always run `verify.mjs` |

## Gotchas

- `boundaries` are derived from `wraps` and have **no id** — connections can only target
  component ids, never a region.
- Schema supports `via` (array of corner points), `route`, `labelAt`, `labelSegment`.
  `via` is honoured; the renderer rounds each corner with a `Q` of ~8px.
- archify enforces **label width <= component width**; the render fails otherwise. Widen
  the box or shorten the label.
- `verify.mjs` filters rects with `w < 40 || h < 20` to exclude legend swatches.
- Fix diagrams **in place** (render to the original path) when the user asks for that.
- Editing these HTML files by hand is not viable — the data is baked into a static SVG.
  Always re-render from authored JSON.
