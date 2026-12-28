import type { Table } from '#lib/types/erd.ts';
import {
  GAP_X, GAP_Y, GROUP_GAP, packGrid, shelfPack, orderGroupsByLinks,
  type Pos, type SubLayout, type TableSizer,
} from './layout-shared';

/**
 * Hub layout: central tables (many FK neighbours) are spread apart, and the
 * tables that hang off each one sit in columns to its left and right.
 *
 * Columns rather than a ring because the canvas starts FK lines from a card's
 * left or right side: a branch beside its hub gets a short, flat line, and
 * branches stacked in a column fan into the hub without crossing each other.
 * A branch above or below its hub would get a C-shaped line around the side.
 *
 *  1. Hubs: per connected component, tables with ≥ 3 neighbours and more than
 *     the component's average (a component without one uses its best-connected
 *     table). Every other table joins the nearest hub (BFS), so a branch's own
 *     branches form a tree under it.
 *  2. Cluster: the hub in the middle; depth-1 branches split left/right (the
 *     side facing tables they link to in other clusters, else balancing
 *     height); deeper tables one column further out, beside their parent.
 *  3. Clusters are placed on a grid ordered so linked clusters sit close, then
 *     re-built once with each branch on the side facing its outside links.
 */
export function hubLayout(tables: Table[], sz: TableSizer): SubLayout {
  if (tables.length === 0) return { positions: new Map(), width: 0, height: 0 };
  const adj = neighbourMap(tables);
  const linked = tables.filter((t) => adj.get(t.id)!.size > 0);
  const orphans = tables.filter((t) => adj.get(t.id)!.size === 0).sort((a, b) => a.name.localeCompare(b.name));

  const blocks = components(linked, adj).map((comp) => componentLayout(comp, adj, sz));
  if (orphans.length > 0) {
    blocks.push(packGrid(orphans, Math.min(3, Math.max(1, Math.ceil(Math.sqrt(orphans.length / 2)))), sz));
  }
  return shelfPack(blocks, GROUP_GAP * 2);
}

const COL_GAP = GAP_X * 2;

type Side = -1 | 1;

interface Cluster {
  hub: Table;
  /** BFS parent of every non-hub member. */
  parent: Map<string, string>;
  depth: Map<string, number>;
  members: Table[];
}

function neighbourMap(tables: Table[]): Map<string, Set<string>> {
  const ids = new Set(tables.map((t) => t.id));
  const adj = new Map<string, Set<string>>(tables.map((t) => [t.id, new Set()]));
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      const r = fk.referencedTableId;
      if (r === t.id || !ids.has(r)) continue;
      adj.get(t.id)!.add(r);
      adj.get(r)!.add(t.id);
    }
  }
  return adj;
}

function components(tables: Table[], adj: Map<string, Set<string>>): Table[][] {
  const byId = new Map(tables.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const out: Table[][] = [];
  for (const start of [...tables].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))) {
    if (seen.has(start.id)) continue;
    const comp: Table[] = [];
    const queue = [start.id];
    seen.add(start.id);
    for (let i = 0; i < queue.length; i++) {
      comp.push(byId.get(queue[i])!);
      for (const nb of adj.get(queue[i])!) if (!seen.has(nb)) { seen.add(nb); queue.push(nb); }
    }
    out.push(comp);
  }
  return out.sort((a, b) => b.length - a.length);
}

