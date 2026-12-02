#!/usr/bin/env python3
"""gen_arch_svg.py — render a technical architecture diagram to SVG.

Reads a JSON spec (from --spec file or stdin) and writes a polished,
"fireworks"-themed architecture diagram as SVG.

Spec schema
-----------
{
  "title": "System Architecture",          # optional
  "theme": "fireworks" | "light",         # default "fireworks"
  "layers": [                             # top-to-bottom order
    {
      "name": "Client",                   # optional row label
      "nodes": [
        {"id": "web",  "label": "Web App"},
        {"id": "mob",  "label": "Mobile", "color": "#FF4D6D"}  # optional override
      ]
    }
  ],
  "edges": [                              # directed connections (by node id)
    {"from": "web", "to": "api"},
    {"from": "web", "to": "api", "label": "HTTPS"}  # optional edge label
  ],
  "groups": [                             # optional bounding boxes
    {"name": "AWS VPC", "members": ["api","svc"], "color": "#6C8CFF"}
  ]
}

Usage
------
  python3 gen_arch_svg.py --spec arch.json --out arch.svg
  cat arch.json | python3 gen_arch_svg.py --out arch.svg
"""
import argparse
import json
import sys
from math import radians, sin, cos

# ----- palettes -----------------------------------------------------------
PALETTES = {
    "fireworks": {
        "bg_from": "#1B2440", "bg_to": "#070B16", "edge": "#9FB3FF",
        "text": "#F3F6FF", "layer_text": "#9FB3D8", "edge_text": "#C7D2FE",
        "node_cycle": ["#FF4D6D", "#FF9F45", "#FFD23F", "#4DD0E1",
                       "#6C8CFF", "#A66CFF", "#4ADE80", "#F472B6"],
        "group_stroke": "#7C8CFF", "group_fill": "#FFFFFF",
        "group_opacity": 0.05, "spark": "#AEE2FF",
    },
    "light": {
        "bg_from": "#F7F9FC", "bg_to": "#EAEFF7", "edge": "#64748B",
        "text": "#0F172A", "layer_text": "#475569", "edge_text": "#334155",
        "node_cycle": ["#F87171", "#FBBF24", "#34D399", "#60A5FA",
                       "#A78BFA", "#F472B6", "#22D3EE", "#FB923C"],
        "group_stroke": "#94A3B8", "group_fill": "#0F172A",
        "group_opacity": 0.04, "spark": "#CBD5E1",
    },
}


def text_width(s, cjk=15, other=8.2):
    w = 0
    for ch in s:
        w += cjk if ord(ch) > 0x2E80 else other
    return w


def esc(s):
    return (s.replace("&", "&amp;").replace("<", "&lt;")
            .replace(">", "&gt;").replace('"', "&quot;"))


def hex2rgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def rgb2hex(r, g, b):
    return "#%02X%02X%02X" % (max(0, min(255, r)),
                               max(0, min(255, g)),
                               max(0, min(255, b)))


def lighten(hex_color, amt):
    r, g, b = hex2rgb(hex_color)
    return rgb2hex(int(r + (255 - r) * amt), int(g + (255 - g) * amt), int(b + (255 - b) * amt))


def darken(hex_color, amt):
    r, g, b = hex2rgb(hex_color)
    return rgb2hex(int(r * (1 - amt)), int(g * (1 - amt)), int(b * (1 - amt)))


# ----- layout --------------------------------------------------------------
PAD = 56
TITLE_H = 64
ROW_H = 132
NODE_H = 56
NODE_GAP = 34
GROUP_PAD = 22


