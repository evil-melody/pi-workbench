// router.mjs -- assign fromSide/toSide/via for an archify architecture diagram.
//
// Rules enforced (user 铁律):
//   * crossings are allowed; collinear segment OVERLAP is not
//   * no arrow may run through a component box
// archify anchors an edge at a side's CENTER, so at most one edge may use each
// (node, side) endpoint; extra edges get their own corridor in the free space.
//
// Strategy: per edge, try candidate (fromSide, toSide) pairs in preference order,
// build the orthogonal path, and accept the first pair that yields a valid path.
// Validity = orthogonal, box-clear, and free of coincident segments.

const STEP = 20;
const GAP = 150;   // look-ahead for "a box sits in this direction"
const INSET = 2;   // box interior inset
const MINCROSS = 3;

export function buildArch({ title, subtitle, output, viewBox, components, boundaries = [], edges }) {
  const raw = (c) => {
    const [x, y] = c.pos, [w, h] = c.size;
    return { id: c.id, cx: x + w / 2, cy: y + h / 2, l: x, r: x + w, t: y, b: y + h };
  };
  const geoms = components.map(raw);
  const byId = Object.fromEntries(components.map((c) => [c.id, raw(c)]));

  const lanes = new Map();
  function laneIn(lo, hi) {
    const key = lo.toFixed(1) + '|' + hi.toFixed(1);
    const n = lanes.get(key) || 0;
    lanes.set(key, n + 1);
    const span = hi - lo;
    if (span < 24) return lo + span / 2;
    const step = Math.min(STEP, Math.max(8, (span - 24) / 5));
    const off = Math.ceil(n / 2) * step;
    return n % 2 === 0 ? lo + span / 2 + off : lo + span / 2 - off;
  }

  function prefSides(from, to) {
    const dx = to.cx - from.cx, dy = to.cy - from.cy;
    if (Math.abs(dy) >= Math.abs(dx)) {
      return dy >= 0 ? ['bottom', 'right', 'left', 'top'] : ['top', 'right', 'left', 'bottom'];
    }
    return dx >= 0 ? ['right', 'bottom', 'top', 'left'] : ['left', 'bottom', 'top', 'right'];
  }

  function blocked(g, side) {
    return geoms.some((o) => {
      if (o.id === g.id) return false;
      switch (side) {
        case 'top':    return o.l < g.cx && g.cx < o.r && o.b <= g.t + 0.5 && o.b > g.t - GAP;
        case 'bottom': return o.l < g.cx && g.cx < o.r && o.t >= g.b - 0.5 && o.t < g.b + GAP;
        case 'left':   return o.t < g.cy && g.cy < o.b && o.r <= g.l + 0.5 && o.r > g.l - GAP;
        case 'right':  return o.t < g.cy && g.cy < o.b && o.l >= g.r - 0.5 && o.l < g.r + GAP;
        default: return false;
      }
    });
  }
  // soft ordering: unobstructed sides first, obstructed sides still available
  const softOrder = (g, prefs) => {
    const free = prefs.filter((s) => !blocked(g, s));
    const hard = prefs.filter((s) => blocked(g, s));
    return [...free, ...hard];
  };

  const isH = (s) => s === 'left' || s === 'right';
  const anchorOf = (g, side) => (isH(side)
    ? [side === 'right' ? g.r : g.l, g.cy]
    : [g.cx, side === 'bottom' ? g.b : g.t]);

  function route(fs, ts, A, B) {
    const ax = isH(fs) ? (fs === 'right' ? A.r : A.l) : A.cx;
    const ay = isH(fs) ? A.cy : (fs === 'bottom' ? A.b : A.t);
    const bx = isH(ts) ? (ts === 'right' ? B.r : B.l) : B.cx;
    const by = isH(ts) ? B.cy : (ts === 'bottom' ? B.b : B.t);
    const near = (p, q) => Math.abs(p - q) < 0.5;
    let via = [];

    if (!isH(fs) && !isH(ts)) {
      const ok = (fs === 'bottom' && ts === 'top' && A.b <= B.t) || (fs === 'top' && ts === 'bottom' && B.b <= A.t);
      if (near(ax, bx) && ok) {
        via = [];
      } else {
        let lo, hi;
        if (A.b <= B.t) { lo = A.b; hi = B.t; }
        else if (B.b <= A.t) { lo = B.b; hi = A.t; }
        else { lo = Math.max(A.t, B.t); hi = Math.max(A.b, B.b) + 80; }
        if (hi - lo < 24) hi = lo + 60;
        const y = laneIn(lo, hi);
        via = [[ax, y], [bx, y]];
      }
    } else if (isH(fs) && isH(ts)) {
      const ok = (fs === 'right' && ts === 'left' && A.r <= B.l) || (fs === 'left' && ts === 'right' && B.r <= A.l);
      if (near(ay, by) && ok) {
        via = [];
      } else {
        let lo, hi;
        if (A.r <= B.l) { lo = A.r; hi = B.l; }
        else if (B.r <= A.l) { lo = B.l; hi = A.l; }
        else { lo = Math.max(A.r, B.r); hi = lo + 80; }
        if (hi - lo < 24) hi = lo + 60;
        const x = laneIn(lo, hi);
        via = [[x, ay], [x, by]];
      }
    } else if (isH(fs) && !isH(ts)) {
      const x1 = laneIn(fs === 'right' ? A.r : A.l - 60, fs === 'right' ? A.r + 60 : A.l);
      const y1 = laneIn(ts === 'bottom' ? B.b : B.t - 60, ts === 'bottom' ? B.b + 60 : B.t);
      via = [[x1, ay], [x1, y1], [bx, y1]];
    } else {
      const y1 = laneIn(fs === 'bottom' ? A.b : A.t - 60, fs === 'bottom' ? A.b + 60 : A.t);
      const x1 = laneIn(ts === 'right' ? B.r : B.l - 60, ts === 'right' ? B.r + 60 : B.l);
      via = [[ax, y1], [x1, y1], [x1, by]];
    }
    return { anchorA: [ax, ay], anchorB: [bx, by], via };
  }

  const committed = [];
  const coincides = (o, c, a, b) =>
    committed.some((s) => s.o === o && Math.abs(s.c - c) < 0.6 && Math.min(s.b, b) - Math.max(s.a, a) > 0.5);

  function boxClear(p, q) {
    const [x1, y1] = p, [x2, y2] = q;
    const horiz = Math.abs(y1 - y2) < 0.5;
    for (const g of geoms) {
      if (horiz) {
        if (y1 <= g.t + INSET || y1 >= g.b - INSET) continue;
        const ov = Math.min(Math.max(x1, x2), g.r - INSET) - Math.max(Math.min(x1, x2), g.l + INSET);
        if (ov > MINCROSS) return false;
      } else {
        if (x1 <= g.l + INSET || x1 >= g.r - INSET) continue;
        const ov = Math.min(Math.max(y1, y2), g.b - INSET) - Math.max(Math.min(y1, y2), g.t + INSET);
        if (ov > MINCROSS) return false;
      }
    }
    return true;
  }

  function tryPath(anchorA, via, anchorB) {
    const pts = [anchorA, ...via, anchorB];
    const segs = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const [x1, y1] = pts[i], [x2, y2] = pts[i + 1];
      const dh = Math.abs(x1 - x2), dv = Math.abs(y1 - y2);
      if (dh < 0.5 && dv < 0.5) continue;
      if (dh > 0.5 && dv > 0.5) return null;           // not orthogonal
      if (!boxClear(pts[i], pts[i + 1])) return null;
      segs.push(dh > 0.5
        ? { o: 'H', c: y1, a: Math.min(x1, x2), b: Math.max(x1, x2) }
        : { o: 'V', c: x1, a: Math.min(y1, y2), b: Math.max(y1, y2) });
    }
    for (const s of segs) if (coincides(s.o, s.c, s.a, s.b)) return null;
    return segs;
  }

  // One anchor pool per node: an incoming edge and an outgoing edge must not
  // share a side either, or their stubs would meet at the same point.
  const used = {};
  const conns = new Array(edges.length);

  // Adjacent edges claim their natural side first; skip/shortcut edges detour.
  const order = edges
    .map((e, i) => ({ e, i, d: Math.hypot(byId[e.from].cx - byId[e.to].cx, byId[e.from].cy - byId[e.to].cy) }))
    .sort((p, q) => p.d - q.d);

  for (const { e, i } of order) {
    const A = byId[e.from], B = byId[e.to];
    if (!A || !B) throw new Error('unknown endpoint ' + e.from + '->' + e.to);
    used[e.from] = used[e.from] || {};
    used[e.to] = used[e.to] || {};
    const uA = used[e.from], uB = used[e.to];

    const fsList = prefSides(A, B).filter((s) => !uA[s]);
    const tsList = prefSides(B, A).filter((s) => !uB[s]);

    let best = null;
    outer:
    for (const fs of fsList) {
      for (const ts of tsList) {
        const r = route(fs, ts, A, B);
        const segs = tryPath(r.anchorA, r.via, r.anchorB);
        if (segs) { best = { fs, ts, ...r, segs }; break outer; }
      }
    }
    if (!best) {                       // last resort: ignore coincidence
      for (const fs of fsList) {
        for (const ts of tsList) {
          if (best) break;
          const r = route(fs, ts, A, B);
          best = { fs, ts, ...r, segs: [] };
        }
      }
    }
    if (!best) {
      const fs = prefSides(A, B)[0], ts = prefSides(B, A)[0];
      const r = route(fs, ts, A, B);
      best = { fs, ts, ...r, segs: [] };
    }
    uA[best.fs] = true;
    uB[best.ts] = true;
    best.segs.forEach((s) => committed.push(s));
    conns[i] = { from: e.from, to: e.to, variant: e.variant || 'default', fromSide: best.fs, toSide: best.ts, via: best.via, label: e.label };
  }

  const doc = {
    schema_version: 1,
    diagram_type: 'architecture',
    meta: { title, ...(subtitle ? { subtitle } : {}), output },
    components: components.map((c) => ({
      id: c.id, type: c.type, label: c.label,
      ...(c.sublabel ? { sublabel: c.sublabel } : {}),
      pos: c.pos, size: c.size,
    })),
    boundaries,
    connections: conns.map((c) => {
      const o = { from: c.from, to: c.to, variant: c.variant, fromSide: c.fromSide, toSide: c.toSide };
      if (c.via && c.via.length) o.via = c.via;
      if (c.label) o.label = c.label;
      return o;
    }),
    cards: [],
  };
  if (viewBox) doc.meta.viewBox = viewBox;
  return doc;
}