/** Hubs of a component, most connected first, and each hub's cluster (BFS from all hubs at once). */
function buildClusters(comp: Table[], adj: Map<string, Set<string>>): Cluster[] {
  const deg = (t: Table) => adj.get(t.id)!.size;
  const byName = (a: Table, b: Table) => deg(b) - deg(a) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  // A hub has at least three branches: neighbours less connected than itself.
  const branches = (t: Table) => [...adj.get(t.id)!].filter((n) => adj.get(n)!.size < deg(t)).length;
  let hubs = comp.filter((t) => branches(t) >= 3).sort(byName);
  if (hubs.length === 0) hubs = [[...comp].sort(byName)[0]];

  const byId = new Map(comp.map((t) => [t.id, t]));
  const owner = new Map<string, string>();
  const hubRank = (a: string, b: string) => {
    const [ha, hb] = [byId.get(a)!, byId.get(b)!];
    return deg(ha) - deg(hb) || ha.name.localeCompare(hb.name) || ha.id.localeCompare(hb.id);
  };
  const clusters = new Map<string, Cluster>(
    hubs.map((h) => [h.id, { hub: h, parent: new Map(), depth: new Map([[h.id, 0]]), members: [h] }]),
  );
  for (const h of hubs) owner.set(h.id, h.id);
  // Grow all clusters one BFS level at a time. A table reachable from several
  // clusters at the same distance joins the least-connected hub: tasks, not
  // accounts, owns task_comments — the generic hub everything points at gets
  // only what has nowhere more specific to go.
  let frontier = hubs.map((h) => h.id);
  while (frontier.length > 0) {
    const claim = new Map<string, string>(); // table → parent in the frontier
    for (const id of frontier) {
      for (const nb of adj.get(id)!) {
        if (owner.has(nb)) continue;
        const prev = claim.get(nb);
        if (prev === undefined || hubRank(owner.get(id)!, owner.get(prev)!) < 0) claim.set(nb, id);
      }
    }
    for (const [id, parent] of claim) {
      const c = clusters.get(owner.get(parent)!)!;
      owner.set(id, c.hub.id);
      c.parent.set(id, parent);
      c.depth.set(id, c.depth.get(parent)! + 1);
      c.members.push(byId.get(id)!);
    }
    frontier = [...claim.keys()];
  }
  return [...clusters.values()];
}

/** Net direction of a table's links to other clusters: x −1 left / +1 right per link, y up / down. */
type Pull = { x: number; y: number };

/** Lay out one cluster, each branch facing its links to other clusters (`pull`). */
function clusterLayout(c: Cluster, sz: TableSizer, pull: Map<string, Pull>): SubLayout {
  const children = new Map<string, Table[]>();
  for (const t of c.members) {
    const p = c.parent.get(t.id);
    if (p) (children.get(p) ?? children.set(p, []).get(p)!).push(t);
  }
  const subtree = (t: Table): Table[] => [t, ...(children.get(t.id) ?? []).flatMap(subtree)];
  // vertical pull of a table and everything hanging off it
  const pullY = new Map<string, number>();
  for (const t of c.members) pullY.set(t.id, subtree(t).reduce((s, x) => s + (pull.get(x.id)?.y ?? 0), 0));

  // Split depth-1 branches between the two sides.
  const branches = (children.get(c.hub.id) ?? []).map((t) => {
    const tree = subtree(t);
    return {
      root: t,
      tree,
      // tallest of the branch's columns
      height: Math.max(...[...new Set(tree.map((x) => c.depth.get(x.id)!))].map((d) =>
        tree.filter((x) => c.depth.get(x.id) === d).reduce((s, x) => s + sz.h(x) + GAP_Y, 0))),
      pull: tree.reduce((s, x) => s + (pull.get(x.id)?.x ?? 0), 0),
    };
  });
  const sideOf = new Map<string, Side>();
  const load: Record<Side, number> = { [-1]: 0, [1]: 0 } as Record<Side, number>;
  const sorted = [...branches].sort((a, b) => Math.abs(b.pull) - Math.abs(a.pull) || b.height - a.height);
  for (const b of sorted) {
    // a branch linked to another cluster faces it; the rest balance the two sides
    const side: Side = b.pull !== 0 ? (b.pull < 0 ? -1 : 1) : load[1] <= load[-1] ? 1 : -1;
    load[side] += b.height;
    for (const x of b.tree) sideOf.set(x.id, side);
  }

  // One column per (side, depth); a long column splits into sub-columns.
  const maxRows = Math.max(4, Math.ceil(Math.sqrt(c.members.length) * 1.5));
  const hubH = sz.h(c.hub);
  const centerY = new Map<string, number>([[c.hub.id, hubH / 2]]);
  const x = new Map<string, number>([[c.hub.id, 0]]);
  const maxDepth = Math.max(0, ...c.depth.values());
  for (const side of [-1, 1] as Side[]) {
    let edge = side === 1 ? sz.w(c.hub) : 0; // outer edge reached so far on this side
    for (let d = 1; d <= maxDepth; d++) {
      const col = c.members.filter((t) => c.depth.get(t.id) === d && sideOf.get(t.id) === side);
      if (col.length === 0) continue;
      const want = (t: Table) => centerY.get(c.parent.get(t.id)!)!;
      col.sort((a, b) => want(a) - want(b) || pullY.get(a.id)! - pullY.get(b.id)! || a.name.localeCompare(b.name));
      // A long column becomes nested sub-columns: the outermost holds the middle
      // of the order, each inner one the cards just above and below that span.
      // Lines from an outer card then reach the hub through the inner column's
      // gap instead of across its cards.
      const layers = bracketLayers(col, Math.ceil(col.length / maxRows));
      const xs = layers.map((layer) => {
        const w = Math.max(...[...layer.above, ...layer.below].map((t) => sz.w(t)));
        const left = side === 1 ? edge + COL_GAP : edge - COL_GAP - w;
        edge = side === 1 ? left + w : left;
        return { left, w };
      });
      let top = Infinity, bottom = -Infinity;
      for (let l = layers.length - 1; l >= 0; l--) {
        const { above, below } = layers[l];
        const place = (t: Table, cy: number) => {
          centerY.set(t.id, cy);
          x.set(t.id, side === 1 ? xs[l].left : xs[l].left + xs[l].w - sz.w(t));
          top = Math.min(top, cy - sz.h(t) / 2);
          bottom = Math.max(bottom, cy + sz.h(t) / 2);
        };
        if (l === layers.length - 1) {
          stack(above, want, sz).forEach((cy, i) => place(above[i], cy));
          continue;
        }
        const [t0, b0] = [top, bottom];
        let y = t0 - GAP_Y;
        for (let i = above.length - 1; i >= 0; i--) { place(above[i], y - sz.h(above[i]) / 2); y -= sz.h(above[i]) + GAP_Y; }
        y = b0 + GAP_Y;
        for (const t of below) { place(t, y + sz.h(t) / 2); y += sz.h(t) + GAP_Y; }
      }
    }
  }

  const positions = new Map<string, Pos>();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const t of c.members) {
    const px = x.get(t.id)!, py = centerY.get(t.id)! - sz.h(t) / 2;
    positions.set(t.id, { x: px, y: py });
    minX = Math.min(minX, px); minY = Math.min(minY, py);
    maxX = Math.max(maxX, px + sz.w(t)); maxY = Math.max(maxY, py + sz.h(t));
  }
  for (const [id, p] of positions) positions.set(id, { x: p.x - minX, y: p.y - minY });
  return { positions, width: maxX - minX, height: maxY - minY };
}