def layout(spec):
    theme = PALETTES.get(spec.get("theme", "fireworks"), PALETTES["fireworks"])
    layers = spec.get("layers", [])
    cycle = theme["node_cycle"]

    # assign node colors
    nodes = {}
    for li, layer in enumerate(layers):
        for ni, node in enumerate(layer.get("nodes", [])):
            color = node.get("color") or cycle[(li) % len(cycle)]
            nodes[node["id"]] = {"color": color, "label": node.get("label", node["id"])}

    # measure rows -> determine canvas width
    rows = []
    max_w = 0
    for layer in layers:
        ns = layer.get("nodes", [])
        widths = [max(110, text_width(n.get("label", n["id"])) + 40) for n in ns]
        total = sum(widths) + NODE_GAP * max(0, len(ns) - 1)
        max_w = max(max_w, total)
        rows.append((layer, ns, widths, total))

    canvas_w = max(900, max_w + PAD * 2)
    canvas_h = TITLE_H + len(layers) * ROW_H + PAD

    # place nodes
    placed = {}
    for li, (layer, ns, widths, total) in enumerate(rows):
        y = TITLE_H + li * ROW_H + (ROW_H - NODE_H) // 2
        x = (canvas_w - total) / 2
        for n, w in zip(ns, widths):
            placed[n["id"]] = {
                "x": x, "y": y, "w": w, "h": NODE_H,
                "cx": x + w / 2, "label": n.get("label", n["id"]),
                "color": nodes[n["id"]]["color"], "layer": li,
            }
            x += w + NODE_GAP

    return theme, placed, canvas_w, canvas_h, layers


def edge_path(sx, sy, tx, ty):
    if abs(sy - ty) < 1:
        mid = (sx + tx) / 2
        return (f"M {sx:.1f} {sy:.1f} C {mid:.1f} {sy-40:.1f} "
                f"{mid:.1f} {ty+40:.1f} {tx:.1f} {ty:.1f}")
    dy = (ty - sy) / 2
    return (f"M {sx:.1f} {sy:.1f} C {sx:.1f} {sy+dy:.1f} "
            f"{tx:.1f} {ty-dy:.1f} {tx:.1f} {ty:.1f}")


