import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from 'd3-force';
import type { SimulationNodeDatum } from 'd3-force';
import type { Memo, Table } from '$lib/types/erd';
import type { ColumnDisplayMode } from '$lib/store/canvas.svelte';
import { getFilteredColumnCount, getFilteredColumns } from './column-filter';
import { TABLE_W, HEADER_H, COMMENT_H, ROW_H, BOTTOM_PAD } from '$lib/constants/layout';
import { GAP_X, GAP_Y, MARGIN, GROUP_GAP, packGrid, shelfPack, type Pos, type SubLayout, type TableSizer } from './layout-shared';
import { hierarchicalLayout, type LayerDirection } from './layout-hierarchical';
import { layoutScore, measureLayout, segmentsIntersect, fkPairs } from './layout-score';

/** A concrete algorithm. */
export type BaseLayoutType = 'grid' | 'hierarchical' | 'hierarchical-lr' | 'radial' | 'radial-tree' | 'smart';
/** 'auto' tries the candidates in AUTO_CANDIDATES and keeps the best-scoring one (see recommendLayout). */
export type LayoutType = BaseLayoutType | 'auto';

const RING_GAP = 8;
const ARC_PAD = 4;

export type { TableSizer };

function makeSizer(options?: LayoutOptions): TableSizer {
  const widths = options?.tableWidths;
  const mode = options?.columnDisplayMode ?? 'all';
  return {
    w: (t) => Math.max(TABLE_W, widths?.get(t.id) ?? TABLE_W),
    // Same formula as the canvas card (Canvas.svelte) so spacing matches what is drawn
    h: (t) =>
      HEADER_H + (t.comment ? COMMENT_H : 0) + getFilteredColumnCount(t, mode) * ROW_H + BOTTOM_PAD,
    // Same attachment point as RelationLines.colY()
    rowCenter: (t, columnId) => {
      const idx = getFilteredColumns(t, mode).findIndex((c) => c.id === columnId);
      return idx < 0 ? undefined : HEADER_H + (t.comment ? COMMENT_H : 0) + idx * ROW_H + ROW_H / 2;
    },
  };
}

// ─── Helper functions ───────────────────────────────────────────────

function buildAdjacency(tables: Table[]): Map<string, Set<string>> {
  const tableIds = new Set(tables.map((t) => t.id));
  const adj = new Map<string, Set<string>>();
  for (const t of tables) adj.set(t.id, new Set());
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      if (!tableIds.has(fk.referencedTableId)) continue;
      adj.get(t.id)!.add(fk.referencedTableId);
      adj.get(fk.referencedTableId)!.add(t.id);
    }
  }
  return adj;
}

function bfsOrder(tables: Table[]): Table[] {
  if (tables.length === 0) return [];
  const adj = buildAdjacency(tables);
  const byId = new Map(tables.map((t) => [t.id, t]));

  const incomingCount = new Map<string, number>();
  for (const t of tables) incomingCount.set(t.id, 0);
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      if (incomingCount.has(fk.referencedTableId)) {
        incomingCount.set(fk.referencedTableId, (incomingCount.get(fk.referencedTableId) ?? 0) + 1);
      }
    }
  }

  const candidates = [...tables].sort((a, b) => {
    const aOut = a.foreignKeys.filter((fk) => byId.has(fk.referencedTableId)).length;
    const bOut = b.foreignKeys.filter((fk) => byId.has(fk.referencedTableId)).length;
    if (aOut !== bOut) return aOut - bOut;
    const aIn = incomingCount.get(a.id) ?? 0;
    const bIn = incomingCount.get(b.id) ?? 0;
    if (aIn !== bIn) return bIn - aIn;
    return a.name.localeCompare(b.name);
  });

  const visited = new Set<string>();
  const result: Table[] = [];

  for (const start of candidates) {
    if (visited.has(start.id)) continue;
    const queue = [start.id];
    visited.add(start.id);
    while (queue.length > 0) {
      const id = queue.shift()!;
      result.push(byId.get(id)!);
      const neighbors = [...(adj.get(id) ?? [])].sort((a, b) =>
        (byId.get(a)?.name ?? '').localeCompare(byId.get(b)?.name ?? ''),
      );
      for (const nid of neighbors) {
        if (!visited.has(nid)) {
          visited.add(nid);
          queue.push(nid);
        }
      }
    }
  }

  return result;
}

function partitionByGroup(tables: Table[]): Map<string, Table[]> {
  const groups = new Map<string, Table[]>();
  for (const t of tables) {
    const g = t.group ?? '';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(t);
  }
  return groups;
}

function hasGroups(tables: Table[]): boolean {
  return tables.some((t) => t.group && t.group.length > 0);
}

/** Sort group names: named groups alphabetically, ungrouped ('') last */
function sortedGroupNames(groups: Map<string, Table[]>): string[] {
  return [...groups.keys()].sort((a, b) => {
    if (a === '' && b !== '') return 1;
    if (a !== '' && b === '') return -1;
    return a.localeCompare(b);
  });
}

/**
 * Order groups for the meta-grid (row-major, ceil(sqrt(n)) columns, as in
 * arrangeSubLayouts) so groups sharing many FKs land in adjacent cells: the
 * most-connected group goes first, then each cell takes the group with the
 * most FKs to its left and upper neighbours. Ties, and schemas without
 * cross-group FKs, keep `base` order.
 */
function orderGroupsByLinks(groups: Map<string, Table[]>, base: string[]): string[] {
  if (base.length <= 2) return base;
  const groupOf = new Map<string, string>();
  for (const [g, ts] of groups) for (const t of ts) groupOf.set(t.id, g);
  const w = new Map<string, number>();
  const key = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
  for (const [g, ts] of groups) {
    for (const t of ts) {
      for (const fk of t.foreignKeys) {
        const h = groupOf.get(fk.referencedTableId);
        if (h === undefined || h === g) continue;
        w.set(key(g, h), (w.get(key(g, h)) ?? 0) + 1);
      }
    }
  }
  if (w.size === 0) return base;
  const weight = (a: string, b: string) => w.get(key(a, b)) ?? 0;
  const total = (g: string, among: string[]) => among.reduce((s, h) => s + weight(g, h), 0);

  const cols = Math.ceil(Math.sqrt(base.length));
  const placed: string[] = [];
  const left = new Set(base);
  const pick = (score: (g: string) => number[]) => {
    let best: string | undefined, bestScore: number[] = [];
    for (const g of base) {
      if (!left.has(g)) continue;
      const sc = score(g);
      if (best === undefined || lexGreater(sc, bestScore)) { best = g; bestScore = sc; }
    }
    left.delete(best!);
    placed.push(best!);
  };
  pick((g) => [total(g, base)]);
  while (left.size > 0) {
    const i = placed.length;
    const nb = [i % cols > 0 ? placed[i - 1] : undefined, i >= cols ? placed[i - cols] : undefined].filter(
      (g): g is string => g !== undefined,
    );
    pick((g) => [total(g, nb), total(g, placed)]);
  }
  return placed;
}