/**
 * Split an ordered column into `k` nested layers, innermost first. The
 * outermost layer is the middle run of the order (in `above`); every other
 * layer takes the cards just before (`above`) and after (`below`) the span of
 * the layers outside it.
 */
function bracketLayers(col: Table[], k: number): { above: Table[]; below: Table[] }[] {
  if (k <= 1) return [{ above: col, below: [] }];
  const per = Math.ceil(col.length / k);
  const start = Math.floor((col.length - per) / 2);
  const layers = [{ above: col.slice(start, start + per), below: [] as Table[] }];
  let lo = start, hi = start + per;
  while (lo > 0 || hi < col.length) {
    const nAbove = Math.min(lo, Math.ceil(per / 2) + Math.max(0, hi + Math.floor(per / 2) - col.length));
    const nBelow = Math.min(col.length - hi, per - nAbove);
    layers.push({ above: col.slice(lo - nAbove, lo), below: col.slice(hi, hi + nBelow) });
    lo -= nAbove;
    hi += nBelow;
  }
  return layers.reverse();
}

/**
 * Centres for tables stacked in one column, in the given order: as close to
 * each one's wanted centre as the order and GAP_Y allow (least-squares on
 * runs of touching cards).
 */
function stack(col: Table[], want: (t: Table) => number, sz: TableSizer): number[] {
  type Run = { start: number; end: number; sumOff: number; heights: number; top: number };
  const runs: Run[] = [];
  col.forEach((t, i) => {
    const h = sz.h(t);
    // offset of this card's centre from the run's top
    let run: Run = { start: i, end: i, sumOff: want(t) - h / 2, heights: h, top: 0 };
    run.top = run.sumOff;
    runs.push(run);
    while (runs.length > 1) {
      const prev = runs[runs.length - 2];
      if (prev.top + prev.heights + GAP_Y <= run.top) break;
      runs.pop();
      const n1 = prev.end - prev.start + 1, n2 = run.end - run.start + 1;
      // card centres of `run` sit prev.heights + GAP_Y lower than in their own run
      const merged: Run = {
        start: prev.start, end: run.end,
        sumOff: prev.sumOff + run.sumOff - n2 * (prev.heights + GAP_Y),
        heights: prev.heights + GAP_Y + run.heights, top: 0,
      };
      merged.top = merged.sumOff / (n1 + n2);
      runs[runs.length - 1] = merged;
      run = merged;
    }
  });
  const out: number[] = [];
  for (const r of runs) {
    let y = r.top;
    for (let i = r.start; i <= r.end; i++) {
      const h = sz.h(col[i]);
      out.push(y + h / 2);
      y += h + GAP_Y;
    }
  }
  return out;
}

