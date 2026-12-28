import type { Table } from '#lib/types/erd.ts';
import { GAP_X, GAP_Y, GROUP_GAP, packGrid, shelfPack, type Pos, type SubLayout, type TableSizer } from './layout-shared';

/**
 * Layered (Sugiyama-style) layout for FK graphs. Referenced tables sit in
 * earlier layers than the tables that reference them.
 *
 * Pipeline per connected component:
 *  1. Cycle removal     — drop DFS back edges (self-references ignored)
 *  2. Layering          — longest path, then pull reference-only tables down next
 *                         to their nearest child
 *  3. Dummy nodes       — split edges spanning several layers
 *  4. Crossing min.     — alternating barycenter sweeps + adjacent transposition,
 *                         keeping the best ordering found
 *  5. Coordinates       — each layer placed as close as possible to its
 *                         neighbors while keeping order and spacing (weighted
 *                         isotonic regression, exact per layer). In LR the target
 *                         is the FK row, not the card centre: a child's FK column
 *                         row is lined up with the parent's referenced PK row so
 *                         the FK line runs straight across.
 * Over-wide layers are wrapped after a first ordering pass: their sink tables are
 * dealt round-robin (in order) into extra rows, so children stay under their parent
 * as a compact block, then ordering runs again.
 * Components are packed into shelves; tables with no FK at all go into a grid
 * block beside the graph — to its right in TB, below it in LR — sized to match it.
 *
 * Direction 'TB' stacks layers top→bottom (referenced tables on top); 'LR' puts
 * referenced tables on the left. Deterministic for the same input.
 */
export type LayerDirection = 'TB' | 'LR';

const SWEEPS = 12;
const TRANSPOSE_PASSES = 4;
const COORD_ROUNDS = 8;
// Dummy nodes only steer ordering/positions (FK lines are drawn table to table),
// so they reserve almost no room: a wide channel per long edge bloats busy layers.
const DUMMY_BREADTH = 0;
const DUMMY_GAP = 20; // between a dummy and a table
const DUMMY_DUMMY_GAP = 6;
const DUMMY_WEIGHT = 4;

interface LNode {
  id: string;
  table?: Table; // undefined for dummy nodes
  layer: number;
  breadth: number; // extent along the layer (width in TB)
  depth: number; // extent across layers (height in TB)
  up: LNode[]; // neighbors in layer - 1
  down: LNode[]; // neighbors in layer + 1
  // Per neighbor: this node's centre should sit at neighbor.center + offset to
  // line up the two ends of the edge (0 when aligning centres).
  upOff: number[];
  downOff: number[];
  order: number;
  center: number;
}

export function hierarchicalLayout(
  tables: Table[],
  sz: TableSizer,
  direction: LayerDirection = 'TB',
): SubLayout {
  if (tables.length === 0) return { positions: new Map(), width: 0, height: 0 };

  const parents = fkParents(tables);
  const hasChild = new Set<string>();
  for (const ps of parents.values()) for (const p of ps) hasChild.add(p);
  const orphans = tables.filter((t) => parents.get(t.id)!.length === 0 && !hasChild.has(t.id));
  const connected = tables.filter((t) => parents.get(t.id)!.length > 0 || hasChild.has(t.id));

  const sortedOrphans = [...orphans].sort(byName);
  if (connected.length === 0) return packGrid(sortedOrphans, Math.ceil(Math.sqrt(orphans.length)), sz);

  const graph = shelfPack(components(connected, parents).map((comp) => layoutComponent(comp, parents, sz, direction)));
  if (orphans.length === 0) return graph;
  return placeBeside(graph, orphanBlock(sortedOrphans, graph, sz, direction), direction);
}

/**
 * Grid of orphan tables that matches the graph: in TB it is a column strip no
 * taller than the graph (fewest columns that fit); in LR a row strip no wider
 * than the graph (most columns that fit).
 */
function orphanBlock(orphans: Table[], graph: SubLayout, sz: TableSizer, dir: LayerDirection): SubLayout {
  if (dir === 'TB') {
    for (let cols = 1; cols < orphans.length; cols++) {
      const block = packGrid(orphans, cols, sz);
      if (block.height <= graph.height) return block;
    }
    return packGrid(orphans, orphans.length, sz);
  }
  for (let cols = orphans.length; cols > 1; cols--) {
    const block = packGrid(orphans, cols, sz);
    if (block.width <= graph.width) return block;
  }
  return packGrid(orphans, 1, sz);
}