function lexGreater(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/** Arrange sub-layouts in a meta-grid with GROUP_GAP spacing, apply MARGIN */
function arrangeSubLayouts(subLayouts: SubLayout[]): Map<string, Pos> {
  const result = new Map<string, Pos>();
  if (subLayouts.length === 1) {
    for (const [id, pos] of subLayouts[0].positions) {
      result.set(id, { x: pos.x + MARGIN, y: pos.y + MARGIN });
    }
    return result;
  }

  const metaCols = Math.ceil(Math.sqrt(subLayouts.length));
  const metaRows = Math.ceil(subLayouts.length / metaCols);

  const metaColW = new Array<number>(metaCols).fill(0);
  const metaRowH = new Array<number>(metaRows).fill(0);
  subLayouts.forEach((sl, i) => {
    const mc = i % metaCols;
    const mr = Math.floor(i / metaCols);
    metaColW[mc] = Math.max(metaColW[mc], sl.width);
    metaRowH[mr] = Math.max(metaRowH[mr], sl.height);
  });

  const metaX = new Array<number>(metaCols).fill(MARGIN);
  for (let c = 1; c < metaCols; c++) {
    metaX[c] = metaX[c - 1] + metaColW[c - 1] + GAP_X + GROUP_GAP;
  }
  const metaY = new Array<number>(metaRows).fill(MARGIN);
  for (let r = 1; r < metaRows; r++) {
    metaY[r] = metaY[r - 1] + metaRowH[r - 1] + GAP_Y + GROUP_GAP;
  }

  subLayouts.forEach((sl, i) => {
    const mc = i % metaCols;
    const mr = Math.floor(i / metaCols);
    const ox = metaX[mc];
    const oy = metaY[mr];
    for (const [id, pos] of sl.positions) {
      result.set(id, { x: pos.x + ox, y: pos.y + oy });
    }
  });

  return result;
}

/** Generic grouped layout: partition → run layoutFn per group → meta-grid */
function withGroupClustering(
  tables: Table[],
  layoutFn: (groupTables: Table[]) => SubLayout,
): Map<string, Pos> {
  const groups = partitionByGroup(tables);
  const groupNames = orderGroupsByLinks(groups, sortedGroupNames(groups));
  const subLayouts: SubLayout[] = groupNames.map((name) => layoutFn(groups.get(name)!));
  return arrangeSubLayouts(subLayouts);
}

// ─── Grid Layout ────────────────────────────────────────────────────

function gridLayoutSingle(sorted: Table[], sz: TableSizer): SubLayout {
  return packGrid(sorted, Math.ceil(Math.sqrt(sorted.length)), sz);
}

function gridLayoutFlat(tables: Table[], sz: TableSizer): Map<string, Pos> {
  if (tables.length === 0) return new Map();
  const sl = gridLayoutSingle(bfsOrder(tables), sz);
  const result = new Map<string, Pos>();
  for (const [id, pos] of sl.positions) {
    result.set(id, { x: pos.x + MARGIN, y: pos.y + MARGIN });
  }
  return result;
}

// ─── Hierarchical Layout ────────────────────────────────────────────
// Sugiyama-style layered layout — see layout-hierarchical.ts

function hierarchicalLayoutFlat(tables: Table[], sz: TableSizer, dir: LayerDirection): Map<string, Pos> {
  if (tables.length === 0) return new Map();
  const sl = hierarchicalLayout(tables, sz, dir);
  const result = new Map<string, Pos>();
  for (const [id, pos] of sl.positions) {
    result.set(id, { x: pos.x + MARGIN, y: pos.y + MARGIN });
  }
  return result;
}

// ─── Radial Layout ──────────────────────────────────────────────────

interface RNode extends SimulationNodeDatum {
  id: string;
  w: number;
  h: number;
}

function radialLayoutSingle(tables: Table[], sz: TableSizer): SubLayout {
  const positions = new Map<string, Pos>();
  if (tables.length === 0) return { positions, width: 0, height: 0 };

  const n = tables.length;
  const cx = 0, cy = 0;

  const initR = Math.max(120, (n * (TABLE_W + GAP_X)) / (2 * Math.PI) * 0.45);
  const nodes: RNode[] = tables.map((t, i) => ({
    id: t.id,
    w: sz.w(t),
    h: sz.h(t),
    x: cx + Math.cos((2 * Math.PI * i) / n) * initR,
    y: cy + Math.sin((2 * Math.PI * i) / n) * initR,
  }));

  const idToIdx = new Map(nodes.map((nd, i) => [nd.id, i]));

  const links = tables.flatMap((t) =>
    t.foreignKeys
      .filter((fk) => idToIdx.has(fk.referencedTableId))
      .map((fk) => ({ source: idToIdx.get(t.id)!, target: idToIdx.get(fk.referencedTableId)! })),
  );

  const sim = forceSimulation<RNode>(nodes)
    .force('link', forceLink(links).distance(TABLE_W + 30).strength(0.5))
    .force('charge', forceManyBody<RNode>().strength(-350))
    .force('x', forceX(cx).strength(0.08))
    .force('y', forceY(cy).strength(0.08))
    .force('collision', forceCollide<RNode>((d) => Math.hypot(d.w / 2 + 10, d.h / 2 + 10)).strength(1))
    .stop();

  sim.tick(300);

  // Find bounding box
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const nd of nodes) {
    const nx = (nd.x ?? 0) - nd.w / 2;
    const ny = (nd.y ?? 0) - nd.h / 2;
    minX = Math.min(minX, nx);
    minY = Math.min(minY, ny);
    maxX = Math.max(maxX, nx + nd.w);
    maxY = Math.max(maxY, ny + nd.h);
  }

  // Normalize to origin (0,0)
  for (const nd of nodes) {
    positions.set(nd.id, {
      x: Math.round((nd.x ?? 0) - nd.w / 2 - minX),
      y: Math.round((nd.y ?? 0) - nd.h / 2 - minY),
    });
  }

  return { positions, width: maxX - minX, height: maxY - minY };
}

function radialLayoutFlat(tables: Table[], sz: TableSizer): Map<string, Pos> {
  if (tables.length === 0) return new Map();
  const sl = radialLayoutSingle(tables, sz);
  const result = new Map<string, Pos>();
  for (const [id, pos] of sl.positions) {
    result.set(id, { x: pos.x + MARGIN, y: pos.y + MARGIN });
  }
  return result;
}

// ─── Radial-Tree Layout (IntelliJ-style radial-circular) ────────────

/**
 * Arrange sub-layouts in a meta-grid WITHOUT the outer MARGIN.
 * Used to combine multiple connected components inside a single "Single" layout.
 */
