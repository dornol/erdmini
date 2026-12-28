import type { Table } from '#lib/types/erd.ts';
import { TABLE_W } from '#lib/constants/layout.ts';
import type { Pos, TableSizer } from './layout-shared';
import { fkLinePoints, fkLineSides } from './fk-routing';

/** Readability measurements of a finished layout (FK lines approximated as centre-to-centre segments). */
export interface LayoutMetrics {
  /** FK lines measured (self-references excluded). */
  edges: number;
  /** Pairs of FK lines that cross. */
  crossings: number;
  /** FK lines that pass through a third table's card. */
  through: number;
  /** Sum of FK line lengths. */
  edgeLength: number;
  width: number;
  height: number;
}

export function segmentsIntersect(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): boolean {
  const ccw = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const d1 = ccw(cx, cy, dx, dy, ax, ay);
  const d2 = ccw(cx, cy, dx, dy, bx, by);
  const d3 = ccw(ax, ay, bx, by, cx, cy);
  const d4 = ccw(ax, ay, bx, by, dx, dy);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0))
      && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** Liang–Barsky: does segment (x1,y1)-(x2,y2) enter the rectangle? */
function segmentHitsRect(
  x1: number, y1: number, x2: number, y2: number,
  rx: number, ry: number, rw: number, rh: number,
): boolean {
  const dx = x2 - x1, dy = y2 - y1;
  let t0 = 0, t1 = 1;
  const clip = (p: number, q: number) => {
    if (p === 0) return q >= 0;
    const r = q / p;
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
    else { if (r < t0) return false; if (r < t1) t1 = r; }
    return true;
  };
  return clip(-dx, x1 - rx) && clip(dx, rx + rw - x1) && clip(-dy, y1 - ry) && clip(dy, ry + rh - y1) && t0 < t1;
}

/** FK-linked table pairs within `tables` (self-references and duplicates dropped). */
export function fkPairs(tables: Table[]): [string, string][] {
  const ids = new Set(tables.map((t) => t.id));
  const seen = new Set<string>();
  const pairs: [string, string][] = [];
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      const r = fk.referencedTableId;
      if (r === t.id || !ids.has(r)) continue;
      const key = t.id < r ? `${t.id}|${r}` : `${r}|${t.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push([t.id, r]);
    }
  }
  return pairs;
}

/**
 * Measure a layout as the canvas would draw it: each FK becomes the un-routed
 * bezier from its FK column row to the referenced row, leaving by the side
 * the canvas picks (see fkLineSides), sampled into a polyline.
 */
export function measureLayout(tables: Table[], positions: Map<string, Pos>, sz: TableSizer): LayoutMetrics {
  const rect = new Map<string, { x: number; y: number; w: number; h: number }>();
  const byId = new Map<string, Table>();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const t of tables) {
    const p = positions.get(t.id);
    if (!p) continue;
    const r = { x: p.x, y: p.y, w: sz.w(t), h: sz.h(t) };
    rect.set(t.id, r);
    byId.set(t.id, t);
    minX = Math.min(minX, r.x); minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h);
  }

  type Line = { a: string; b: string; pts: Pos[]; minX: number; maxX: number; minY: number; maxY: number };
  const lines: Line[] = [];
  for (const t of tables) {
    const ra = rect.get(t.id);
    if (!ra) continue;
    for (const fk of t.foreignKeys) {
      const ref = byId.get(fk.referencedTableId);
      const rb = ref && rect.get(ref.id);
      if (!ref || !rb || ref.id === t.id) continue;
      const y1 = ra.y + (sz.rowCenter?.(t, fk.columnIds[0]) ?? ra.h / 2);
      const y2 = rb.y + (sz.rowCenter?.(ref, fk.referencedColumnIds[0]) ?? rb.h / 2);
      const { fromRight, toLeft } = fkLineSides(ra.x, ra.w, rb.x, rb.w);
      const pts = fkLinePoints(fromRight ? ra.x + ra.w : ra.x, y1, toLeft ? rb.x : rb.x + rb.w, y2, fromRight, toLeft);
      lines.push({
        a: t.id, b: ref.id, pts,
        minX: Math.min(...pts.map((p) => p.x)), maxX: Math.max(...pts.map((p) => p.x)),
        minY: Math.min(...pts.map((p) => p.y)), maxY: Math.max(...pts.map((p) => p.y)),
      });
    }
  }

  const crosses = (l: Line, u: Line) => {
    for (let i = 1; i < l.pts.length; i++) {
      const p = l.pts[i - 1], q = l.pts[i];
      for (let j = 1; j < u.pts.length; j++) {
        if (segmentsIntersect(p.x, p.y, q.x, q.y, u.pts[j - 1].x, u.pts[j - 1].y, u.pts[j].x, u.pts[j].y)) return true;
      }
    }
    return false;
  };

  let crossings = 0, through = 0, edgeLength = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    for (let k = 1; k < l.pts.length; k++) edgeLength += Math.hypot(l.pts[k].x - l.pts[k - 1].x, l.pts[k].y - l.pts[k - 1].y);
    for (let j = i + 1; j < lines.length; j++) {
      const u = lines[j];
      if (l.a === u.a || l.a === u.b || l.b === u.a || l.b === u.b) continue;
      if (u.minX > l.maxX || u.maxX < l.minX || u.minY > l.maxY || u.maxY < l.minY) continue;
      if (crosses(l, u)) crossings++;
    }
    for (const [id, r] of rect) {
      if (id === l.a || id === l.b) continue;
      if (r.x > l.maxX || r.x + r.w < l.minX || r.y > l.maxY || r.y + r.h < l.minY) continue;
      for (let k = 1; k < l.pts.length; k++) {
        if (segmentHitsRect(l.pts[k - 1].x, l.pts[k - 1].y, l.pts[k].x, l.pts[k].y, r.x, r.y, r.w, r.h)) { through++; break; }
      }
    }
  }
  return {
    edges: lines.length,
    crossings,
    through,
    edgeLength,
    width: rect.size ? maxX - minX : 0,
    height: rect.size ? maxY - minY : 0,
  };
}

/**
 * One number to compare layouts of the same tables (lower is better): crossings,
 * lines through cards (worse than a crossing), line length in units of a few
 * card widths, and a penalty for very lopsided canvases that force scrolling.
 */
export function layoutScore(m: LayoutMetrics): number {
  const base = m.crossings + 2 * m.through + m.edgeLength / (TABLE_W * 4);
  const aspect = Math.max(m.width, m.height) / Math.max(1, Math.min(m.width, m.height));
  return base * Math.max(1, aspect / 2.5);
}