function placeBeside(graph: SubLayout, side: SubLayout, dir: LayerDirection): SubLayout {
  const positions = new Map(graph.positions);
  const [dx, dy] = dir === 'TB' ? [graph.width + GROUP_GAP, 0] : [0, graph.height + GROUP_GAP];
  for (const [id, p] of side.positions) positions.set(id, { x: p.x + dx, y: p.y + dy });
  return dir === 'TB'
    ? { positions, width: dx + side.width, height: Math.max(graph.height, side.height) }
    : { positions, width: Math.max(graph.width, side.width), height: dy + side.height };
}

// ─── Graph helpers ──────────────────────────────────────────────────

function byName(a: Table, b: Table): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

/** Referenced tables of each table (deduplicated, self-refs and outside refs dropped). */
function fkParents(tables: Table[]): Map<string, string[]> {
  const ids = new Set(tables.map((t) => t.id));
  const parents = new Map<string, string[]>();
  for (const t of tables) {
    const refs = new Set<string>();
    for (const fk of t.foreignKeys) {
      if (fk.referencedTableId !== t.id && ids.has(fk.referencedTableId)) refs.add(fk.referencedTableId);
    }
    parents.set(t.id, [...refs].sort());
  }
  return parents;
}

/** Undirected connected components, largest first (ties by first table name). */
function components(tables: Table[], parents: Map<string, string[]>): Table[][] {
  const byId = new Map(tables.map((t) => [t.id, t]));
  const adj = new Map<string, string[]>(tables.map((t) => [t.id, []]));
  for (const t of tables) {
    for (const p of parents.get(t.id)!) {
      if (!byId.has(p)) continue;
      adj.get(t.id)!.push(p);
      adj.get(p)!.push(t.id);
    }
  }
  const seen = new Set<string>();
  const result: Table[][] = [];
  for (const start of [...tables].sort(byName)) {
    if (seen.has(start.id)) continue;
    const comp: Table[] = [];
    const queue = [start.id];
    seen.add(start.id);
    while (queue.length > 0) {
      const id = queue.shift()!;
      comp.push(byId.get(id)!);
      for (const nb of adj.get(id)!) {
        if (!seen.has(nb)) {
          seen.add(nb);
          queue.push(nb);
        }
      }
    }
    result.push(comp);
  }
  return result.sort((a, b) => b.length - a.length);
}

/** Drop DFS back edges (visiting by name) so the parent relation becomes a DAG. */
function breakCycles(tables: Table[], parents: Map<string, string[]>): Map<string, string[]> {
  const state = new Map<string, 1 | 2>(); // 1 = on stack, 2 = done
  const dag = new Map<string, string[]>();
  for (const root of [...tables].sort(byName)) {
    if (state.has(root.id)) continue;
    const stack: Array<{ id: string; next: number }> = [{ id: root.id, next: 0 }];
    state.set(root.id, 1);
    dag.set(root.id, []);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const ps = parents.get(top.id)!;
      if (top.next >= ps.length) {
        state.set(top.id, 2);
        stack.pop();
        continue;
      }
      const p = ps[top.next++];
      const st = state.get(p);
      if (st === 1) continue; // back edge → part of a cycle
      dag.get(top.id)!.push(p);
      if (st === undefined) {
        state.set(p, 1);
        dag.set(p, []);
        stack.push({ id: p, next: 0 });
      }
    }
  }
  return dag;
}

// ─── Layering ───────────────────────────────────────────────────────

/** Longest-path layers from the roots (tables that reference nothing). */
function longestPathLayers(ids: string[], dag: Map<string, string[]>): Map<string, number> {
  const layer = new Map<string, number>();
  for (const start of ids) {
    const stack = [start];
    while (stack.length > 0) {
      const id = stack[stack.length - 1];
      if (layer.has(id)) { stack.pop(); continue; }
      const ps = dag.get(id)!;
      const pending = ps.filter((p) => !layer.has(p));
      if (pending.length > 0) { stack.push(...pending); continue; }
      layer.set(id, ps.length === 0 ? 0 : Math.max(...ps.map((p) => layer.get(p)!)) + 1);
      stack.pop();
    }
  }
  return layer;
}

/**
 * Assign layers: longest path, then pull every root down to just above its
 * nearest child (a lookup table used only by deep tables shouldn't sit at the
 * very top with long edges). Result is compacted to 0..k.
 */