function combineSubLayouts(subLayouts: SubLayout[]): SubLayout {
  if (subLayouts.length === 0) return { positions: new Map(), width: 0, height: 0 };
  if (subLayouts.length === 1) return subLayouts[0];

  const cols = Math.ceil(Math.sqrt(subLayouts.length));
  const rows = Math.ceil(subLayouts.length / cols);

  const colW = new Array<number>(cols).fill(0);
  const rowH = new Array<number>(rows).fill(0);
  subLayouts.forEach((sl, i) => {
    const c = i % cols;
    const r = Math.floor(i / cols);
    colW[c] = Math.max(colW[c], sl.width);
    rowH[r] = Math.max(rowH[r], sl.height);
  });

  const colX = new Array<number>(cols).fill(0);
  for (let c = 1; c < cols; c++) colX[c] = colX[c - 1] + colW[c - 1] + GROUP_GAP;
  const rowY = new Array<number>(rows).fill(0);
  for (let r = 1; r < rows; r++) rowY[r] = rowY[r - 1] + rowH[r - 1] + GROUP_GAP;

  const positions = new Map<string, Pos>();
  subLayouts.forEach((sl, i) => {
    const c = i % cols;
    const r = Math.floor(i / cols);
    for (const [id, p] of sl.positions) {
      positions.set(id, { x: p.x + colX[c], y: p.y + rowY[r] });
    }
  });

  const totalW = colX[cols - 1] + colW[cols - 1];
  const totalH = rowY[rows - 1] + rowH[rows - 1];
  return { positions, width: totalW, height: totalH };
}

/** Lay out a single connected component as a radial tree rooted at the given node. */
function layoutRadialTreeComponent(
  compIds: string[],
  rootId: string,
  byId: Map<string, Table>,
  adj: Map<string, Set<string>>,
  sz: TableSizer,
): SubLayout {
  if (compIds.length === 1) {
    const t = byId.get(compIds[0])!;
    const positions = new Map<string, Pos>();
    positions.set(t.id, { x: 0, y: 0 });
    return { positions, width: sz.w(t), height: sz.h(t) };
  }
  const W = (id: string) => sz.w(byId.get(id)!);
  const H = (id: string) => sz.h(byId.get(id)!);

  const compSet = new Set(compIds);

  // BFS from root → assign level, parent, children
  const level = new Map<string, number>();
  const parent = new Map<string, string>();
  const children = new Map<string, string[]>();
  for (const id of compIds) children.set(id, []);
  level.set(rootId, 0);
  const bfsOrder: string[] = [];
  const visited = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    const id = queue.shift()!;
    bfsOrder.push(id);
    const neighbors = [...(adj.get(id) ?? [])]
      .filter((n) => compSet.has(n) && !visited.has(n))
      .sort((a, b) => (byId.get(a)?.name ?? '').localeCompare(byId.get(b)?.name ?? ''));
    for (const nb of neighbors) {
      visited.add(nb);
      level.set(nb, (level.get(id) ?? 0) + 1);
      parent.set(nb, id);
      children.get(id)!.push(nb);
      queue.push(nb);
    }
  }

  // Subtree leaf count (for angular allocation) — reverse BFS
  const leafCount = new Map<string, number>();
  for (let i = bfsOrder.length - 1; i >= 0; i--) {
    const id = bfsOrder[i];
    const ch = children.get(id) ?? [];
    if (ch.length === 0) {
      leafCount.set(id, 1);
    } else {
      let sum = 0;
      for (const c of ch) sum += leafCount.get(c) ?? 1;
      leafCount.set(id, sum);
    }
  }

  const totalLeaves = leafCount.get(rootId) ?? 1;

  // Assign global angular arcs via subdivision (children arcs sum to parent's arc)
  const arcStart = new Map<string, number>();
  const arcEnd = new Map<string, number>();
  const theta = new Map<string, number>();
  arcStart.set(rootId, 0);
  arcEnd.set(rootId, 2 * Math.PI);
  theta.set(rootId, 0);
  for (const id of bfsOrder) {
    const ch = children.get(id) ?? [];
    if (ch.length === 0) continue;
    const a0 = arcStart.get(id)!;
    const a1 = arcEnd.get(id)!;
    const myLeaves = leafCount.get(id) ?? 1;
    let cursor = a0;
    for (const c of ch) {
      const cLeaves = leafCount.get(c) ?? 1;
      const arc = (a1 - a0) * (cLeaves / myLeaves);
      arcStart.set(c, cursor);
      arcEnd.set(c, cursor + arc);
      theta.set(c, cursor + arc / 2);
      cursor += arc;
    }
  }

  // Per-node radius: each node has its OWN r_c computed greedily. We process in BFS
  // order; for each node c we find the minimum r_c along its ray (direction φ_c from
  // origin) such that:
  //   - c's box doesn't overlap with ANY already-placed node's box (axis-aligned SAT)
  // This breaks the rigid concentric-ring constraint: siblings at different angular
  // offsets from their parent end up at different distances (close to parent on the
  // side, far from parent directly outward), filling space more organically.
  const EPS_TRIG = 1e-9;

  function boxExitT(
    phi: number,
    X_p: number,
    Y_p: number,
    W_sum_half: number,  // (W_self + W_other) / 2
    H_sum_half: number,  // (H_self + H_other) / 2
  ): number {
    // Minimum t ≥ 0 such that (t·cos φ, t·sin φ) is OUTSIDE the rectangle
    // centered at (X_p, Y_p) with half-width W_sum_half and half-height H_sum_half.
    // Returns 0 if ray doesn't pass through the box.
    const cc = Math.cos(phi);
    const sc = Math.sin(phi);
    let tXlo = -Infinity, tXhi = Infinity;
    if (Math.abs(cc) > EPS_TRIG) {
      const a = (X_p - W_sum_half) / cc;
      const b = (X_p + W_sum_half) / cc;
      tXlo = Math.min(a, b);
      tXhi = Math.max(a, b);
    } else if (Math.abs(X_p) > W_sum_half) {
      return 0;  // X-separated regardless of t
    }
    let tYlo = -Infinity, tYhi = Infinity;
    if (Math.abs(sc) > EPS_TRIG) {
      const a = (Y_p - H_sum_half) / sc;
      const b = (Y_p + H_sum_half) / sc;
      tYlo = Math.min(a, b);
      tYhi = Math.max(a, b);
    } else if (Math.abs(Y_p) > H_sum_half) {
      return 0;
    }
    const tLo = Math.max(tXlo, tYlo);
    const tHi = Math.min(tXhi, tYhi);
    if (tLo > tHi || tHi <= 0) return 0;
    return tHi;
  }

  // Place nodes in BFS order. Root at origin; each subsequent node found by box-exit
  // from parent, then bumped outward to avoid any other already-placed node.
  const centers = new Map<string, { x: number; y: number; w: number; h: number }>();
  const positions = new Map<string, Pos>();
  const rootW = W(rootId);
  const rootH = H(rootId);
  centers.set(rootId, { x: 0, y: 0, w: rootW, h: rootH });
  positions.set(rootId, { x: -rootW / 2, y: -rootH / 2 });

  // Process parent-by-parent so we can flatten each sibling group to a common radius
  // (preserves rotational symmetry for star-like subtrees, while different parents
  // still get different radii — overall non-concentric, space-adaptive).
  for (const parentId of bfsOrder) {
    const siblings = children.get(parentId) ?? [];
    if (siblings.length === 0) continue;
    const pCenter = centers.get(parentId)!;

    // 1) Initial per-sibling r: just box-exit from parent (no cousin checks yet).
    const initialRs = siblings.map((c) => {
      const phi_c = theta.get(c) ?? 0;
      return boxExitT(phi_c, pCenter.x, pCenter.y, (pCenter.w + W(c)) / 2, (pCenter.h + H(c)) / 2) + RING_GAP;
    });

    // 2) Intra-sibling arcFit: for each adjacent pair on the group's shared ring r,
    //    non-overlap requires 2r·sin(Δθ/2)·|sin φ_mid| ≥ W  OR  (H_a+H_b)/2 via Y.
    let arcFit = 0;
    if (siblings.length >= 2) {
      const sorted = [...siblings].sort(
        (a, b) => (theta.get(a) ?? 0) - (theta.get(b) ?? 0),
      );
      const N = sorted.length;
      for (let i = 0; i < N; i++) {
        const a = sorted[i];
        const b = sorted[(i + 1) % N];
        const tA = theta.get(a) ?? 0;
        let tB = theta.get(b) ?? 0;
        if (i === N - 1) tB += 2 * Math.PI;
        const angSep = tB - tA;
        if (angSep <= 0) continue;
        const phi_mid = (tA + tB) / 2;
        const s2 = Math.sin(angSep / 2);
        if (s2 <= EPS_TRIG) continue;
        const sm = Math.abs(Math.sin(phi_mid));
        const cm = Math.abs(Math.cos(phi_mid));
        const W_half_sum = (W(a) + W(b)) / 2;
        const H_half_sum = (H(a) + H(b)) / 2;
        const fromX = sm > EPS_TRIG ? W_half_sum / (2 * s2 * sm) : Infinity;
        const fromY = cm > EPS_TRIG ? H_half_sum / (2 * s2 * cm) : Infinity;
        const required = Math.min(fromX, fromY) + ARC_PAD;
        if (required > arcFit) arcFit = required;
      }
    }

    // 3) Flatten: rGroup = max of (box-exit floors, intra-sibling arcFit). Then iteratively
    //    bump against non-sibling non-parent already-placed nodes. Group-wide bump
    //    preserves rotational symmetry within the group.
    let rGroup = Math.max(Math.max(...initialRs), arcFit);
    const siblingSet = new Set(siblings);
    for (let pass = 0; pass < 16; pass++) {
      let needMore = rGroup;
      for (const c of siblings) {
        const phi_c = theta.get(c) ?? 0;
        const w_c = W(c);
        const h_c = H(c);
        for (const [otherId, o] of centers) {
          if (otherId === parentId || siblingSet.has(otherId)) continue;
          const exit = boxExitT(phi_c, o.x, o.y, (o.w + w_c) / 2, (o.h + h_c) / 2);
          if (exit > 0 && needMore < exit + RING_GAP) needMore = exit + RING_GAP;
        }
      }
      if (needMore <= rGroup) break;
      rGroup = needMore;
    }

    // 3) Commit positions for this sibling group
    for (let i = 0; i < siblings.length; i++) {
      const c = siblings[i];
      const phi_c = theta.get(c) ?? 0;
      const w_c = W(c);
      const h_c = H(c);
      const cx = rGroup * Math.cos(phi_c);
      const cy = rGroup * Math.sin(phi_c);
      centers.set(c, { x: cx, y: cy, w: w_c, h: h_c });
      positions.set(c, { x: cx - w_c / 2, y: cy - h_c / 2 });
    }
  }

  // ── Post-processing compaction ──────────────────────────────────────
  // For each non-root node, try to move it toward its parent along the parent-child
  // ray, but keep a minimum breathing gap (COMPACT_PAD) between any two tables so the
  // result doesn't look cramped. Limited iterations so tables don't drift too far.
  const COMPACT_PAD = 100;
  function rectOverlaps(
    ax: number, ay: number, aw: number, ah: number,
    bx: number, by: number, bw: number, bh: number,
  ): boolean {
    return (
      Math.abs(ax - bx) < (aw + bw) / 2 + COMPACT_PAD &&
      Math.abs(ay - by) < (ah + bh) / 2 + COMPACT_PAD
    );
  }

  for (let iter = 0; iter < 2; iter++) {
    const sorted = [...compIds]
      .filter((id) => id !== rootId)
      .sort((a, b) => (level.get(b) ?? 0) - (level.get(a) ?? 0));
    let anyMoved = false;
    for (const id of sorted) {
      const c = centers.get(id)!;
      const p = centers.get(parent.get(id)!)!;
      const dx = p.x - c.x;
      const dy = p.y - c.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 1) continue;
      const ux = dx / dist;
      const uy = dy / dist;
      // Find max shift toward parent (0 ≤ shift ≤ dist) without overlap
      let lo = 0;
      let hi = dist;
      const EPS_SHIFT = 1;
      while (hi - lo > EPS_SHIFT) {
        const mid = (lo + hi) / 2;
        const nx = c.x + ux * mid;
        const ny = c.y + uy * mid;
        let ok = true;
        for (const [oid, o] of centers) {
          if (oid === id) continue;
          if (rectOverlaps(nx, ny, c.w, c.h, o.x, o.y, o.w, o.h)) { ok = false; break; }
        }
        if (ok) lo = mid;
        else hi = mid;
      }
      if (lo > EPS_SHIFT) {
        c.x += ux * lo;
        c.y += uy * lo;
        positions.set(id, { x: c.x - c.w / 2, y: c.y - c.h / 2 });
        anyMoved = true;
      }
    }
    if (!anyMoved) break;
  }

  // Normalize to origin
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const id of compIds) {
    const p = positions.get(id)!;
    const w = W(id);
    const h = H(id);
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x + w > maxX) maxX = p.x + w;
    if (p.y + h > maxY) maxY = p.y + h;
  }

  const normalized = new Map<string, Pos>();
  for (const [id, p] of positions) {
    normalized.set(id, { x: Math.round(p.x - minX), y: Math.round(p.y - minY) });
  }

  return { positions: normalized, width: maxX - minX, height: maxY - minY };
}

