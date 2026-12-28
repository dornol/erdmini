import type { Table } from '#lib/types/erd.ts';
import { TABLE_W } from '#lib/constants/layout.ts';
import type { Pos, TableSizer } from './layout-shared';
import { fkLinePoints, fkLineSides } from './fk-routing';
import { segmentsIntersect } from './layout-score';

/**
 * Untangle a finished layout by local moves, judged on the FK lines as the
 * canvas draws them (side-anchored beziers, see measureLayout):
 *  - swap a table on a crossing line with one of its nearest tables;
 *  - move a table with a single FK neighbour to another spot around it.
 * A move is kept only if it lowers crossings·3 + lines-through-cards·2 +
 * line length (in units of two card widths) and overlaps no card. Tables on
 * the most crossings go first, so the move budget (`maxTries`, a count rather
 * than a time so the result is deterministic) is spent where it helps most.
 * Only lines touching the moved tables are re-measured.
 */
export function untangle(
  tables: Table[],
  start: Map<string, Pos>,
  sz: TableSizer,
  { passes = 8, maxTries = 1500, gap = 30 }: { passes?: number; maxTries?: number; gap?: number } = {},
): Map<string, Pos> {
  const pos = new Map(start);
  const byId = new Map(tables.map((t) => [t.id, t]));
  const ids = tables.map((t) => t.id).filter((id) => pos.has(id));
  type Edge = { a: string; b: string; ca: string; cb: string };
  const edges: Edge[] = [];
  const incident = new Map<string, number[]>(ids.map((id) => [id, []]));
  for (const t of tables) {
    if (!pos.has(t.id)) continue;
    for (const fk of t.foreignKeys) {
      const r = fk.referencedTableId;
      if (r === t.id || !pos.has(r) || !byId.has(r)) continue;
      incident.get(t.id)!.push(edges.length);
      incident.get(r)!.push(edges.length);
      edges.push({ a: t.id, b: r, ca: fk.columnIds[0], cb: fk.referencedColumnIds[0] });
    }
  }
  if (edges.length < 2) return pos;

  type Line = { pts: Pos[]; x0: number; x1: number; y0: number; y1: number; len: number };
  const rects = new Map(ids.map((id) => {
    const p = pos.get(id)!, t = byId.get(id)!;
    return [id, { x: p.x, y: p.y, w: sz.w(t), h: sz.h(t) }];
  }));
  const rect = (id: string) => rects.get(id)!;
  const setPos = (id: string, p: Pos) => {
    pos.set(id, p);
    const r = rects.get(id)!;
    r.x = p.x; r.y = p.y;
  };
  const draw = (e: Edge): Line => {
    const ra = rect(e.a), rb = rect(e.b);
    const ta = byId.get(e.a)!, tb = byId.get(e.b)!;
    const y1 = ra.y + (sz.rowCenter?.(ta, e.ca) ?? ra.h / 2);
    const y2 = rb.y + (sz.rowCenter?.(tb, e.cb) ?? rb.h / 2);
    const { fromRight, toLeft } = fkLineSides(ra.x, ra.w, rb.x, rb.w);
    const pts = fkLinePoints(fromRight ? ra.x + ra.w : ra.x, y1, toLeft ? rb.x : rb.x + rb.w, y2, fromRight, toLeft);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, yy1 = -Infinity, len = 0;
    pts.forEach((p, i) => {
      x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); yy1 = Math.max(yy1, p.y);
      if (i > 0) len += Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y);
    });
    return { pts, x0, x1, y0, y1: yy1, len };
  };
  const lines = edges.map(draw);

  const cross = (i: number, j: number) => {
    const e = edges[i], f = edges[j];
    if (e.a === f.a || e.a === f.b || e.b === f.a || e.b === f.b) return false;
    const l = lines[i], u = lines[j];
    if (u.x0 > l.x1 || u.x1 < l.x0 || u.y0 > l.y1 || u.y1 < l.y0) return false;
    for (let p = 1; p < l.pts.length; p++) {
      const a = l.pts[p - 1], b = l.pts[p];
      for (let q = 1; q < u.pts.length; q++) {
        if (segmentsIntersect(a.x, a.y, b.x, b.y, u.pts[q - 1].x, u.pts[q - 1].y, u.pts[q].x, u.pts[q].y)) return true;
      }
    }
    return false;
  };
  const hits = (i: number, id: string) => {
    const e = edges[i];
    if (e.a === id || e.b === id) return false;
    const l = lines[i], r = rect(id);
    if (r.x > l.x1 || r.x + r.w < l.x0 || r.y > l.y1 || r.y + r.h < l.y0) return false;
    for (let p = 1; p < l.pts.length; p++) {
      if (segmentHitsRect(l.pts[p - 1], l.pts[p], r)) return true;
    }
    return false;
  };

  const UNIT = TABLE_W * 2;
  const CROSS = 3;
  /** Cost of everything that changes when the tables in `moved` move. */
  const localCost = (moved: string[]) => {
    const own = new Set(moved.flatMap((id) => incident.get(id)!));
    let c = 0;
    for (const i of own) {
      c += lines[i].len / UNIT;
      for (let j = 0; j < edges.length; j++) {
        if (j === i || (own.has(j) && j < i)) continue;
        if (cross(i, j)) c += CROSS;
      }
      for (const id of ids) if (hits(i, id)) c += 2;
    }
    for (let j = 0; j < edges.length; j++) {
      if (own.has(j)) continue;
      for (const id of moved) if (hits(j, id)) c += 2;
    }
    return c;
  };
  const overlapsAny = (moved: string[]) => {
    for (const id of moved) {
      const r = rect(id);
      for (const other of ids) {
        if (other === id || (moved.includes(other) && other < id)) continue;
        const s = rect(other);
        if (r.x < s.x + s.w + gap && s.x < r.x + r.w + gap && r.y < s.y + s.h + gap && s.y < r.y + r.h + gap) return true;
      }
    }
    return false;
  };
  const redraw = (moved: string[]) => {
    for (const id of moved) for (const i of incident.get(id)!) lines[i] = draw(edges[i]);
  };
  /** Apply `next` positions if that lowers the local cost; otherwise restore. */
  let tries = 0;
  const tryMove = (next: Map<string, Pos>): boolean => {
    tries++;
    const moved = [...next.keys()];
    const before = localCost(moved);
    const prev = new Map(moved.map((id) => [id, { ...pos.get(id)! }]));
    for (const [id, p] of next) setPos(id, p);
    redraw(moved);
    if (!overlapsAny(moved) && localCost(moved) < before - 1e-6) return true;
    for (const [id, p] of prev) setPos(id, p);
    redraw(moved);
    return false;
  };

  const centre = (id: string) => { const r = rect(id); return { x: r.x + r.w / 2, y: r.y + r.h / 2 }; };
  const neighbours = (id: string) => new Set(incident.get(id)!.map((i) => (edges[i].a === id ? edges[i].b : edges[i].a)));
  for (let pass = 0; pass < passes; pass++) {
    // how many crossings / card hits each table's lines are part of
    const tangle = new Map<string, number>();
    const bump = (i: number) => { for (const id of [edges[i].a, edges[i].b]) tangle.set(id, (tangle.get(id) ?? 0) + 1); };
    for (let i = 0; i < edges.length; i++) {
      for (let j = i + 1; j < edges.length; j++) if (cross(i, j)) { bump(i); bump(j); }
      for (const id of ids) if (hits(i, id)) bump(i);
    }
    if (tangle.size === 0) break;
    let improved = false;
    const order = ids.filter((id) => tangle.has(id)).sort((a, b) => tangle.get(b)! - tangle.get(a)!);
    for (const a of order) {
      if (tries > maxTries) return pos;
      const ca = centre(a);
      // swap with one of the nearest tables (centres exchanged)
      const near = ids.filter((b) => b !== a)
        .map((b) => ({ b, d: Math.hypot(centre(b).x - ca.x, centre(b).y - ca.y) }))
        .sort((p, q) => p.d - q.d).slice(0, 8);
      for (const { b } of near) {
        const ra = rect(a), rb = rect(b);
        const next = new Map([
          [a, { x: rb.x + rb.w / 2 - ra.w / 2, y: rb.y + rb.h / 2 - ra.h / 2 }],
          [b, { x: ra.x + ra.w / 2 - rb.w / 2, y: ra.y + ra.h / 2 - rb.h / 2 }],
        ]);
        if (tryMove(next)) { improved = true; break; }
      }
      // a table hanging off one neighbour: try other spots around that neighbour
      const nbs = neighbours(a);
      if (nbs.size === 1) {
        const [n] = nbs;
        const cn = centre(n), cur = centre(a);
        const dist = Math.max(Math.hypot(cur.x - cn.x, cur.y - cn.y), TABLE_W * 1.6);
        const ra = rect(a);
        for (let k = 0; k < 16; k++) {
          const ang = (Math.PI * 2 * k) / 16;
          const cx = cn.x + Math.cos(ang) * dist * 1.15, cy = cn.y + Math.sin(ang) * dist * 0.75;
          const next = new Map([[a, { x: cx - ra.w / 2, y: cy - ra.h / 2 }]]);
          if (tryMove(next)) improved = true;
        }
      }
    }
    if (!improved) break;
  }
  return pos;
}

function segmentHitsRect(p: Pos, q: Pos, r: { x: number; y: number; w: number; h: number }): boolean {
  const dx = q.x - p.x, dy = q.y - p.y;
  let t0 = 0, t1 = 1;
  const clip = (a: number, b: number) => {
    if (a === 0) return b >= 0;
    const t = b / a;
    if (a < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
    else { if (t < t0) return false; if (t < t1) t1 = t; }
    return true;
  };
  return clip(-dx, p.x - r.x) && clip(dx, r.x + r.w - p.x) && clip(-dy, p.y - r.y) && clip(dy, r.y + r.h - p.y) && t0 < t1;
}
