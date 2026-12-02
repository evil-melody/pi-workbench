// verify.mjs -- structural QA for baked archify architecture SVGs.
//   1) coincident (collinear overlapping) arrow segments   [铁律: forbidden]
//   2) arrow segments running through a component box       [visual defect]
import fs from 'fs';

const files = process.argv.slice(2);
const TOL = 2.0;
const MINOV = 14;
const INSET = 2;
const MINCROSS = 3;

const COMP_TYPES = ['frontend', 'backend', 'database', 'cloud', 'security', 'external', 'messagebus'];

function logicalPoints(d) {
  const pts = [];
  const re = /([MLQmlq])\s*([^MLQmlq]*)/g;
  let m;
  while ((m = re.exec(d))) {
    if (m[1].toUpperCase() === 'Q') continue;
    const nums = m[2].trim().split(/[\s,]+/).map(Number).filter((n) => !Number.isNaN(n));
    for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
  }
  return pts;
}

let totalBad = 0;
for (const file of files) {
  const html = fs.readFileSync(file, 'utf8');
  const svg = html.slice(html.indexOf('<svg'), html.indexOf('</svg>') + 6);
  const name = file.split('/').pop();

  // component boxes
  const boxes = [];
  const rectRe = /<rect\s+([^>]*?)\/?>/g;
  let m;
  while ((m = rectRe.exec(svg))) {
    const a = m[1];
    const cls = (a.match(/class="([^"]*)"/) || [])[1] || '';
    if (!COMP_TYPES.some((t) => cls === 'c-' + t)) continue;
    const w = +((a.match(/width="([\d.]+)"/) || [])[1] || 0);
    const h = +((a.match(/height="([\d.]+)"/) || [])[1] || 0);
    if (w < 40 || h < 20) continue;   // skip legend swatches
    boxes.push({
      x: +((a.match(/x="([\d.]+)"/) || [])[1] || 0),
      y: +((a.match(/y="([\d.]+)"/) || [])[1] || 0),
      w, h,
    });
  }

  // arrows
  const paths = [];
  const pathRe = /<path\s+([^>]*?)\/?>/g;
  while ((m = pathRe.exec(svg))) {
    const a = m[1];
    const cls = (a.match(/class="([^"]*)"/) || [])[1] || '';
    if (!cls.startsWith('a-') || /stroke-dasharray/.test(a)) continue;
    const pts = logicalPoints((a.match(/d="([^"]*)"/) || [])[1] || '');
    const segs = [];
    for (let i = 0; i + 1 < pts.length; i++) segs.push([pts[i], pts[i + 1]]);
    if (segs.length) paths.push({ cls, segs, tag: `${pts[0]}=>${pts[pts.length - 1]}` });
  }

  const overlaps = [];
  const crossings = [];
  for (let i = 0; i < paths.length; i++) {
    for (let j = i + 1; j < paths.length; j++) {
      for (const [a1, a2] of paths[i].segs) {
        for (const [b1, b2] of paths[j].segs) {
          const hA = Math.abs(a1[1] - a2[1]) < TOL && Math.abs(a1[0] - a2[0]) > TOL;
          const vA = Math.abs(a1[0] - a2[0]) < TOL && Math.abs(a1[1] - a2[1]) > TOL;
          const hB = Math.abs(b1[1] - b2[1]) < TOL && Math.abs(b1[0] - b2[0]) > TOL;
          const vB = Math.abs(b1[0] - b2[0]) < TOL && Math.abs(b1[1] - b2[1]) > TOL;
          const span = (p, q) => Math.min(Math.max(p[0], p[1]), Math.max(q[0], q[1])) - Math.max(Math.min(p[0], p[1]), Math.min(q[0], q[1]));
          if (hA && hB && Math.abs(a1[1] - b1[1]) < TOL) {
            const ov = span([a1[0], a2[0]], [b1[0], b2[0]]);
            if (ov >= MINOV) overlaps.push(`H y=${a1[1].toFixed(0)} ov=${ov.toFixed(0)}px | ${paths[i].tag} (${paths[i].cls}) || ${paths[j].tag} (${paths[j].cls})`);
          }
          if (vA && vB && Math.abs(a1[0] - b1[0]) < TOL) {
            const ov = span([a1[1], a2[1]], [b1[1], b2[1]]);
            if (ov >= MINOV) overlaps.push(`V x=${a1[0].toFixed(0)} ov=${ov.toFixed(0)}px | ${paths[i].tag} (${paths[i].cls}) || ${paths[j].tag} (${paths[j].cls})`);
          }
        }
      }
    }
  }

  for (const p of paths) {
    for (const [s1, s2] of p.segs) {
      const h = Math.abs(s1[1] - s2[1]) < TOL;
      const v = Math.abs(s1[0] - s2[0]) < TOL;
      for (const b of boxes) {
        let len = 0;
        if (h) {
          const y = s1[1];
          if (y <= b.y + INSET || y >= b.y + b.h - INSET) continue;
          len = Math.min(Math.max(s1[0], s2[0]), b.x + b.w - INSET) - Math.max(Math.min(s1[0], s2[0]), b.x + INSET);
        } else if (v) {
          const x = s1[0];
          if (x <= b.x + INSET || x >= b.x + b.w - INSET) continue;
          len = Math.min(Math.max(s1[1], s2[1]), b.y + b.h - INSET) - Math.max(Math.min(s1[1], s2[1]), b.y + INSET);
        } else continue;
        if (len > MINCROSS) {
          crossings.push(`${p.tag} (${p.cls}) crosses box [${b.x.toFixed(0)},${b.y.toFixed(0)} ${b.w.toFixed(0)}x${b.h.toFixed(0)}] over ${len.toFixed(0)}px`);
        }
      }
    }
  }

  totalBad += overlaps.length + crossings.length;
  console.log(`=== ${name}`);
  console.log(`    arrows=${paths.length} boxes=${boxes.length} overlaps=${overlaps.length} crossings=${crossings.length}`);
  overlaps.forEach((o) => console.log('   OVERLAP  ' + o));
  crossings.forEach((c) => console.log('   CROSS    ' + c));
}
console.log(totalBad === 0 ? '\nALL CLEAN' : `\nTOTAL ISSUES: ${totalBad}`);