function radialTreeLayoutSingle(tables: Table[], sz: TableSizer): SubLayout {
  if (tables.length === 0) return { positions: new Map(), width: 0, height: 0 };

  const byId = new Map(tables.map((t) => [t.id, t]));
  const adj = buildAdjacency(tables);
  const degree = new Map<string, number>();
  for (const [id, nbs] of adj) degree.set(id, nbs.size);

  // Split into connected components
  const visited = new Set<string>();
  const components: string[][] = [];
  for (const t of tables) {
    if (visited.has(t.id)) continue;
    const comp: string[] = [];
    const q = [t.id];
    visited.add(t.id);
    while (q.length > 0) {
      const id = q.shift()!;
      comp.push(id);
      for (const nb of adj.get(id) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          q.push(nb);
        }
      }
    }
    components.push(comp);
  }

  // Sort: largest component first
  components.sort((a, b) => b.length - a.length);

  // Layout each component (root = highest-degree node, ties broken by name)
  const layouts: SubLayout[] = components.map((compIds) => {
    let rootId = compIds[0];
    let rootDeg = degree.get(rootId) ?? 0;
    for (const id of compIds) {
      const d = degree.get(id) ?? 0;
      const name = byId.get(id)?.name ?? '';
      const rootName = byId.get(rootId)?.name ?? '';
      if (d > rootDeg || (d === rootDeg && name < rootName)) {
        rootDeg = d;
        rootId = id;
      }
    }
    return layoutRadialTreeComponent(compIds, rootId, byId, adj, sz);
  });

  return combineSubLayouts(layouts);
}