export function assignLayers(tables: Table[], dag: Map<string, string[]>): Map<string, number> {
  const ids = [...tables].sort(byName).map((t) => t.id);
  const layer = longestPathLayers(ids, dag);

  const children = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const id of ids) for (const p of dag.get(id)!) children.get(p)!.push(id);

  for (const id of ids) {
    if (dag.get(id)!.length > 0) continue;
    const ch = children.get(id)!;
    if (ch.length > 0) layer.set(id, Math.min(...ch.map((c) => layer.get(c)!)) - 1);
  }

  // Compact to 0..k (order between layers is preserved)
  const distinct = [...new Set(layer.values())].sort((a, b) => a - b);
  const rank = new Map(distinct.map((l, i) => [l, i]));
  for (const [id, l] of layer) layer.set(id, rank.get(l)!);
  return layer;
}

// ─── Per-component pipeline ─────────────────────────────────────────

function layoutComponent(
  tables: Table[],
  parents: Map<string, string[]>,
  sz: TableSizer,
  dir: LayerDirection,
): SubLayout {
  const dag = breakCycles(tables, parents);
  let layers = buildLayers(tables, dag, assignLayers(tables, dag), sz, dir);
  orderLayers(layers);
  const wrapped = wrapWideLayers(layers, Math.max(4, Math.ceil(Math.sqrt(tables.length) * 1.5)));
  if (wrapped) {
    layers = buildLayers(tables, dag, wrapped, sz, dir);
    orderLayers(layers);
  }
  assignCoordinates(layers);
  return toSubLayout(layers, dir);
}

/**
 * For each layer with more than `maxPerLayer` tables, deal its sink tables (no
 * children, so they can move down freely) round-robin in their current order into
 * extra rows inserted right below it. Round-robin keeps each parent's children
 * spread evenly over the rows directly beneath it instead of stair-stepping.
 * Returns the new layer of every table, or null if nothing is too wide.
 */
function wrapWideLayers(layers: LNode[][], maxPerLayer: number): Map<string, number> | null {
  const rows = layers.map((layer) => {
    const real = layer.filter((n) => n.table).length;
    const sinks = layer.filter((n) => n.table && n.down.length === 0).length;
    if (real <= maxPerLayer || sinks === 0) return 1;
    return Math.min(sinks, Math.ceil(real / maxPerLayer));
  });
  if (rows.every((r) => r === 1)) return null;

  const result = new Map<string, number>();
  let base = 0;
  layers.forEach((layer, i) => {
    let j = 0;
    for (const n of layer) {
      if (!n.table) continue;
      const isSink = n.down.length === 0;
      result.set(n.id, isSink && rows[i] > 1 ? base + (j++ % rows[i]) : base);
    }
    base += rows[i];
  });
  return result;
}

function buildLayers(
  tables: Table[],
  dag: Map<string, string[]>,
  layerOf: Map<string, number>,
  sz: TableSizer,
  dir: LayerDirection,
): LNode[][] {
  const count = Math.max(...layerOf.values()) + 1;
  const layers: LNode[][] = Array.from({ length: count }, () => []);
  const nodes = new Map<string, LNode>();
  const add = (n: LNode) => { layers[n.layer].push(n); return n; };

  for (const t of [...tables].sort(byName)) {
    const [w, h] = [sz.w(t), sz.h(t)];
    nodes.set(t.id, add({
      id: t.id, table: t, layer: layerOf.get(t.id)!,
      breadth: dir === 'TB' ? w : h, depth: dir === 'TB' ? h : w,
      up: [], down: [], upOff: [], downOff: [], order: 0, center: 0,
    }));
  }

  // Edge end offsets relative to node centres, along the layer axis. Only LR
  // places layers side by side, so only there do FK rows (vertical) line up.
  const portOf = (t: Table, columnId: string | undefined, breadth: number) => {
    if (dir !== 'LR' || !columnId || !sz.rowCenter) return 0;
    const y = sz.rowCenter(t, columnId);
    return y === undefined ? 0 : y - breadth / 2;
  };
  // `upperPort`/`lowerPort`: offset of the edge's end on each node from its centre
  const link = (upper: LNode, lower: LNode, upperPort: number, lowerPort: number) => {
    upper.down.push(lower);
    upper.downOff.push(lowerPort - upperPort);
    lower.up.push(upper);
    lower.upOff.push(upperPort - lowerPort);
  };
  for (const t of [...tables].sort(byName)) {
    const child = nodes.get(t.id)!;
    for (const pid of dag.get(t.id)!) {
      const parent = nodes.get(pid)!;
      const fk = t.foreignKeys.find((f) => f.referencedTableId === pid);
      const parentPort = portOf(parent.table!, fk?.referencedColumnIds[0], parent.breadth);
      const childPort = portOf(t, fk?.columnIds[0], child.breadth);
      let upper = parent;
      let upperPort = parentPort;
      for (let l = parent.layer + 1; l < child.layer; l++) {
        const dummy = add({
          id: `${pid}→${t.id}#${l}`, layer: l, breadth: DUMMY_BREADTH, depth: 0,
          up: [], down: [], upOff: [], downOff: [], order: 0, center: 0,
        });
        link(upper, dummy, upperPort, 0);
        upper = dummy;
        upperPort = 0;
      }
      link(upper, child, upperPort, childPort);
    }
  }
  return layers;
}