def render(spec):
    theme, placed, W, H, layers = layout(spec)
    title = esc(spec.get("title", "Architecture"))

    out = []
    out.append(f'<svg xmlns="http://www.w3.org/2000/svg" width="{W:.0f}" '
               f'height="{H:.0f}" viewBox="0 0 {W:.0f} {H:.0f}" '
               f'font-family="-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">')

    # defs
    out.append("<defs>")
    out.append(f'<radialGradient id="bg" cx="50%" cy="20%" r="90%">'
               f'<stop offset="0%" stop-color="{theme["bg_from"]}"/>'
               f'<stop offset="100%" stop-color="{theme["bg_to"]}"/></radialGradient>')
    # node gradients
    for nid, n in placed.items():
        gid = f"g_{nid}"
        out.append(f'<linearGradient id="{gid}" x1="0" y1="0" x2="0" y2="1">'
                   f'<stop offset="0%" stop-color="{lighten(n["color"], 0.28)}"/>'
                   f'<stop offset="100%" stop-color="{darken(n["color"], 0.08)}"/>'
                   f'</linearGradient>')
    # glow
    out.append('<filter id="glow" x="-40%" y="-40%" width="180%" height="180%">'
               '<feGaussianBlur stdDeviation="3.2" result="b"/>'
               '<feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>'
               '</filter>')
    out.append('<filter id="softglow" x="-60%" y="-60%" width="220%" height="220%">'
               '<feGaussianBlur stdDeviation="6" result="b"/>'
               '<feMerge><feMergeNode in="b"/></feMerge></filter>')
    # arrow marker
    out.append(f'<marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" '
               f'markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
               f'<path d="M0 0 L10 5 L0 10 z" fill="{theme["edge"]}"/></marker>')
    out.append("</defs>")

    # background
    out.append(f'<rect width="{W:.0f}" height="{H:.0f}" fill="url(#bg)"/>')

    # decorative fireworks sparks (deterministic scatter)
    import random
    rnd = random.Random(20240710)
    for _ in range(26):
        cx = rnd.uniform(40, W - 40)
        cy = rnd.uniform(20, H - 20)
        r = rnd.uniform(0.6, 1.8)
        op = rnd.uniform(0.04, 0.14)
        out.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{r:.1f}" '
                   f'fill="{theme["spark"]}" opacity="{op:.2f}"/>')

    # title
    out.append(f'<text x="{W/2:.1f}" y="38" text-anchor="middle" '
               f'font-size="22" font-weight="700" fill="{theme["text"]}">{title}</text>')

    # groups (bounding boxes) — drawn behind nodes
    for gi, grp in enumerate(spec.get("groups", [])):
        members = [m for m in grp.get("members", []) if m in placed]
        if not members:
            continue
        xs = [placed[m]["x"] for m in members]
        xe = [placed[m]["x"] + placed[m]["w"] for m in members]
        ys = [placed[m]["y"] for m in members]
        ye = [placed[m]["y"] + placed[m]["h"] for m in members]
        gx = min(xs) - GROUP_PAD
        gy = min(ys) - GROUP_PAD - 16
        gw = max(xe) - gx + GROUP_PAD
        gh = max(ye) - gy + GROUP_PAD
        col = grp.get("color", theme["group_stroke"])
        out.append(f'<rect x="{gx:.1f}" y="{gy:.1f}" width="{gw:.1f}" height="{gh:.1f}" '
                   f'rx="14" fill="{theme["group_fill"]}" fill-opacity="{theme["group_opacity"]}" '
                   f'stroke="{col}" stroke-opacity="0.55" stroke-dasharray="6 5" stroke-width="1.4"/>')
        out.append(f'<text x="{gx+12:.1f}" y="{gy+16:.1f}" font-size="12.5" '
                   f'font-weight="600" fill="{col}">{esc(grp.get("name", ""))}</text>')

    # layer labels
    for li, layer in enumerate(layers):
        ly = TITLE_H + li * ROW_H + 18
        name = layer.get("name")
        if name:
            out.append(f'<text x="{PAD-8:.1f}" y="{ly:.1f}" font-size="12.5" '
                       f'font-weight="600" fill="{theme["layer_text"]}" '
                       f'text-anchor="start">{esc(name)}</text>')

    # edges
    out.append('<g fill="none" stroke-width="2" stroke-linecap="round">')
    for e in spec.get("edges", []):
        s, t = e.get("from"), e.get("to")
        if s not in placed or t not in placed:
            continue
        sp, tp = placed[s], placed[t]
        sx, sy = sp["cx"], sp["y"] + sp["h"]
        tx, ty = tp["cx"], tp["y"]
        d = edge_path(sx, sy, tx, ty)
        out.append(f'<path d="{d}" stroke="{theme["edge"]}" '
                   f'opacity="0.85" filter="url(#softglow)" marker-end="url(#arrow)"/>')
    out.append("</g>")

    # edge labels
    for e in spec.get("edges", []):
        lbl = e.get("label")
        if not lbl:
            continue
        s, t = e.get("from"), e.get("to")
        if s not in placed or t not in placed:
            continue
        sp, tp = placed[s], placed[t]
        mx, my = (sp["cx"] + tp["cx"]) / 2, (sp["y"] + sp["h"] + tp["y"]) / 2
        out.append(f'<text x="{mx:.1f}" y="{my-4:.1f}" text-anchor="middle" '
                   f'font-size="11" fill="{theme["edge_text"]}">{esc(lbl)}</text>')

    # nodes
    for nid, n in placed.items():
        r = 12
        out.append(f'<g filter="url(#glow)">')
        out.append(f'<rect x="{n["x"]:.1f}" y="{n["y"]:.1f}" width="{n["w"]:.1f}" '
                   f'height="{n["h"]:.1f}" rx="{r}" ry="{r}" fill="url(#g_{nid})" '
                   f'stroke="{lighten(n["color"], 0.4)}" stroke-width="1"/>')
        out.append(f'<text x="{n["cx"]:.1f}" y="{n["y"]+n["h"]/2+5:.1f}" '
                   f'text-anchor="middle" font-size="15" font-weight="600" '
                   f'fill="{theme["text"]}">{esc(n["label"])}</text>')
        out.append("</g>")
    out.append("</svg>")
    return "\n".join(out)


def main():
    ap = argparse.ArgumentParser(description="Render an architecture diagram to SVG.")
    ap.add_argument("--spec", help="Path to JSON spec (reads stdin if omitted)")
    ap.add_argument("--out", help="Output SVG path (prints to stdout if omitted)")
    args = ap.parse_args()

    if args.spec:
        with open(args.spec, "r", encoding="utf-8") as f:
            spec = json.load(f)
    else:
        spec = json.load(sys.stdin)

    svg = render(spec)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(svg)
        print(f"wrote {args.out} ({len(svg)} bytes)", file=sys.stderr)
    else:
        print(svg)


if __name__ == "__main__":
    main()