function radialTreeLayoutFlat(tables: Table[], sz: TableSizer): Map<string, Pos> {
  if (tables.length === 0) return new Map();
  const sl = radialTreeLayoutSingle(tables, sz);
  const result = new Map<string, Pos>();
  for (const [id, pos] of sl.positions) {
    result.set(id, { x: pos.x + MARGIN, y: pos.y + MARGIN });
  }
  return result;
}

// ─── Smart Layout ───────────────────────────────────────────────────
// FK-aware spread layout that ignores `group` field. Produces a layout
// where FK lines have room to breathe (no spider web at hubs) by giving
// each FK edge a long target distance and using strong charge repulsion.

/**
 * Smart layout tuning. d3's default alpha decay reaches alphaMin in ~300 ticks;
 * more ticks only repeat collision passes. Shorter edges and weaker charge than
 * before keep components compact, and extra edge-clearing passes with a wider
 * clearance keep FK lines off tables.
 */
const SMART = {
  ticks: 300,
  edgeLen: TABLE_W * 2,
  collidePad: 60,
  charge: -1200,
  chargeMax: 1200,
  hubSpacing: TABLE_W * 5,
  push1: 200,
  push2: 80,
  edgeClearPad: 70,
} as const;

interface SmartNode extends SimulationNodeDatum {
  id: string;
  w: number;
  h: number;
}

/**
 * Resolve a d3-force `links` array (whose source/target may have been replaced with
 * node references after simulation) into [sourceIdx, targetIdx] pairs. Drops
 * self-references and any pair we can't map back to known node indices.
 */
function resolveEdgePairs(
  links: Array<{ source: number; target: number }>,
  nodes: SmartNode[],
  idToIdx: Map<string, number>,
): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  for (const link of links) {
    const src = link.source;
    const tgt = link.target;
    const srcId = typeof src === 'object' && src !== null ? (src as SmartNode).id : nodes[src as number]?.id;
    const tgtId = typeof tgt === 'object' && tgt !== null ? (tgt as SmartNode).id : nodes[tgt as number]?.id;
    if (!srcId || !tgtId) continue;
    const sIdx = idToIdx.get(srcId);
    const tIdx = idToIdx.get(tgtId);
    if (sIdx === undefined || tIdx === undefined || sIdx === tIdx) continue;
    pairs.push([sIdx, tIdx]);
  }
  return pairs;
}

/**
 * Lex-order selection criterion (lower=better):
 *  1. Fewer crossings of the leaf-parent line with other FK edges
 *  2. Higher outwardness (dot product of (leaf - parent) with the unit vector
 *     from layout centroid through parent), gated by OUTWARD_GATE
 *  3. Smaller disruption (distance from original position)
 */
const OUTWARD_GATE = 30;

function reduceLeafCrossings(
  nodes: SmartNode[],
  edgePairs: Array<[number, number]>,
  iterations: number = 1,
): void {
  // Single pass: compute degree AND record each leaf's sole edge index
  const degree = new Array<number>(nodes.length).fill(0);
  const leafEdgeIdx = new Map<number, number>();
  edgePairs.forEach(([s, t], idx) => {
    degree[s]++;
    degree[t]++;
    if (degree[s] === 1) leafEdgeIdx.set(s, idx);
    else leafEdgeIdx.delete(s);
    if (degree[t] === 1) leafEdgeIdx.set(t, idx);
    else leafEdgeIdx.delete(t);
  });
  for (let i = 0; i < nodes.length; i++) {
    if (degree[i] !== 1) leafEdgeIdx.delete(i);
  }

  if (leafEdgeIdx.size === 0) return;

  let cxSum = 0, cySum = 0;
  for (const nd of nodes) {
    cxSum += nd.x ?? 0;
    cySum += nd.y ?? 0;
  }
  const cx = cxSum / nodes.length;
  const cy = cySum / nodes.length;

  function countCrossings(leafIdx: number, parentIdx: number, lx: number, ly: number): number {
    const px = nodes[parentIdx].x ?? 0;
    const py = nodes[parentIdx].y ?? 0;
    let count = 0;
    for (const [s, t] of edgePairs) {
      if (s === leafIdx || t === leafIdx) continue;
      const ax = nodes[s].x ?? 0;
      const ay = nodes[s].y ?? 0;
      const bx = nodes[t].x ?? 0;
      const by = nodes[t].y ?? 0;
      if (segmentsIntersect(lx, ly, px, py, ax, ay, bx, by)) count++;
    }
    return count;
  }

  function hasNodeOverlap(leafIdx: number, lx: number, ly: number): boolean {
    const leaf = nodes[leafIdx];
    const PAD = 30;
    for (let i = 0; i < nodes.length; i++) {
      if (i === leafIdx) continue;
      const o = nodes[i];
      const minDx = (leaf.w + o.w) / 2 + PAD;
      const minDy = (leaf.h + o.h) / 2 + PAD;
      const dx = Math.abs(lx - (o.x ?? 0));
      const dy = Math.abs(ly - (o.y ?? 0));
      if (dx < minDx && dy < minDy) return true;
    }
    return false;
  }

  for (let iter = 0; iter < iterations; iter++) {
    let anyMoved = false;

    for (const [leafIdx, edgeIdx] of leafEdgeIdx) {
      const [s, t] = edgePairs[edgeIdx];
      const parentIdx = s === leafIdx ? t : s;
      const leaf = nodes[leafIdx];
      const parent = nodes[parentIdx];
      const px = parent.x ?? 0;
      const py = parent.y ?? 0;

      const odx = px - cx;
      const ody = py - cy;
      const olen = Math.hypot(odx, ody);
      const oux = olen > 1 ? odx / olen : 0;
      const ouy = olen > 1 ? ody / olen : 0;
      const outwardness = (lx: number, ly: number) =>
        (lx - px) * oux + (ly - py) * ouy;

      const origX = leaf.x ?? 0;
      const origY = leaf.y ?? 0;

      let bestCrossings = countCrossings(leafIdx, parentIdx, origX, origY);
      let bestOutwardness = outwardness(origX, origY);
      let bestDist = 0;
      let bestX = origX;
      let bestY = origY;

      const radii = [TABLE_W * 2.0, TABLE_W * 2.5, TABLE_W * 3.0];
      const ANGULAR_STEPS = 24;
      for (const r of radii) {
        for (let k = 0; k < ANGULAR_STEPS; k++) {
          const angle = (k / ANGULAR_STEPS) * 2 * Math.PI;
          const nx = px + r * Math.cos(angle);
          const ny = py + r * Math.sin(angle);

          if (hasNodeOverlap(leafIdx, nx, ny)) continue;

          const crossings = countCrossings(leafIdx, parentIdx, nx, ny);
          const out = outwardness(nx, ny);
          const dist = Math.hypot(nx - origX, ny - origY);

          // Lex order with OUTWARD_GATE: outward only "wins" if notably more outward;
          // within the gate band, fall through to disruption tiebreak.
          let better = false;
          if (crossings < bestCrossings) {
            better = true;
          } else if (crossings === bestCrossings) {
            if (out > bestOutwardness + OUTWARD_GATE) {
              better = true;
            } else if (Math.abs(out - bestOutwardness) <= OUTWARD_GATE && dist < bestDist) {
              better = true;
            }
          }

          if (better) {
            bestCrossings = crossings;
            bestOutwardness = out;
            bestDist = dist;
            bestX = nx;
            bestY = ny;
          }
        }
      }

      if (bestX !== origX || bestY !== origY) {
        leaf.x = bestX;
        leaf.y = bestY;
        anyMoved = true;
      }
    }

    if (!anyMoved) break;
  }
}