// ─── Crossing minimization ──────────────────────────────────────────

function setOrder(layer: LNode[]): void {
  layer.forEach((n, i) => (n.order = i));
}

/** Crossings between layer i and i+1 (edges sorted by upper order, inversions of lower order). */
function crossingsBetween(upper: LNode[]): number {
  const lowerOrders: number[] = [];
  for (const u of upper) {
    const ds = u.down.map((d) => d.order).sort((a, b) => a - b);
    lowerOrders.push(...ds);
  }
  // Count inversions with a Fenwick tree
  const size = Math.max(0, ...lowerOrders) + 2;
  const tree = new Array<number>(size).fill(0);
  let inversions = 0;
  for (let i = lowerOrders.length - 1; i >= 0; i--) {
    for (let k = lowerOrders[i]; k > 0; k -= k & -k) inversions += tree[k];
    for (let k = lowerOrders[i] + 1; k < size; k += k & -k) tree[k]++;
  }
  return inversions;
}

function totalCrossings(layers: LNode[][]): number {
  let c = 0;
  for (let i = 0; i < layers.length - 1; i++) c += crossingsBetween(layers[i]);
  return c;
}

function sortByBarycenter(layer: LNode[], useUp: boolean): void {
  const key = new Map<LNode, number>();
  for (const n of layer) {
    const nb = useUp ? n.up : n.down;
    key.set(n, nb.length > 0 ? nb.reduce((s, m) => s + m.order, 0) / nb.length : n.order);
  }
  layer.sort((a, b) => key.get(a)! - key.get(b)! || a.order - b.order);
  setOrder(layer);
}

/** Crossings contributed by u and v (u left of v) with their up and down neighbors. */
function pairCrossings(u: LNode, v: LNode): number {
  let c = 0;
  for (const a of u.up) for (const b of v.up) if (a.order > b.order) c++;
  for (const a of u.down) for (const b of v.down) if (a.order > b.order) c++;
  return c;
}

