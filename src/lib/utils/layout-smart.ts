import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from 'd3-force';
import type { SimulationNodeDatum } from 'd3-force';
import type { Table } from '#lib/types/erd.ts';
import { TABLE_W } from '#lib/constants/layout.ts';
import { MARGIN, GROUP_GAP, packGrid, shelfPack, type Pos, type SubLayout, type TableSizer } from './layout-shared';
import { buildAdjacency } from './layout-grouping';
import { untangle } from './layout-untangle';
import { segmentsIntersect } from './layout-score';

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
 *  - Post-process                  → push tables off non-incident edges, bias leaves outward,
 *                                    then untangle crossings of the drawn lines (layout-untangle.ts)
 *
 * Deterministic: same input always produces the same layout (seeded init, no Math.random).
 */
export function smartLayoutFlat(tables: Table[], sz: TableSizer): Map<string, Pos> {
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

  // Finally swap / move tables to undo crossings of the lines as drawn.
  const untangled = untangle(
    connected,
    new Map(nodes.map((nd) => [nd.id, { x: (nd.x ?? 0) - nd.w / 2, y: (nd.y ?? 0) - nd.h / 2 }])),
    sz,
  );

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const nd of nodes) {
    const p = untangled.get(nd.id)!;
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + nd.w);
    maxY = Math.max(maxY, p.y + nd.h);
  }
  const positions = new Map<string, Pos>();
  for (const [id, p] of untangled) positions.set(id, { x: p.x - minX, y: p.y - minY });
  return { positions, width: maxX - minX, height: maxY - minY };
}