/**
 * Resolve node-node overlaps by axis-aligned separation along smaller-axis-first.
 * Used after pushTablesOffEdges may have caused new overlaps.
 */
function resolveNodeOverlaps(nodes: SmartNode[], pad: number, passes: number): void {
  for (let p = 0; p < passes; p++) {
    let anyOverlap = false;
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i];
        const b = nodes[j];
        const ax = a.x ?? 0, ay = a.y ?? 0;
        const bx = b.x ?? 0, by = b.y ?? 0;
        const minDx = (a.w + b.w) / 2 + pad;
        const minDy = (a.h + b.h) / 2 + pad;
        const dx = bx - ax;
        const dy = by - ay;
        const ovX = minDx - Math.abs(dx);
        const ovY = minDy - Math.abs(dy);
        if (ovX > 0 && ovY > 0) {
          anyOverlap = true;
          // Push along the smaller-overlap axis to disturb less
          if (ovX < ovY) {
            const half = ovX / 2 + 0.5;
            const sign = dx >= 0 ? 1 : -1;
            a.x = ax - sign * half;
            b.x = bx + sign * half;
          } else {
            const half = ovY / 2 + 0.5;
            const sign = dy >= 0 ? 1 : -1;
            a.y = ay - sign * half;
            b.y = by + sign * half;
          }
        }
      }
    }
    if (!anyOverlap) break;
  }
}

/**
 * For each table, push it off any non-incident FK edge whose segment passes
 * through its expanded bounding box. Skips projections near edge endpoints
 * (t < 0.05 or > 0.95) — those are the connected tables' own positions.
 */
function pushTablesOffEdges(
  nodes: SmartNode[],
  edgePairs: Array<[number, number]>,
  iterations: number,
): void {
  const EDGE_CLEAR_PAD = SMART.edgeClearPad;
  const MAX_PUSH_PER_PASS = 100;
  const COLLISION_PAD = 30;

  for (let iter = 0; iter < iterations; iter++) {
    let anyMoved = false;

    for (let nodeIdx = 0; nodeIdx < nodes.length; nodeIdx++) {
      const node = nodes[nodeIdx];
      const halfW = node.w / 2 + EDGE_CLEAR_PAD;
      const halfH = node.h / 2 + EDGE_CLEAR_PAD;

      for (const [sIdx, tIdx] of edgePairs) {
        if (sIdx === nodeIdx || tIdx === nodeIdx) continue;
        const a = nodes[sIdx];
        const b = nodes[tIdx];
        const ax = a.x ?? 0, ay = a.y ?? 0;
        const bx = b.x ?? 0, by = b.y ?? 0;
        const nx = node.x ?? 0;
        const ny = node.y ?? 0;

        // Project node center onto segment ab
        const ex = bx - ax;
        const ey = by - ay;
        const lenSq = ex * ex + ey * ey;
        if (lenSq < 1) continue;
        let t = ((nx - ax) * ex + (ny - ay) * ey) / lenSq;
        if (t < 0.05 || t > 0.95) continue;

        const projX = ax + t * ex;
        const projY = ay + t * ey;
        const dxN = nx - projX;
        const dyN = ny - projY;

        // Edge passes through expanded box if both axes are within half-extents
        const absDx = Math.abs(dxN);
        const absDy = Math.abs(dyN);
        if (absDx >= halfW || absDy >= halfH) continue;

        // Need to push. Choose perpendicular direction (away from edge).
        // If center is exactly on the edge, pick perpendicular axis arbitrarily.
        const dist = Math.hypot(dxN, dyN);
        let ux: number, uy: number;
        if (dist < 1e-6) {
          // Edge passes exactly through center — pick edge-perpendicular direction
          const edgeLen = Math.sqrt(lenSq);
          ux = -ey / edgeLen;
          uy = ex / edgeLen;
        } else {
          ux = dxN / dist;
          uy = dyN / dist;
        }

        // Push amount: distance needed to exit the expanded box along (ux, uy)
        const exitX = ux !== 0 ? halfW / Math.abs(ux) : Infinity;
        const exitY = uy !== 0 ? halfH / Math.abs(uy) : Infinity;
        const requiredExit = Math.min(exitX, exitY);
        const pushAmt = Math.min(MAX_PUSH_PER_PASS, requiredExit - dist + 2);
        if (pushAmt <= 0) continue;

        node.x = nx + ux * pushAmt;
        node.y = ny + uy * pushAmt;
        anyMoved = true;
        break; // re-evaluate this node's edges on next pass
      }
    }

    // Re-resolve any new overlaps
    resolveNodeOverlaps(nodes, COLLISION_PAD, 4);

    if (!anyMoved) break;
  }
}

/**
 * Identify orphan tables — those with no FK out and no incoming FK.
 * Self-references are ignored (an isolated table that only refers to itself is still an orphan).
 */
function findOrphans(tables: Table[]): Set<string> {
  const tableIds = new Set(tables.map((t) => t.id));
  const hasOutgoing = new Set<string>();
  const hasIncoming = new Set<string>();
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      if (!tableIds.has(fk.referencedTableId)) continue;
      if (fk.referencedTableId === t.id) continue; // self-ref doesn't count
      hasOutgoing.add(t.id);
      hasIncoming.add(fk.referencedTableId);
    }
  }
  const orphans = new Set<string>();
  for (const t of tables) {
    if (!hasOutgoing.has(t.id) && !hasIncoming.has(t.id)) orphans.add(t.id);
  }
  return orphans;
}

/**
 * Lay out orphan tables as a compact vertical strip.
 * Returns positions (top-left corner) in a coordinate space starting at (0, 0).
 */
function orphanStripLayout(orphans: Table[], sz: TableSizer): SubLayout {
  // Sort by name for stable ordering
  const sorted = [...orphans].sort((a, b) => a.name.localeCompare(b.name));
  // Keep strip narrow (≤ 3 cols) so it visually reads as "side panel"
  const cols = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(sorted.length / 2))));
  return packGrid(sorted, cols, sz);
}

/**
 * Compute in-degree only (FK references TO this table, self-refs excluded).
 * High in-degree = "hub" candidate.
 */
function computeInDegree(tables: Table[]): Map<string, number> {
  const tableIds = new Set(tables.map((t) => t.id));
  const inDeg = new Map<string, number>();
  for (const t of tables) inDeg.set(t.id, 0);
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      if (fk.referencedTableId === t.id) continue;
      if (!tableIds.has(fk.referencedTableId)) continue;
      inDeg.set(fk.referencedTableId, (inDeg.get(fk.referencedTableId) ?? 0) + 1);
    }
  }
  return inDeg;
}