function componentLayout(comp: Table[], adj: Map<string, Set<string>>, sz: TableSizer): SubLayout {
  const byId = new Map(comp.map((t) => [t.id, t]));
  const clusters = buildClusters(comp, adj);
  const clusterOf = new Map<string, number>();
  clusters.forEach((c, i) => c.members.forEach((t) => clusterOf.set(t.id, i)));

  const build = (pull: Map<string, Pull>) => new Map(clusters.map((c, i) => [String(i), clusterLayout(c, sz, pull)]));
  const hubIds = new Set(clusters.map((c) => c.hub.id));
  const arrangeBlocks = (blocks: SubLayout[]) => arrangeClusters(blocks, hubIds, sz, byId);
  const arrange = (subs: Map<string, SubLayout>, order: string[]) => arrangeBlocks(order.map((k) => subs.get(k)!));

  let subs = build(new Map());
  const order = orderGroupsByLinks(comp, clusters.map((_, i) => String(i)), subs, arrangeBlocks);
  let pos = arrange(subs, order);

  // Re-build each cluster with branches facing their outside links: on the
  // side toward them, and at the top or bottom of their column.
  if (clusters.length > 1) {
    const centre = (id: string) => {
      const p = pos.get(id)!, t = byId.get(id)!;
      return { x: p.x + sz.w(t) / 2, y: p.y + sz.h(t) / 2 };
    };
    const hubC = clusters.map((c) => centre(c.hub.id));
    const pull = new Map<string, Pull>();
    for (const t of comp) {
      const ci = clusterOf.get(t.id)!;
      const own = hubC[ci];
      const p = { x: 0, y: 0 };
      for (const nb of adj.get(t.id)!) {
        const cj = clusterOf.get(nb)!;
        if (cj === ci) continue;
        const dx = hubC[cj].x - own.x, dy = centre(nb).y - own.y;
        if (Math.abs(dx) > sz.w(clusters[ci].hub) / 2) p.x += Math.sign(dx);
        if (Math.abs(dy) > sz.h(clusters[ci].hub) / 2) p.y += Math.sign(dy);
      }
      if (p.x !== 0 || p.y !== 0) pull.set(t.id, p);
    }
    subs = build(pull);
    pos = arrange(subs, order);
  }

  const positions = new Map<string, Pos>();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const t of comp) {
    const p = pos.get(t.id)!;
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + sz.w(t)); maxY = Math.max(maxY, p.y + sz.h(t));
  }
  for (const t of comp) {
    const p = pos.get(t.id)!;
    positions.set(t.id, { x: p.x - minX, y: p.y - minY });
  }
  return { positions, width: maxX - minX, height: maxY - minY };
}

/**
 * Place cluster blocks in rows of about √n, left to right, each block shifted
 * so the hubs in a row share one centre line — a hub-to-hub FK is then flat.
 */
function arrangeClusters(blocks: SubLayout[], hubIds: Set<string>, sz: TableSizer, byId: Map<string, Table>): Map<string, Pos> {
  const hubCY = blocks.map((b) => {
    for (const [id, p] of b.positions) if (hubIds.has(id)) return p.y + sz.h(byId.get(id)!) / 2;
    return b.height / 2;
  });
  const perRow = Math.ceil(Math.sqrt(blocks.length));
  const out = new Map<string, Pos>();
  let top = 0;
  for (let r = 0; r * perRow < blocks.length; r++) {
    const row = blocks.slice(r * perRow, (r + 1) * perRow).map((b, i) => ({ b, cy: hubCY[r * perRow + i] }));
    const anchor = Math.max(...row.map((e) => e.cy));
    let x = 0, bottom = top;
    for (const { b, cy } of row) {
      const dy = top + anchor - cy;
      for (const [id, p] of b.positions) out.set(id, { x: p.x + x, y: p.y + dy });
      x += b.width + GROUP_GAP + GAP_X;
      bottom = Math.max(bottom, dy + b.height);
    }
    top = bottom + GROUP_GAP + GAP_Y;
  }
  return out;
}
