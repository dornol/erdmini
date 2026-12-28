import type { Table } from '#lib/types/erd.ts';
import { GAP_X, GAP_Y, GROUP_GAP, type Pos, type TableSizer } from './layout-shared';

export type LayoutRect = { x: number; y: number; w: number; h: number };

/** Where a finished layout may go: see LayoutOptions in auto-layout.ts. */
export interface PlaceOptions {
  obstacles?: LayoutRect[];
  fixed?: Table[];
  origin?: Pos;
}

type Shift = { dx: number; dy: number };

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Translate a finished layout as a whole so it keeps clear of obstacles
 * (with GAP_X/GAP_Y breathing room); the arrangement itself is preserved.
 *  - With `origin` the block starts there and moves to the nearest free spot.
 *  - With FKs to `fixed` tables it goes beside the obstacles on the side (and
 *    at the offset) that keeps those FK lines shortest — or stays put if that
 *    is already free and better.
 *  - Otherwise, only if it overlaps, it moves right of or below the obstacles,
 *    whichever keeps the combined area closer to square.
 */
export function placeBlock(
  layout: Map<string, Pos>,
  tables: Table[],
  sz: TableSizer,
  options: PlaceOptions = {},
): Map<string, Pos> {
  if (layout.size === 0) return layout;
  const fixed = options.fixed ?? [];
  const obstacles = [
    ...(options.obstacles ?? []),
    ...fixed.map((t) => ({ x: t.position.x, y: t.position.y, w: sz.w(t), h: sz.h(t) })),
  ];

  const rects: (LayoutRect & { id: string })[] = [];
  for (const t of tables) {
    const p = layout.get(t.id);
    if (p) rects.push({ id: t.id, x: p.x, y: p.y, w: sz.w(t), h: sz.h(t) });
  }
  const bbox = (rs: LayoutRect[]) => ({
    minX: Math.min(...rs.map((r) => r.x)),
    minY: Math.min(...rs.map((r) => r.y)),
    maxX: Math.max(...rs.map((r) => r.x + r.w)),
    maxY: Math.max(...rs.map((r) => r.y + r.h)),
  });
  const L = bbox(rects);
  const base: Shift = options.origin
    ? { dx: options.origin.x - L.minX, dy: options.origin.y - L.minY }
    : { dx: 0, dy: 0 };
  const apply = ({ dx, dy }: Shift) => {
    const moved = new Map<string, Pos>();
    for (const [id, p] of layout) moved.set(id, { x: Math.round(p.x + dx), y: Math.round(p.y + dy) });
    return moved;
  };
  if (obstacles.length === 0) return apply(base);

  const O = bbox(obstacles);
  const free = ({ dx, dy }: Shift) => {
    if (L.maxX + dx + GAP_X <= O.minX || O.maxX + GAP_X <= L.minX + dx ||
        L.maxY + dy + GAP_Y <= O.minY || O.maxY + GAP_Y <= L.minY + dy) return true;
    return !rects.some((r) =>
      obstacles.some(
        (o) =>
          r.x + dx < o.x + o.w + GAP_X && o.x < r.x + dx + r.w + GAP_X &&
          r.y + dy < o.y + o.h + GAP_Y && o.y < r.y + dy + r.h + GAP_Y,
      ),
    );
  };

  // FK links between arranged tables and fixed ones, as centre pairs
  const center = (r: LayoutRect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
  const rectById = new Map(rects.map((r) => [r.id, r]));
  const fixedById = new Map(fixed.map((t) => [t.id, t]));
  const links: { m: Pos; f: Pos }[] = [];
  const link = (movingId: string, fixedId: string) => {
    const r = rectById.get(movingId), f = fixedById.get(fixedId);
    if (r && f) links.push({ m: center(r), f: center({ x: f.position.x, y: f.position.y, w: sz.w(f), h: sz.h(f) }) });
  };
  for (const t of tables) for (const fk of t.foreignKeys) link(t.id, fk.referencedTableId);
  for (const f of fixed) for (const fk of f.foreignKeys) link(fk.referencedTableId, f.id);

  // Beside the obstacles' bounding box, aligned with the FK partners when there are any
  const along = (axis: 'x' | 'y', fallback: number) =>
    links.length ? median(links.map((l) => l.f[axis] - l.m[axis])) : fallback;
  const right: Shift = { dx: O.maxX + GROUP_GAP - L.minX, dy: along('y', O.minY - L.minY) };
  const below: Shift = { dx: along('x', O.minX - L.minX), dy: O.maxY + GROUP_GAP - L.minY };
  const leftOf: Shift = { dx: O.minX - GROUP_GAP - L.maxX, dy: along('y', O.minY - L.minY) };
  const above: Shift = { dx: along('x', O.minX - L.minX), dy: O.minY - GROUP_GAP - L.maxY };

  if (options.origin) {
    // Nearest free spot: slide horizontally or vertically past single obstacles
    const cands: Shift[] = [base];
    for (const o of obstacles) {
      cands.push({ dx: o.x + o.w + GAP_X - L.minX, dy: base.dy }, { dx: o.x - GAP_X - L.maxX, dy: base.dy });
      cands.push({ dx: base.dx, dy: o.y + o.h + GAP_Y - L.minY }, { dx: base.dx, dy: o.y - GAP_Y - L.maxY });
    }
    cands.push(right, below, leftOf, above);
    const dist = (c: Shift) => Math.hypot(c.dx - base.dx, c.dy - base.dy);
    cands.sort((a, b) => dist(a) - dist(b));
    return apply(cands.find(free) ?? right);
  }

  if (links.length > 0) {
    const cost = ({ dx, dy }: Shift) => links.reduce((s, l) => s + Math.hypot(l.m.x + dx - l.f.x, l.m.y + dy - l.f.y), 0);
    const cands = [right, below, leftOf, above];
    if (free(base)) cands.unshift(base);
    return apply(cands.reduce((a, b) => (cost(b) < cost(a) ? b : a)));
  }

  if (free(base)) return apply(base);
  const square = ({ dx, dy }: Shift) =>
    Math.max(
      Math.max(O.maxX, L.maxX + dx) - Math.min(O.minX, L.minX + dx),
      Math.max(O.maxY, L.maxY + dy) - Math.min(O.minY, L.minY + dy),
    );
  return apply(square(below) < square(right) ? below : right);
}