/**
 * Place hub tables at well-separated positions.
 * - 1 hub: at origin
 * - 2 hubs: horizontal pair
 * - 3+ hubs: on a ring with chord-spacing ≥ HUB_SPACING
 */
function placeHubsSpaced(hubs: Table[]): Map<string, { x: number; y: number }> {
  const N = hubs.length;
  const HUB_SPACING = SMART.hubSpacing; // between hub centres

  const result = new Map<string, { x: number; y: number }>();
  if (N === 0) return result;
  if (N === 1) {
    result.set(hubs[0].id, { x: 0, y: 0 });
    return result;
  }
  if (N === 2) {
    result.set(hubs[0].id, { x: -HUB_SPACING / 2, y: 0 });
    result.set(hubs[1].id, { x: HUB_SPACING / 2, y: 0 });
    return result;
  }

  // N >= 3: place on a ring. Chord between adjacent hubs = 2R sin(π/N)
  // Solve for R such that chord ≥ HUB_SPACING.
  const R = Math.max(
    HUB_SPACING / (2 * Math.sin(Math.PI / N)),
    HUB_SPACING * 0.8,
  );
  hubs.forEach((h, i) => {
    const angle = (2 * Math.PI * i) / N - Math.PI / 2; // start from top
    result.set(h.id, {
      x: R * Math.cos(angle),
      y: R * Math.sin(angle),
    });
  });
  return result;
}

/** Hub-aware SmartNode: extends with anchor info for hubs */
interface AnchoredNode extends SmartNode {
  isHub: boolean;
  targetX: number;
  targetY: number;
}

/**
 * Deterministic pseudo-random in [-0.5, 0.5] based on integer index + salt.
 * Used to seed initial node positions reproducibly so layout output is the same
 * across runs for the same input.
 */
function detSeed(i: number, salt: number): number {
  const x = Math.sin(i * 73.8513 + salt * 91.4392) * 10000;
  return (x - Math.floor(x)) - 0.5;
}


/**
 * FK-aware spread layout — ignores `group` field; relies only on FK graph structure.
 *
 * Pipeline:
 *  - Orphans (no FK in/out)        → side strip on the right
 *  - Connected components          → each simulated separately, then shelf-packed
 *  - Hubs (high in-degree)         → fixed positions on a ring, pinned via forceX/Y
 *  - Rest                          → d3-force; bridges naturally settle between hubs
 *  - Post-process                  → push tables off non-incident edges, then bias leaves outward
 *
 * Deterministic: same input always produces the same layout (seeded init, no Math.random).
 */
function smartLayoutFlat(tables: Table[], sz: TableSizer): Map<string, Pos> {
  if (tables.length === 0) return new Map();
  if (tables.length === 1) {
    const t = tables[0];
    return new Map([[t.id, { x: MARGIN, y: MARGIN }]]);
  }

  const orphanIds = findOrphans(tables);
  const connected = tables.filter((t) => !orphanIds.has(t.id));
  const orphans = tables.filter((t) => orphanIds.has(t.id));

  if (connected.length === 0) {
    const sl = orphanStripLayout(orphans, sz);
    const result = new Map<string, Pos>();
    for (const [id, pos] of sl.positions) {
      result.set(id, { x: pos.x + MARGIN, y: pos.y + MARGIN });
    }
    return result;
  }

  // Each connected component is simulated on its own and the results packed:
  // in one simulation, charge pushes small components out into a sparse ring.
  const graph = shelfPack(fkComponents(connected).map((comp) => smartComponentLayout(comp, sz)));

  const result = new Map<string, Pos>();
  for (const [id, pos] of graph.positions) {
    result.set(id, { x: Math.round(pos.x + MARGIN), y: Math.round(pos.y + MARGIN) });
  }
  if (orphans.length > 0) {
    const orphanLayout = orphanStripLayout(orphans, sz);
    const orphanX = MARGIN + graph.width + GROUP_GAP * 2;
    for (const [id, pos] of orphanLayout.positions) {
      result.set(id, { x: Math.round(pos.x + orphanX), y: Math.round(pos.y + MARGIN) });
    }
  }
  return result;
}

/** Connected components of the FK graph (undirected), largest first, ties by first name. */
function fkComponents(tables: Table[]): Table[][] {
  const adj = buildAdjacency(tables);
  const byId = new Map(tables.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const comps: Table[][] = [];
  for (const start of [...tables].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))) {
    if (seen.has(start.id)) continue;
    const comp: Table[] = [];
    const queue = [start.id];
    seen.add(start.id);
    while (queue.length > 0) {
      const id = queue.shift()!;
      comp.push(byId.get(id)!);
      for (const nb of adj.get(id) ?? []) {
        if (!seen.has(nb)) {
          seen.add(nb);
          queue.push(nb);
        }
      }
    }
    comps.push(comp);
  }
  return comps.sort((a, b) => b.length - a.length);
}

/** Force-directed layout of one connected component, normalized to (0, 0). */
function smartComponentLayout(connected: Table[], sz: TableSizer): SubLayout {
  const inDeg = computeInDegree(connected);
  const HUB_MIN_INDEG = Math.max(3, Math.ceil(connected.length * 0.05));
  const hubs = connected
    .filter((t) => (inDeg.get(t.id) ?? 0) >= HUB_MIN_INDEG)
    .sort((a, b) => (inDeg.get(b.id) ?? 0) - (inDeg.get(a.id) ?? 0));

  const hubPositions = placeHubsSpaced(hubs);
  const hubIdSet = new Set(hubs.map((h) => h.id));

  const nodes: AnchoredNode[] = connected.map((t) => {
    const target = hubPositions.get(t.id);
    return {
      id: t.id,
      w: sz.w(t),
      h: sz.h(t),
      isHub: hubIdSet.has(t.id),
      targetX: target?.x ?? 0,
      targetY: target?.y ?? 0,
    };
  });
  const idToIdx = new Map(nodes.map((nd, i) => [nd.id, i]));

  // Seed initial positions (deterministic — paired index with `connected`)
  connected.forEach((t, i) => {
    const nd = nodes[i];
    if (nd.isHub) {
      nd.x = nd.targetX;
      nd.y = nd.targetY;
      return;
    }
    const hubFkTarget = t.foreignKeys
      .map((fk) => fk.referencedTableId)
      .find((id) => hubIdSet.has(id));
    if (hubFkTarget) {
      const hp = hubPositions.get(hubFkTarget)!;
      nd.x = hp.x + detSeed(i, 1) * TABLE_W * 2;
      nd.y = hp.y + detSeed(i, 2) * TABLE_W * 2;
    } else {
      nd.x = detSeed(i, 1) * 800;
      nd.y = detSeed(i, 2) * 800;
    }
  });

  const links: { source: number; target: number }[] = [];
  for (const t of connected) {
    for (const fk of t.foreignKeys) {
      if (fk.referencedTableId === t.id) continue;
      const s = idToIdx.get(t.id);
      const tgt = idToIdx.get(fk.referencedTableId);
      if (s === undefined || tgt === undefined) continue;
      links.push({ source: s, target: tgt });
    }
  }

  const HUB_PIN_STRENGTH = 0.6;

  forceSimulation<AnchoredNode>(nodes)
    .force(
      'link',
      forceLink<AnchoredNode, { source: number; target: number }>(links)
        .distance(SMART.edgeLen)
        .strength(0.35),
    )
    .force('charge', forceManyBody<AnchoredNode>().strength(SMART.charge).distanceMax(SMART.chargeMax))
    .force(
      'collide',
      forceCollide<AnchoredNode>((d) => Math.hypot(d.w / 2, d.h / 2) + SMART.collidePad)
        .strength(1)
        .iterations(4),
    )
    .force(
      'hubX',
      forceX<AnchoredNode>((d) => d.targetX).strength((d) => (d.isHub ? HUB_PIN_STRENGTH : 0)),
    )
    .force(
      'hubY',
      forceY<AnchoredNode>((d) => d.targetY).strength((d) => (d.isHub ? HUB_PIN_STRENGTH : 0)),
    )
    .stop()
    .tick(SMART.ticks);

  // After d3-force runs, link.source/target hold node refs — resolve once and reuse.
  const edgePairs = resolveEdgePairs(links, nodes, idToIdx);
  pushTablesOffEdges(nodes, edgePairs, SMART.push1);
  reduceLeafCrossings(nodes, edgePairs, 3);
  // Second pass cleans up any new "table on edge" cases created by leaf moves.
  pushTablesOffEdges(nodes, edgePairs, SMART.push2);

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const nd of nodes) {
    minX = Math.min(minX, (nd.x ?? 0) - nd.w / 2);
    minY = Math.min(minY, (nd.y ?? 0) - nd.h / 2);
    maxX = Math.max(maxX, (nd.x ?? 0) + nd.w / 2);
    maxY = Math.max(maxY, (nd.y ?? 0) + nd.h / 2);
  }
  const positions = new Map<string, Pos>();
  for (const nd of nodes) {
    positions.set(nd.id, { x: (nd.x ?? 0) - nd.w / 2 - minX, y: (nd.y ?? 0) - nd.h / 2 - minY });
  }
  return { positions, width: maxX - minX, height: maxY - minY };
}

