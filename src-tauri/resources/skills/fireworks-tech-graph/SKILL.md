---
name: fireworks-tech-graph
description: Generate polished fireworks-themed technical architecture diagrams
  (system, service, microservice, cloud-topology, data-flow, dependency
  diagrams) as SVG. Use this skill for ANY request to draw, sketch, visualize,
  or produce an architecture diagram, tech graph, system topology, component
  diagram, or any 架构图 / 系统图 / 技术图 style request, in any task or project.
agent_created: true
---

# Fireworks Tech Graph

## Overview

Produce clean, vivid technical architecture diagrams from a structured spec and
save them as SVG files the user can keep and embed. The "fireworks" visual style
uses a deep night-sky background, a vibrant per-layer color cycle, glowing nodes,
and curved arrowed connectors — readable both on screen and in documents.

Trigger this skill for **any** architecture/technical-diagram need, regardless of
project: system architecture, microservice maps, cloud topology, data/request
flow, dependency graphs, sequence/component diagrams.

## Workflow

### 1. Detect intent & scope
Recognize diagram requests from phrasing like "画个架构图", "系统拓扑怎么连",
"微服务关系图", "画一下部署图", or English equivalents (architecture / tech graph /
system diagram / topology / dependency map). Proceed without asking permission.

### 2. Gather the model (ask only if genuinely missing)
Usually infer components from context. If the system is unknown, ask at most 1–2
questions: (a) what are the main components/tiers, (b) any shared infra to group.
Do not over-question.

### 3. Pick a pattern
Load `references/patterns.md` and select the right layout (layered / service map
/ flow / dependency / sequence / cloud topology). Default to **layered
architecture** when unspecified.

### 4. Build the JSON spec
Construct a spec with `title`, `layers` (top→bottom), `edges` (by node id), and
optional `groups`. See the minimal example and full schema in
`references/patterns.md` and the `gen_arch_svg.py` docstring.

### 5. Render
Run the bundled generator (uses only the Python standard library — no install
needed):

```bash
python3 scripts/gen_arch_svg.py --spec arch.json --out arch.svg
# or pipe JSON via stdin:
cat arch.json | python3 scripts/gen_arch_svg.py --out arch.svg
```

The script accepts `--theme light` via the spec's `"theme"` field
(default `fireworks`). Output is a standalone `.svg`.

### 6. Present
Save the SVG into the user's working directory and call `present_files` so it
opens in the preview panel. Optionally also show an inline preview via the
Visualizer (`read_me` module `diagram`, then `show_widget`) for quick in-chat
viewing — the saved SVG remains the kept artifact.

## Resources

- `scripts/gen_arch_svg.py` — deterministic SVG generator (stdin or `--spec`,
  `--out`). Handles layered nodes, directed bezier edges with arrowheads + edge
  labels, and dashed group bounding boxes. Two themes: `fireworks` (default) and
  `light`.
- `references/patterns.md` — pattern-selection table, spec schema, minimal
  example, and the "fireworks" design system / styling rules.

## Notes

- Deterministic output: identical spec → identical SVG (background sparks use a
  fixed seed).
- To revise a diagram, edit the JSON spec and re-run — do not hand-edit the SVG.
- Node label color auto-adapts; keep labels to 2–4 words.