function transpose(layers: LNode[][]): void {
  for (let pass = 0; pass < TRANSPOSE_PASSES; pass++) {
    let improved = false;
    for (const layer of layers) {
      for (let i = 0; i < layer.length - 1; i++) {
        const [u, v] = [layer[i], layer[i + 1]];
        if (pairCrossings(v, u) < pairCrossings(u, v)) {
          layer[i] = v;
          layer[i + 1] = u;
          setOrder(layer);
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
}

function orderLayers(layers: LNode[][]): void {
  // Initial order: first layer by number of children, the rest by barycenter of
  // the layer above. The sweeps below refine it; the best ordering seen wins.
  layers[0].sort((a, b) => b.down.length - a.down.length || a.id.localeCompare(b.id));
  setOrder(layers[0]);
  for (let i = 1; i < layers.length; i++) {
    setOrder(layers[i]);
    sortByBarycenter(layers[i], true);
  }

  let best = layers.map((l) => [...l]);
  let bestCrossings = totalCrossings(layers);
  for (let sweep = 0; sweep < SWEEPS && bestCrossings > 0; sweep++) {
    if (sweep % 2 === 0) {
      for (let i = 1; i < layers.length; i++) sortByBarycenter(layers[i], true);
    } else {
      for (let i = layers.length - 2; i >= 0; i--) sortByBarycenter(layers[i], false);
    }
    transpose(layers);
    const c = totalCrossings(layers);
    if (c < bestCrossings) {
      bestCrossings = c;
      best = layers.map((l) => [...l]);
    }
  }
  best.forEach((l, i) => {
    layers[i] = l;
    setOrder(l);
  });
}

// ─── Coordinate assignment ──────────────────────────────────────────

/**
 * Minimize Σ wᵢ(xᵢ − desiredᵢ)² subject to keeping order with minimum gaps.
 * Substituting yᵢ = xᵢ − offsetᵢ turns the gap constraints into yᵢ ≤ yᵢ₊₁,
 * which pool-adjacent-violators solves exactly.
 */
function placeLayer(layer: LNode[], desired: number[], weights: number[]): void {
  const offsets: number[] = [0];
  for (let i = 1; i < layer.length; i++) {
    const [a, b] = [layer[i - 1], layer[i]];
    const gap = a.table && b.table ? GAP_X : a.table || b.table ? DUMMY_GAP : DUMMY_DUMMY_GAP;
    offsets.push(offsets[i - 1] + (a.breadth + b.breadth) / 2 + gap);
  }
  const blocks: Array<{ w: number; wy: number; n: number }> = [];
  for (let i = 0; i < layer.length; i++) {
    blocks.push({ w: weights[i], wy: weights[i] * (desired[i] - offsets[i]), n: 1 });
    while (blocks.length > 1) {
      const [p, q] = [blocks[blocks.length - 2], blocks[blocks.length - 1]];
      if (p.wy / p.w <= q.wy / q.w) break;
      blocks.splice(blocks.length - 2, 2, { w: p.w + q.w, wy: p.wy + q.wy, n: p.n + q.n });
    }
  }
  let i = 0;
  for (const b of blocks) {
    const y = b.wy / b.w;
    for (let k = 0; k < b.n; k++, i++) layer[i].center = y + offsets[i];
  }
}

/**
 * Median rather than mean: with several neighbors a node can line up exactly
 * with one of them (a straight FK line) instead of matching none.
 */
function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

function assignCoordinates(layers: LNode[][]): void {
  // Start from each layer packed and centered on 0
  for (const layer of layers) {
    placeLayer(layer, layer.map(() => 0), layer.map(() => 1));
  }
  const relax = (layer: LNode[], use: 'up' | 'down' | 'both') => {
    const desired: number[] = [];
    const weights: number[] = [];
    for (const n of layer) {
      const targets: number[] = [];
      if (use !== 'down') n.up.forEach((m, i) => targets.push(m.center + n.upOff[i]));
      if (use !== 'up') n.down.forEach((m, i) => targets.push(m.center + n.downOff[i]));
      desired.push(targets.length > 0 ? median(targets) : n.center);
      weights.push((n.table ? 1 : DUMMY_WEIGHT) * (targets.length > 0 ? 1 : 0.25));
    }
    placeLayer(layer, desired, weights);
  };
  for (let round = 0; round < COORD_ROUNDS; round++) {
    const use = round >= COORD_ROUNDS - 2 ? 'both' : round % 2 === 0 ? 'up' : 'down';
    if (use === 'down') {
      for (let i = layers.length - 2; i >= 0; i--) relax(layers[i], use);
    } else {
      for (let i = 0; i < layers.length; i++) relax(layers[i], use);
    }
  }
}

function toSubLayout(layers: LNode[][], dir: LayerDirection): SubLayout {
  // Depth position of each layer: previous layer's deepest table + gap. Busy
  // layer gaps get a little extra room for the FK lines between them.
  const layerStart: number[] = [];
  let cursor = 0;
  layers.forEach((layer, i) => {
    layerStart.push(cursor);
    const depth = Math.max(0, ...layer.filter((n) => n.table).map((n) => n.depth));
    const edges = layer.reduce((s, n) => s + n.down.length, 0);
    cursor += depth + (dir === 'TB' ? GAP_Y : GAP_X * 2) + Math.min(80, edges * 4);
  });

  const real = layers.flat().filter((n) => n.table);
  const minB = Math.min(...real.map((n) => n.center - n.breadth / 2));
  const positions = new Map<string, Pos>();
  let width = 0, height = 0;
  for (const n of real) {
    const along = Math.round(n.center - n.breadth / 2 - minB);
    const across = Math.round(layerStart[n.layer]);
    const p = dir === 'TB' ? { x: along, y: across } : { x: across, y: along };
    const [w, h] = dir === 'TB' ? [n.breadth, n.depth] : [n.depth, n.breadth];
    positions.set(n.id, p);
    width = Math.max(width, p.x + w);
    height = Math.max(height, p.y + h);
  }
  return { positions, width, height };
}