// ─── Public API ─────────────────────────────────────────────────────

export interface LayoutOptions {
  groupByGroup?: boolean;
  /**
   * Optional per-table actual rendered widths (from canvasState.tableWidths).
   * Every layout uses these for spacing so tables with long names don't overlap
   * their neighbors. Falls back to TABLE_W when not provided.
   */
  tableWidths?: Map<string, number>;
  /**
   * Column display mode of the canvas. In 'pk-fk-only' cards are shorter, so
   * layouts size rows from the visible column count. Defaults to 'all'.
   */
  columnDisplayMode?: ColumnDisplayMode;
  /**
   * Areas the layout must not cover, e.g. unattached memos or existing tables
   * when laying out newly imported ones. If the computed layout would overlap
   * any of them, the whole block is moved next to them.
   */
  obstacles?: LayoutRect[];
  /**
   * Tables that stay where they are (locked tables, the unselected rest of the
   * diagram, existing tables on import). They are obstacles like `obstacles`,
   * and when the arranged tables have FKs to them the block is placed on the
   * side of them that keeps those FK lines shortest.
   */
  fixed?: Table[];
  /**
   * Preferred top-left of the arranged block (e.g. where the selected tables
   * were). If it would overlap obstacles, the nearest free spot is used.
   */
  origin?: Pos;
}

export type LayoutRect = { x: number; y: number; w: number; h: number };

/** Current on-canvas rectangles of the given tables, sized like the layout sizes them. */
export function tablesAsObstacles(
  tables: Table[],
  options?: Pick<LayoutOptions, 'tableWidths' | 'columnDisplayMode'>,
): LayoutRect[] {
  const sz = makeSizer(options);
  return tables.map((t) => ({ x: t.position.x, y: t.position.y, w: sz.w(t), h: sz.h(t) }));
}

/**
 * On-canvas rectangles of free-standing memos. Memos attached to a table are
 * drawn inside that table's card, so they take no canvas space.
 */
export function memosAsObstacles(memos: Memo[]): LayoutRect[] {
  return memos
    .filter((m) => !m.attachedTableId)
    .map((m) => ({ x: m.position.x, y: m.position.y, w: m.width, h: m.height }));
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
function placeBlock(
  layout: Map<string, Pos>,
  tables: Table[],
  sz: TableSizer,
  options: LayoutOptions = {},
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

export function computeLayout(
  tables: Table[],
  type: LayoutType,
  options?: LayoutOptions,
): Map<string, Pos> {
  if (type === 'auto') return recommendLayout(tables, options).positions;
  const sz = makeSizer(options);
  return placeBlock(layoutByType(tables, type, sz, options), tables, sz, options);
}

/** Layouts 'auto' chooses between when the tables have FKs (without FKs it uses grid). */
export const AUTO_CANDIDATES: BaseLayoutType[] = ['hierarchical', 'hierarchical-lr', 'smart'];

/**
 * Run every candidate layout and keep the most readable one by layoutScore
 * (fewest crossings and lines through cards, shortest lines, not lopsided).
 * Tables without any FK between them get a grid.
 */
export function recommendLayout(
  tables: Table[],
  options?: LayoutOptions,
): { type: BaseLayoutType; positions: Map<string, Pos> } {
  const sz = makeSizer(options);
  const finish = (type: BaseLayoutType, layout: Map<string, Pos>) => ({
    type,
    positions: placeBlock(layout, tables, sz, options),
  });
  if (fkPairs(tables).length === 0) return finish('grid', layoutByType(tables, 'grid', sz, options));

  let best: { type: BaseLayoutType; layout: Map<string, Pos>; score: number } | undefined;
  for (const type of AUTO_CANDIDATES) {
    const layout = layoutByType(tables, type, sz, options);
    const score = layoutScore(measureLayout(tables, layout, sz));
    if (!best || score < best.score) best = { type, layout, score };
  }
  return finish(best!.type, best!.layout);
}

function layoutByType(
  tables: Table[],
  type: BaseLayoutType,
  sz: TableSizer,
  options?: LayoutOptions,
): Map<string, Pos> {
  const grouped = options?.groupByGroup && hasGroups(tables);

  switch (type) {
    case 'grid':
      return grouped
        ? withGroupClustering(tables, (g) => gridLayoutSingle(bfsOrder(g), sz))
        : gridLayoutFlat(tables, sz);
    case 'hierarchical':
    case 'hierarchical-lr': {
      const dir: LayerDirection = type === 'hierarchical-lr' ? 'LR' : 'TB';
      return grouped
        ? withGroupClustering(tables, (g) => hierarchicalLayout(g, sz, dir))
        : hierarchicalLayoutFlat(tables, sz, dir);
    }
    case 'radial':
      return grouped
        ? withGroupClustering(tables, (g) => radialLayoutSingle(g, sz))
        : radialLayoutFlat(tables, sz);
    case 'radial-tree':
      return grouped
        ? withGroupClustering(tables, (g) => radialTreeLayoutSingle(g, sz))
        : radialTreeLayoutFlat(tables, sz);
    case 'smart':
      // Smart layout ignores groupByGroup
      return smartLayoutFlat(tables, sz);
  }
}
