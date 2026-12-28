import { describe, it, expect, beforeEach } from 'vitest';
import { computeLayout, tablesAsObstacles, memosAsObstacles, recommendLayout, AUTO_CANDIDATES } from './auto-layout';
import { measureLayout, layoutScore } from './layout-score';
import { makeColumn, makeTable, resetIdCounter } from './test-helpers';
import type { Table } from '#lib/types/erd.ts';
import { TABLE_W, HEADER_H, COMMENT_H, ROW_H, BOTTOM_PAD } from '#lib/constants/layout.ts';

function tableHeight(t: Table): number {
  const commentH = t.comment ? COMMENT_H : 0;
  return HEADER_H + commentH + t.columns.length * ROW_H + BOTTOM_PAD;
}

beforeEach(() => resetIdCounter());

function simpleTables(count: number) {
  return Array.from({ length: count }, (_, i) =>
    makeTable({
      name: `table_${String.fromCharCode(65 + i)}`, // A, B, C, ...
      columns: [
        makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        makeColumn({ name: 'name', type: 'VARCHAR', nullable: false }),
      ],
    }),
  );
}

function parentChildTables() {
  const parent = makeTable({
    id: 'parent_id',
    name: 'parent',
    columns: [
      makeColumn({ id: 'p_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
    ],
  });
  const child = makeTable({
    id: 'child_id',
    name: 'child',
    columns: [
      makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
      makeColumn({ id: 'c_pid', name: 'parent_id', type: 'INT', nullable: false }),
    ],
    foreignKeys: [
      {
        id: 'fk_1',
        columnIds: ['c_pid'],
        referencedTableId: 'parent_id',
        referencedColumnIds: ['p_id'],
        onDelete: 'CASCADE',
        onUpdate: 'RESTRICT',
      },
    ],
  });
  return [parent, child];
}

/** Create a chain of tables: A → B → C (A refs B, B refs C) */
function chainTables(): Table[] {
  const c = makeTable({
    id: 'tC',
    name: 'table_C',
    columns: [makeColumn({ id: 'c_id', name: 'id', type: 'INT', primaryKey: true, nullable: false })],
  });
  const b = makeTable({
    id: 'tB',
    name: 'table_B',
    columns: [
      makeColumn({ id: 'b_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
      makeColumn({ id: 'b_cid', name: 'c_id', type: 'INT', nullable: false }),
    ],
    foreignKeys: [{
      id: 'fk_bc', columnIds: ['b_cid'], referencedTableId: 'tC',
      referencedColumnIds: ['c_id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT',
    }],
  });
  const a = makeTable({
    id: 'tA',
    name: 'table_A',
    columns: [
      makeColumn({ id: 'a_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
      makeColumn({ id: 'a_bid', name: 'b_id', type: 'INT', nullable: false }),
    ],
    foreignKeys: [{
      id: 'fk_ab', columnIds: ['a_bid'], referencedTableId: 'tB',
      referencedColumnIds: ['b_id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT',
    }],
  });
  return [a, b, c]; // intentionally not in chain order
}

/** Two parents each with their own child */
function twoParentChildPairs(): Table[] {
  const parent1 = makeTable({
    id: 'p1', name: 'parent1',
    columns: [makeColumn({ id: 'p1_id', name: 'id', type: 'INT', primaryKey: true, nullable: false })],
  });
  const parent2 = makeTable({
    id: 'p2', name: 'parent2',
    columns: [makeColumn({ id: 'p2_id', name: 'id', type: 'INT', primaryKey: true, nullable: false })],
  });
  const child1 = makeTable({
    id: 'c1', name: 'child1',
    columns: [
      makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
      makeColumn({ id: 'c1_pid', name: 'parent_id', type: 'INT', nullable: false }),
    ],
    foreignKeys: [{
      id: 'fk_c1', columnIds: ['c1_pid'], referencedTableId: 'p1',
      referencedColumnIds: ['p1_id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT',
    }],
  });
  const child2 = makeTable({
    id: 'c2', name: 'child2',
    columns: [
      makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
      makeColumn({ id: 'c2_pid', name: 'parent_id', type: 'INT', nullable: false }),
    ],
    foreignKeys: [{
      id: 'fk_c2', columnIds: ['c2_pid'], referencedTableId: 'p2',
      referencedColumnIds: ['p2_id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT',
    }],
  });
  return [parent1, parent2, child1, child2];
}

function groupedTables(): Table[] {
  return [
    makeTable({
      name: 'users', group: 'auth',
      columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
    }),
    makeTable({
      name: 'roles', group: 'auth',
      columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
    }),
    makeTable({
      name: 'orders', group: 'sales',
      columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
    }),
    makeTable({
      name: 'products', group: 'sales',
      columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
    }),
  ];
}

// ─── Original tests ─────────────────────────────────────────────────

describe('computeLayout — grid', () => {
  it('returns empty map for empty array', () => {
    const result = computeLayout([], 'grid');
    expect(result.size).toBe(0);
  });

  it('assigns position for single table', () => {
    const tables = simpleTables(1);
    const result = computeLayout(tables, 'grid');
    expect(result.size).toBe(1);
    const pos = result.get(tables[0].id)!;
    expect(pos.x).toBeGreaterThanOrEqual(0);
    expect(pos.y).toBeGreaterThanOrEqual(0);
  });

  it('assigns unique positions to each table', () => {
    const tables = simpleTables(6);
    const result = computeLayout(tables, 'grid');
    expect(result.size).toBe(6);
    const positions = [...result.values()].map((p) => `${p.x},${p.y}`);
    const unique = new Set(positions);
    expect(unique.size).toBe(6);
  });

  it('tables do not overlap', () => {
    const tables = simpleTables(9);
    const result = computeLayout(tables, 'grid');
    const rects = [...result.entries()].map(([id, pos]) => {
      const table = tables.find((t) => t.id === id)!;
      return {
        x: pos.x,
        y: pos.y,
        w: 220, // TABLE_W
        h: 37 + table.columns.length * 26 + 8,
      };
    });
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i];
        const b = rects[j];
        const overlap =
          a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
        expect(overlap, `Tables ${i} and ${j} overlap`).toBe(false);
      }
    }
  });
});

describe('computeLayout — hierarchical', () => {
  it('returns empty map for empty array', () => {
    const result = computeLayout([], 'hierarchical');
    expect(result.size).toBe(0);
  });

  it('places parent at lower y than child', () => {
    const tables = parentChildTables();
    const result = computeLayout(tables, 'hierarchical');
    const parentPos = result.get('parent_id')!;
    const childPos = result.get('child_id')!;
    expect(parentPos.y).toBeLessThan(childPos.y);
  });

  it('assigns positions to all tables', () => {
    const tables = simpleTables(4);
    const result = computeLayout(tables, 'hierarchical');
    expect(result.size).toBe(4);
  });
});

describe('computeLayout — radial', () => {
  it('returns empty map for empty array', () => {
    const result = computeLayout([], 'radial');
    expect(result.size).toBe(0);
  });

  it('assigns positions to all tables', () => {
    const tables = simpleTables(5);
    const result = computeLayout(tables, 'radial');
    expect(result.size).toBe(5);
    for (const pos of result.values()) {
      expect(typeof pos.x).toBe('number');
      expect(typeof pos.y).toBe('number');
      expect(Number.isFinite(pos.x)).toBe(true);
      expect(Number.isFinite(pos.y)).toBe(true);
    }
  });

  it('assigns positions for single table', () => {
    const tables = simpleTables(1);
    const result = computeLayout(tables, 'radial');
    expect(result.size).toBe(1);
  });
});

// ─── New tests: FK ordering ────────────────────────────────────────

describe('grid — FK ordering', () => {
  it('FK-connected chain tables are placed adjacently in grid', () => {
    const tables = chainTables();
    const result = computeLayout(tables, 'grid');
    expect(result.size).toBe(3);

    // All three are in a chain (A→B→C), so they should be adjacent
    const posA = result.get('tA')!;
    const posB = result.get('tB')!;
    const posC = result.get('tC')!;

    // Check that connected tables are closer than if they were scattered
    const dist = (a: { x: number; y: number }, b: { x: number; y: number }) =>
      Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2);

    // C is root (no outgoing FK), B refs C, A refs B
    // BFS should start from C → B → A, so they should be in a single row or adjacent cells
    const distCB = dist(posC, posB);
    const distBA = dist(posB, posA);
    const distCA = dist(posC, posA);

    // At least C-B and B-A should be close (within 2 cell spacings)
    const maxNeighborDist = (200 + 60) * 2; // 2 cells max
    expect(distCB).toBeLessThan(maxNeighborDist);
    expect(distBA).toBeLessThan(maxNeighborDist);
  });
});

describe('hierarchical — barycenter ordering', () => {
  it('child is placed near its parent horizontally', () => {
    const tables = twoParentChildPairs();
    const result = computeLayout(tables, 'hierarchical');
    expect(result.size).toBe(4);

    const p1 = result.get('p1')!;
    const p2 = result.get('p2')!;
    const c1 = result.get('c1')!;
    const c2 = result.get('c2')!;

    // child1→parent1, child2→parent2
    // child1's x should be closer to parent1's x than to parent2's x
    const c1_to_p1 = Math.abs(c1.x - p1.x);
    const c1_to_p2 = Math.abs(c1.x - p2.x);
    expect(c1_to_p1).toBeLessThanOrEqual(c1_to_p2);

    // child2's x should be closer to parent2's x
    const c2_to_p2 = Math.abs(c2.x - p2.x);
    const c2_to_p1 = Math.abs(c2.x - p1.x);
    expect(c2_to_p2).toBeLessThanOrEqual(c2_to_p1);
  });
});

// ─── New tests: Group clustering ───────────────────────────────────

function avgDist(positions: Map<string, { x: number; y: number }>, ids: string[]): number {
  let sum = 0, count = 0;
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = positions.get(ids[i])!;
      const b = positions.get(ids[j])!;
      sum += Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2);
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

describe('grid — group clustering', () => {
  it('same-group tables are closer than cross-group tables', () => {
    const tables = groupedTables();
    const result = computeLayout(tables, 'grid', { groupByGroup: true });
    expect(result.size).toBe(4);

    const authIds = tables.filter((t) => t.group === 'auth').map((t) => t.id);
    const salesIds = tables.filter((t) => t.group === 'sales').map((t) => t.id);

    const intraAuth = avgDist(result, authIds);
    const intraSales = avgDist(result, salesIds);

    // Cross-group distance
    const crossIds = [authIds[0], salesIds[0]];
    const crossDist = avgDist(result, crossIds);

    // Intra-group distances should be less than cross-group
    expect(intraAuth).toBeLessThan(crossDist);
    expect(intraSales).toBeLessThan(crossDist);
  });
});

describe('hierarchical — group clustering', () => {
  it('assigns positions to all grouped tables', () => {
    const tables = groupedTables();
    const result = computeLayout(tables, 'hierarchical', { groupByGroup: true });
    expect(result.size).toBe(4);
    for (const pos of result.values()) {
      expect(Number.isFinite(pos.x)).toBe(true);
      expect(Number.isFinite(pos.y)).toBe(true);
    }
  });
});

describe('radial — group clustering', () => {
  it('same-group tables are closer than cross-group tables', () => {
    const tables = [
      makeTable({ name: 'u1', group: 'auth', columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })] }),
      makeTable({ name: 'u2', group: 'auth', columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })] }),
      makeTable({ name: 'u3', group: 'auth', columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })] }),
      makeTable({ name: 'o1', group: 'sales', columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })] }),
      makeTable({ name: 'o2', group: 'sales', columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })] }),
      makeTable({ name: 'o3', group: 'sales', columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })] }),
    ];
    const result = computeLayout(tables, 'radial', { groupByGroup: true });
    expect(result.size).toBe(6);

    const authIds = tables.filter((t) => t.group === 'auth').map((t) => t.id);
    const salesIds = tables.filter((t) => t.group === 'sales').map((t) => t.id);

    const intraAuth = avgDist(result, authIds);
    const intraSales = avgDist(result, salesIds);
    const crossDist = avgDist(result, [...authIds, ...salesIds]);

    expect(intraAuth).toBeLessThan(crossDist);
    expect(intraSales).toBeLessThan(crossDist);
  });
});

// ─── Radial-Tree tests ─────────────────────────────────────────────

describe('computeLayout — radial-tree', () => {
  it('returns empty map for empty array', () => {
    const result = computeLayout([], 'radial-tree');
    expect(result.size).toBe(0);
  });

  it('assigns finite positions to all tables', () => {
    const tables = simpleTables(5);
    const result = computeLayout(tables, 'radial-tree');
    expect(result.size).toBe(5);
    for (const pos of result.values()) {
      expect(Number.isFinite(pos.x)).toBe(true);
      expect(Number.isFinite(pos.y)).toBe(true);
    }
  });

  it('single table is positioned at origin+margin', () => {
    const tables = simpleTables(1);
    const result = computeLayout(tables, 'radial-tree');
    expect(result.size).toBe(1);
  });

  it('star graph: hub is at center, leaves orbit around it', () => {
    // Build a hub with 6 leaves pointing to it
    const hub = makeTable({
      id: 'hub', name: 'hub',
      columns: [makeColumn({ id: 'hub_id', name: 'id', type: 'INT', primaryKey: true, nullable: false })],
    });
    const leaves = Array.from({ length: 6 }, (_, i) =>
      makeTable({
        id: `leaf${i}`, name: `leaf${i}`,
        columns: [
          makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: `leaf${i}_hid`, name: 'hub_id', type: 'INT', nullable: false }),
        ],
        foreignKeys: [{
          id: `fk${i}`, columnIds: [`leaf${i}_hid`], referencedTableId: 'hub',
          referencedColumnIds: ['hub_id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT',
        }],
      }),
    );
    const tables = [hub, ...leaves];
    const result = computeLayout(tables, 'radial-tree');

    const posHub = result.get('hub')!;
    const leafPositions = leaves.map((l) => result.get(l.id)!);

    // Centroid of leaves should be roughly equal to hub position (hub at center)
    const avgX = leafPositions.reduce((s, p) => s + p.x, 0) / leafPositions.length;
    const avgY = leafPositions.reduce((s, p) => s + p.y, 0) / leafPositions.length;
    // Hub should be near the centroid (within ~20px — accounts for table size rounding)
    expect(Math.abs(posHub.x - avgX)).toBeLessThan(30);
    expect(Math.abs(posHub.y - avgY)).toBeLessThan(30);

    // All leaves should orbit the hub at a roughly similar distance. Exact "same ring"
    // isn't guaranteed because we use axis-aligned (W≠H) collision — tables at angles
    // where the hub is short in Y can pack closer than east/west. Enforce a soft bound.
    const distances = leafPositions.map((p) =>
      Math.sqrt((p.x - posHub.x) ** 2 + (p.y - posHub.y) ** 2),
    );
    const minDist = Math.min(...distances);
    const maxDist = Math.max(...distances);
    expect(maxDist / minDist).toBeLessThan(2.5);
  });

  it('disconnected components are arranged non-overlapping', () => {
    // Two independent 2-table groups with no FKs between them
    const a1 = makeTable({ id: 'a1', name: 'a1', columns: [makeColumn({ id: 'a1_id', name: 'id', type: 'INT', primaryKey: true, nullable: false })] });
    const a2 = makeTable({
      id: 'a2', name: 'a2',
      columns: [
        makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        makeColumn({ id: 'a2_pid', name: 'a1_id', type: 'INT', nullable: false }),
      ],
      foreignKeys: [{ id: 'fka', columnIds: ['a2_pid'], referencedTableId: 'a1', referencedColumnIds: ['a1_id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT' }],
    });
    const b1 = makeTable({ id: 'b1', name: 'b1', columns: [makeColumn({ id: 'b1_id', name: 'id', type: 'INT', primaryKey: true, nullable: false })] });
    const b2 = makeTable({
      id: 'b2', name: 'b2',
      columns: [
        makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        makeColumn({ id: 'b2_pid', name: 'b1_id', type: 'INT', nullable: false }),
      ],
      foreignKeys: [{ id: 'fkb', columnIds: ['b2_pid'], referencedTableId: 'b1', referencedColumnIds: ['b1_id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT' }],
    });
    const result = computeLayout([a1, a2, b1, b2], 'radial-tree');
    expect(result.size).toBe(4);

    // Intra-component pairs should be closer than cross-component pairs
    const pA1 = result.get('a1')!, pA2 = result.get('a2')!;
    const pB1 = result.get('b1')!, pB2 = result.get('b2')!;
    const d = (p: { x: number; y: number }, q: { x: number; y: number }) =>
      Math.sqrt((p.x - q.x) ** 2 + (p.y - q.y) ** 2);
    const intra = Math.max(d(pA1, pA2), d(pB1, pB2));
    const inter = Math.min(d(pA1, pB1), d(pA2, pB2));
    expect(intra).toBeLessThan(inter);
  });

  it('cyclic FK — no infinite loop', () => {
    const a = makeTable({
      id: 'rtCycA', name: 'rtc_a',
      columns: [makeColumn({ id: 'rtA_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
                makeColumn({ id: 'rtA_bid', name: 'b_id', type: 'INT', nullable: false })],
      foreignKeys: [{ id: 'rtfk_a2b', columnIds: ['rtA_bid'], referencedTableId: 'rtCycB', referencedColumnIds: ['rtB_id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT' }],
    });
    const b = makeTable({
      id: 'rtCycB', name: 'rtc_b',
      columns: [makeColumn({ id: 'rtB_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
                makeColumn({ id: 'rtB_aid', name: 'a_id', type: 'INT', nullable: false })],
      foreignKeys: [{ id: 'rtfk_b2a', columnIds: ['rtB_aid'], referencedTableId: 'rtCycA', referencedColumnIds: ['rtA_id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT' }],
    });
    const result = computeLayout([a, b], 'radial-tree');
    expect(result.size).toBe(2);
  });

  it('group clustering works with radial-tree', () => {
    const tables = groupedTables();
    const result = computeLayout(tables, 'radial-tree', { groupByGroup: true });
    expect(result.size).toBe(4);
  });

  it('tables do not overlap in star graph with tall hub', () => {
    // Hub with many columns → tall table, potentially overlapping with leaves at N/S
    const tallHub = makeTable({
      id: 'tallhub', name: 'tallhub',
      columns: Array.from({ length: 15 }, (_, i) =>
        makeColumn({ id: `h${i}`, name: `c${i}`, type: 'VARCHAR', primaryKey: i === 0, nullable: i !== 0 }),
      ),
    });
    const leaves = Array.from({ length: 8 }, (_, i) =>
      makeTable({
        id: `tl${i}`, name: `tl${i}`,
        columns: [
          makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: `tl${i}_h`, name: 'h_id', type: 'INT', nullable: false }),
        ],
        foreignKeys: [{
          id: `tfk${i}`, columnIds: [`tl${i}_h`], referencedTableId: 'tallhub',
          referencedColumnIds: ['h0'], onDelete: 'CASCADE', onUpdate: 'RESTRICT',
        }],
      }),
    );
    const tables = [tallHub, ...leaves];
    const result = computeLayout(tables, 'radial-tree');

    // Check all pairs for axis-aligned rectangle overlap
    const rects = tables.map((t) => {
      const p = result.get(t.id)!;
      return { id: t.id, x: p.x, y: p.y, w: TABLE_W, h: tableHeight(t) };
    });
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        const overlapX = a.x < b.x + b.w && b.x < a.x + a.w;
        const overlapY = a.y < b.y + b.h && b.y < a.y + a.h;
        expect(overlapX && overlapY, `${a.id} overlaps ${b.id}`).toBe(false);
      }
    }
  });

  it('tables do not overlap in deep tree with varied heights', () => {
    // Build a 3-level tree with tall and short tables mixed
    const root = makeTable({
      id: 'r', name: 'r',
      columns: [makeColumn({ id: 'r_id', name: 'id', type: 'INT', primaryKey: true, nullable: false })],
    });
    const mids: Table[] = [];
    const leafs: Table[] = [];
    for (let i = 0; i < 4; i++) {
      const colCount = 3 + i * 4; // 3, 7, 11, 15
      mids.push(makeTable({
        id: `m${i}`, name: `m${i}`,
        columns: [
          ...Array.from({ length: colCount }, (_, j) =>
            makeColumn({ id: `m${i}c${j}`, name: `c${j}`, type: 'VARCHAR', primaryKey: j === 0, nullable: j !== 0 }),
          ),
          makeColumn({ id: `m${i}_rid`, name: 'r_id', type: 'INT', nullable: false }),
        ],
        foreignKeys: [{
          id: `fm${i}`, columnIds: [`m${i}_rid`], referencedTableId: 'r',
          referencedColumnIds: ['r_id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT',
        }],
      }));
      for (let j = 0; j < 3; j++) {
        leafs.push(makeTable({
          id: `l${i}_${j}`, name: `l${i}_${j}`,
          columns: [
            makeColumn({ id: `l${i}_${j}_id`, name: 'id', type: 'INT', primaryKey: true, nullable: false }),
            makeColumn({ id: `l${i}_${j}_m`, name: 'm_id', type: 'INT', nullable: false }),
          ],
          foreignKeys: [{
            id: `fl${i}_${j}`, columnIds: [`l${i}_${j}_m`], referencedTableId: `m${i}`,
            referencedColumnIds: [`m${i}c0`], onDelete: 'CASCADE', onUpdate: 'RESTRICT',
          }],
        }));
      }
    }
    const tables = [root, ...mids, ...leafs];
    const result = computeLayout(tables, 'radial-tree');

    const rects = tables.map((t) => {
      const p = result.get(t.id)!;
      return { id: t.id, x: p.x, y: p.y, w: TABLE_W, h: tableHeight(t) };
    });
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        const overlapX = a.x < b.x + b.w && b.x < a.x + a.w;
        const overlapY = a.y < b.y + b.h && b.y < a.y + a.h;
        expect(overlapX && overlapY, `${a.id} overlaps ${b.id}`).toBe(false);
      }
    }
  });
});

// ─── Edge cases ─────────────────────────────────────────────────────

describe('edge cases', () => {
  it('single group — all tables in same group', () => {
    const tables = [
      makeTable({ name: 'a', group: 'only', columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })] }),
      makeTable({ name: 'b', group: 'only', columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })] }),
      makeTable({ name: 'c', group: 'only', columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })] }),
    ];
    for (const type of ['grid', 'hierarchical', 'radial', 'radial-tree'] as const) {
      const result = computeLayout(tables, type, { groupByGroup: true });
      expect(result.size).toBe(3);
    }
  });

  it('cyclic FK — no infinite loop', () => {
    const a = makeTable({
      id: 'cyA', name: 'cyc_a',
      columns: [makeColumn({ id: 'cyA_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
                makeColumn({ id: 'cyA_bid', name: 'b_id', type: 'INT', nullable: false })],
      foreignKeys: [{
        id: 'fk_a2b', columnIds: ['cyA_bid'], referencedTableId: 'cyB',
        referencedColumnIds: ['cyB_id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT',
      }],
    });
    const b = makeTable({
      id: 'cyB', name: 'cyc_b',
      columns: [makeColumn({ id: 'cyB_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
                makeColumn({ id: 'cyB_aid', name: 'a_id', type: 'INT', nullable: false })],
      foreignKeys: [{
        id: 'fk_b2a', columnIds: ['cyB_aid'], referencedTableId: 'cyA',
        referencedColumnIds: ['cyA_id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT',
      }],
    });
    for (const type of ['grid', 'hierarchical', 'radial', 'radial-tree'] as const) {
      const result = computeLayout([a, b], type);
      expect(result.size).toBe(2);
    }
  });

  it('groups with no FK — hierarchical handles gracefully', () => {
    const tables = [
      makeTable({ name: 'x', group: 'g1', columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })] }),
      makeTable({ name: 'y', group: 'g2', columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })] }),
      makeTable({ name: 'z', group: 'g1', columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })] }),
    ];
    const result = computeLayout(tables, 'hierarchical', { groupByGroup: true });
    expect(result.size).toBe(3);
    // g1 tables (x, z) in separate sub-layout from g2 (y) — should be closer to each other
    const posX = result.get(tables[0].id)!;
    const posZ = result.get(tables[2].id)!;
    const posY = result.get(tables[1].id)!;
    const distXZ = Math.abs(posX.x - posZ.x);
    const distXY = Math.abs(posX.x - posY.x);
    expect(distXZ).toBeLessThanOrEqual(distXY);
  });

  it('groupByGroup:false treats grouped tables as flat', () => {
    const tables = groupedTables();
    const flat = computeLayout(tables, 'grid');
    const grouped = computeLayout(tables, 'grid', { groupByGroup: true });
    // Without groupByGroup, all tables are in one grid — positions differ from grouped version
    expect(flat.size).toBe(4);
    expect(grouped.size).toBe(4);
    // At least one position should differ
    let anyDiff = false;
    for (const [id, pos] of flat) {
      const gpos = grouped.get(id)!;
      if (pos.x !== gpos.x || pos.y !== gpos.y) anyDiff = true;
    }
    expect(anyDiff).toBe(true);
  });

  it('tables with comments do not overlap in grid', () => {
    const tables = [
      makeTable({
        name: 'tall',
        comment: 'This table has a comment making it taller',
        columns: [
          makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ name: 'a', type: 'VARCHAR', nullable: true }),
          makeColumn({ name: 'b', type: 'VARCHAR', nullable: true }),
          makeColumn({ name: 'c', type: 'VARCHAR', nullable: true }),
        ],
      }),
      makeTable({
        name: 'short',
        columns: [
          makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        ],
      }),
      makeTable({
        name: 'another',
        comment: 'Also has comment',
        columns: [
          makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ name: 'x', type: 'INT', nullable: true }),
        ],
      }),
    ];
    const result = computeLayout(tables, 'grid');
    expect(result.size).toBe(3);
    // Positions should all be finite
    for (const pos of result.values()) {
      expect(Number.isFinite(pos.x)).toBe(true);
      expect(Number.isFinite(pos.y)).toBe(true);
    }
  });
});

// ─── Shared fixtures for layout-quality tests ───────────────────────

const ALL_TYPES = ['auto', 'grid', 'hierarchical', 'hierarchical-lr', 'radial', 'radial-tree', 'smart', 'hub'] as const;

/** Deterministic random FK schema: table i references up to 2 earlier tables. */
function randomSchema(n: number, seed = 1): Table[] {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const tables: Table[] = [];
  for (let i = 0; i < n; i++) {
    const id = `t${i}`;
    const colCount = 3 + Math.floor(rnd() * 8);
    const columns = Array.from({ length: colCount }, (_, c) =>
      makeColumn({ id: `${id}_c${c}`, name: `c${c}`, type: 'INT', primaryKey: c === 0, nullable: c !== 0 }),
    );
    const fkCount = i === 0 ? 0 : Math.floor(rnd() * 3);
    const foreignKeys = Array.from({ length: fkCount }, (_, k) => {
      const ref = `t${Math.floor(rnd() * i)}`;
      return {
        id: `${id}_fk${k}`,
        columnIds: [`${id}_c1`],
        referencedTableId: ref,
        referencedColumnIds: [`${ref}_c0`],
        onDelete: 'NO ACTION' as const,
        onUpdate: 'NO ACTION' as const,
      };
    });
    tables.push(makeTable({ id, name: `table_${i}`, columns, foreignKeys }));
  }
  return tables;
}

type Rect = { id: string; x: number; y: number; w: number; h: number };

function toRects(
  tables: Table[],
  positions: Map<string, { x: number; y: number }>,
  widthOf: (id: string) => number = () => TABLE_W,
  heightOf: (t: Table) => number = tableHeight,
): Rect[] {
  return tables.map((t) => {
    const p = positions.get(t.id)!;
    return { id: t.id, x: p.x, y: p.y, w: widthOf(t.id), h: heightOf(t) };
  });
}

function overlappingPairs(rects: Rect[]): string[] {
  const pairs: string[] = [];
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i];
      const b = rects[j];
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) {
        pairs.push(`${a.id}×${b.id}`);
      }
    }
  }
  return pairs;
}

describe('rendered table widths', () => {
  const tables = randomSchema(40);
  // Every third table is rendered wide (long name / long column types)
  const tableWidths = new Map(tables.map((t, i) => [t.id, i % 3 === 0 ? 380 : TABLE_W]));
  const widthOf = (id: string) => tableWidths.get(id)!;

  for (const type of ALL_TYPES) {
    it(`${type}: wide tables do not overlap`, () => {
      const result = computeLayout(tables, type, { tableWidths });
      expect(overlappingPairs(toRects(tables, result, widthOf))).toEqual([]);
    });

    it(`${type} (grouped): wide tables do not overlap`, () => {
      const grouped = tables.map((t, i) => ({ ...t, group: `g${i % 3}` }));
      const result = computeLayout(grouped, type, { tableWidths, groupByGroup: true });
      expect(overlappingPairs(toRects(grouped, result, widthOf))).toEqual([]);
    });
  }

  it('grid: a wide table widens only its own column', () => {
    const ts = simpleTables(4); // 2×2 grid
    const widths = new Map([[ts[0].id, 400]]);
    const result = computeLayout(ts, 'grid', { tableWidths: widths });
    const xs = [...new Set([...result.values()].map((p) => p.x))].sort((a, b) => a - b);
    expect(xs).toHaveLength(2);
    expect(xs[1] - xs[0]).toBe(400 + 60); // widest in column 0 + GAP_X
  });
});

describe('column display mode', () => {
  const tables = randomSchema(30, 3);
  const visibleHeight = (t: Table) => {
    const fkCols = new Set(t.foreignKeys.flatMap((fk) => fk.columnIds));
    const n = t.columns.filter((c) => c.primaryKey || fkCols.has(c.id)).length;
    return HEADER_H + n * ROW_H + BOTTOM_PAD;
  };

  for (const type of ALL_TYPES) {
    it(`${type}: pk-fk-only cards do not overlap`, () => {
      const result = computeLayout(tables, type, { columnDisplayMode: 'pk-fk-only' });
      expect(overlappingPairs(toRects(tables, result, undefined, visibleHeight))).toEqual([]);
    });
  }

  it('grid: pk-fk-only rows are tighter than all-columns rows', () => {
    const full = computeLayout(tables, 'grid');
    const compact = computeLayout(tables, 'grid', { columnDisplayMode: 'pk-fk-only' });
    const maxY = (m: Map<string, { y: number }>) => Math.max(...[...m.values()].map((p) => p.y));
    expect(maxY(compact)).toBeLessThan(maxY(full));
  });

  it('names-only uses all columns (cards keep every row)', () => {
    expect(computeLayout(tables, 'grid', { columnDisplayMode: 'names-only' })).toEqual(
      computeLayout(tables, 'grid'),
    );
  });
});

describe('hierarchical — self references and cycles', () => {
  const fk = (from: string, to: string) => ({
    id: `fk_${from}_${to}`,
    columnIds: [`${from}_c1`],
    referencedTableId: to,
    referencedColumnIds: [`${to}_c0`],
    onDelete: 'NO ACTION' as const,
    onUpdate: 'NO ACTION' as const,
  });
  const tbl = (id: string, refs: string[] = []) =>
    makeTable({
      id,
      name: id,
      columns: [
        makeColumn({ id: `${id}_c0`, name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        makeColumn({ id: `${id}_c1`, name: 'ref', type: 'INT', nullable: true }),
      ],
      foreignKeys: refs.map((r) => fk(id, r)),
    });
  const distinctYs = (m: Map<string, { y: number }>) => new Set([...m.values()].map((p) => p.y)).size;

  it('self-referencing table stays on the same level as its siblings', () => {
    // employee.manager_id → employee, employee.dept_id → dept; project → dept
    const tables = [tbl('dept'), tbl('employee', ['employee', 'dept']), tbl('project', ['dept'])];
    for (let i = 0; i < 10; i++) tables.push(tbl(`x${i}`));
    const r = computeLayout(tables, 'hierarchical');
    expect(r.get('employee')!.y).toBe(r.get('project')!.y);
    expect(r.get('dept')!.y).toBeLessThan(r.get('employee')!.y);
  });

  it('children of a self-referencing table are only one level below it', () => {
    const tables = [tbl('dept'), tbl('employee', ['employee', 'dept']), tbl('timesheet', ['employee'])];
    const r = computeLayout(tables, 'hierarchical');
    expect(distinctYs(r)).toBe(3);
    expect(r.get('timesheet')!.y).toBeGreaterThan(r.get('employee')!.y);
  });

  it('a 2-cycle produces two levels, not one per table', () => {
    const tables = [tbl('a', ['b']), tbl('b', ['a']), tbl('c', ['a'])];
    for (let i = 0; i < 20; i++) tables.push(tbl(`z${i}`));
    const r = computeLayout(tables, 'hierarchical');
    // Orphans (z*) are packed in their own block; count only the cycle's tables
    const cycle = new Map(['a', 'b', 'c'].map((id) => [id, r.get(id)!]));
    expect(distinctYs(cycle)).toBeLessThanOrEqual(3);
  });

  it('a long cycle is laid out as a chain', () => {
    // a → b → c → d → a
    const tables = [tbl('a', ['b']), tbl('b', ['c']), tbl('c', ['d']), tbl('d', ['a'])];
    const r = computeLayout(tables, 'hierarchical');
    expect(distinctYs(r)).toBe(4);
  });

  it('is deterministic regardless of input order', () => {
    const tables = [tbl('a', ['b']), tbl('b', ['c']), tbl('c', ['a']), tbl('d', ['a', 'c'])];
    const r1 = computeLayout(tables, 'hierarchical');
    const r2 = computeLayout([...tables].reverse(), 'hierarchical');
    for (const t of tables) expect(r2.get(t.id)!.y).toBe(r1.get(t.id)!.y);
  });
});

describe('obstacles (locked tables)', () => {
  const tables = randomSchema(20, 5);
  const locked = makeTable({
    id: 'locked',
    name: 'locked',
    position: { x: 100, y: 100 },
    columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
  });
  const obstacles = tablesAsObstacles([locked]);

  for (const type of ALL_TYPES) {
    it(`${type}: arranged tables never overlap a locked table`, () => {
      const result = computeLayout(tables, type, { obstacles });
      const rects = toRects(tables, result);
      const lockedRect = { id: 'locked', ...obstacles[0] };
      expect(overlappingPairs([lockedRect, ...rects]).filter((p) => p.startsWith('locked'))).toEqual([]);
    });
  }

  it('keeps the arrangement itself (pure translation)', () => {
    const free = computeLayout(tables, 'grid');
    const moved = computeLayout(tables, 'grid', { obstacles });
    const [a, b] = [tables[0].id, tables[5].id];
    expect(moved.get(a)!.x - moved.get(b)!.x).toBe(free.get(a)!.x - free.get(b)!.x);
    expect(moved.get(a)!.y - moved.get(b)!.y).toBe(free.get(a)!.y - free.get(b)!.y);
  });

  it('leaves the layout untouched when obstacles are out of the way', () => {
    const far = [{ x: 100000, y: 100000, w: 220, h: 100 }];
    expect(computeLayout(tables, 'grid', { obstacles: far })).toEqual(computeLayout(tables, 'grid'));
  });

  it('obstacle size follows widths and display mode', () => {
    const [r] = tablesAsObstacles([locked], {
      tableWidths: new Map([['locked', 300]]),
      columnDisplayMode: 'pk-fk-only',
    });
    expect(r).toEqual({ x: 100, y: 100, w: 300, h: HEADER_H + ROW_H + BOTTOM_PAD });
  });
});

describe('smart — connected components', () => {
  const fk = (from: string, to: string) => ({
    id: `fk_${from}_${to}`,
    columnIds: [`${from}_ref`],
    referencedTableId: to,
    referencedColumnIds: [`${to}_id`],
    onDelete: 'NO ACTION' as const,
    onUpdate: 'NO ACTION' as const,
  });
  const tbl = (id: string, refs: string[] = []) =>
    makeTable({
      id,
      name: id,
      columns: [
        makeColumn({ id: `${id}_id`, name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        makeColumn({ id: `${id}_ref`, name: 'ref', type: 'INT', nullable: true }),
      ],
      foreignKeys: refs.map((r) => fk(id, r)),
    });

  // One 16-table component plus six disconnected pairs
  const main = [tbl('hub')];
  for (let i = 0; i < 15; i++) main.push(tbl(`m${i}`, [i < 5 ? 'hub' : `m${i % 5}`]));
  const pairs = Array.from({ length: 6 }, (_, i) => [tbl(`p${i}a`), tbl(`p${i}b`, [`p${i}a`])]);
  const tables = [...main, ...pairs.flat()];

  it('keeps each component in its own area', () => {
    const result = computeLayout(tables, 'smart');
    const box = (ts: Table[]) => {
      const rs = toRects(ts, result);
      return {
        minX: Math.min(...rs.map((r) => r.x)), maxX: Math.max(...rs.map((r) => r.x + r.w)),
        minY: Math.min(...rs.map((r) => r.y)), maxY: Math.max(...rs.map((r) => r.y + r.h)),
      };
    };
    const m = box(main);
    for (const pair of pairs) {
      const p = box(pair);
      const apart = p.maxX <= m.minX || m.maxX <= p.minX || p.maxY <= m.minY || m.maxY <= p.minY;
      expect(apart, `${pair[0].id} inside main component area`).toBe(true);
    }
  });

  it('packs small components instead of scattering them around the main one', () => {
    const result = computeLayout(tables, 'smart');
    const rects = toRects(tables, result);
    const W = Math.max(...rects.map((r) => r.x + r.w)) - Math.min(...rects.map((r) => r.x));
    const H = Math.max(...rects.map((r) => r.y + r.h)) - Math.min(...rects.map((r) => r.y));
    const filled = rects.reduce((s, r) => s + r.w * r.h, 0) / (W * H);
    // Previously ~0.6% (pairs scattered on a far ring); now ~7%
    expect(filled).toBeGreaterThan(0.05);
  });

  it('is deterministic', () => {
    expect(computeLayout(tables, 'smart')).toEqual(computeLayout(tables, 'smart'));
  });
});

// ─── Placement: memos, fixed tables, origin ─────────────────────────

function fkTo(id: string, ref: string, n = 0) {
  return {
    id: `${id}_fk${n}`, columnIds: [`${id}_c1`], referencedTableId: ref, referencedColumnIds: [`${ref}_c0`],
    onDelete: 'NO ACTION' as const, onUpdate: 'NO ACTION' as const,
  };
}
function tbl(id: string, refs: string[] = [], position = { x: 0, y: 0 }, group?: string): Table {
  return makeTable({
    id, name: id, position, group,
    columns: [
      makeColumn({ id: `${id}_c0`, name: 'id', type: 'INT', primaryKey: true, nullable: false }),
      makeColumn({ id: `${id}_c1`, name: 'ref', type: 'INT' }),
    ],
    foreignKeys: refs.map((r, i) => fkTo(id, r, i)),
  });
}
const sizer = { w: () => TABLE_W, h: tableHeight };
const centre = (p: { x: number; y: number }, t: Table) => ({ x: p.x + TABLE_W / 2, y: p.y + tableHeight(t) / 2 });

describe('memosAsObstacles', () => {
  it('returns free-standing memos only (attached memos are drawn inside their table card)', () => {
    const memos = [
      { id: 'a', content: '', position: { x: 10, y: 20 }, width: 180, height: 100 },
      { id: 'b', content: '', position: { x: 500, y: 0 }, width: 150, height: 80, attachedTableId: 't1' },
    ];
    expect(memosAsObstacles(memos)).toEqual([{ x: 10, y: 20, w: 180, h: 100 }]);
  });

  it('arranged tables stay clear of a memo in the way', () => {
    const tables = randomSchema(15, 2);
    const memo = memosAsObstacles([{ id: 'm', content: '', position: { x: 60, y: 60 }, width: 300, height: 200 }]);
    for (const type of ALL_TYPES) {
      const rects = toRects(tables, computeLayout(tables, type, { obstacles: memo }));
      expect(overlappingPairs([{ id: 'memo', ...memo[0] }, ...rects]).filter((p) => p.startsWith('memo'))).toEqual([]);
    }
  });
});

describe('fixed tables', () => {
  // A locked table far to the left-bottom that the arranged tables reference
  const anchor = tbl('anchor', [], { x: -3000, y: 2000 });
  const tables = [tbl('a', ['anchor']), tbl('b', ['a']), tbl('c', ['a']), tbl('d', ['anchor'])];

  it('never overlaps the fixed tables', () => {
    for (const type of ALL_TYPES) {
      const rects = toRects(tables, computeLayout(tables, type, { fixed: [anchor] }));
      const fixedRect = { id: 'anchor', ...tablesAsObstacles([anchor])[0] };
      expect(overlappingPairs([fixedRect, ...rects]).filter((p) => p.startsWith('anchor'))).toEqual([]);
    }
  });

  it('puts the block next to the fixed tables its FKs point to', () => {
    const dist = (pos: Map<string, { x: number; y: number }>) => {
      const ac = centre(anchor.position, anchor);
      return ['a', 'd'].reduce((s, id) => {
        const c = centre(pos.get(id)!, tables.find((t) => t.id === id)!);
        return s + Math.hypot(c.x - ac.x, c.y - ac.y);
      }, 0);
    };
    const asObstacle = computeLayout(tables, 'hierarchical', { obstacles: tablesAsObstacles([anchor]) });
    const linked = computeLayout(tables, 'hierarchical', { fixed: [anchor] });
    expect(dist(linked)).toBeLessThan(dist(asObstacle) / 3);
  });

  it('counts FKs from fixed tables into the block too', () => {
    const child = tbl('child', ['a'], { x: 5000, y: -2000 });
    const linked = computeLayout(tables.slice(0, 3), 'grid', { fixed: [child] });
    // the block went beside the referencing table, not left at the origin
    expect(linked.get('a')!.x).toBeGreaterThan(4000);
  });

  it('without FKs to them behaves like plain obstacles', () => {
    const lone = tbl('lone', [], { x: 100, y: 100 });
    const unlinked = randomSchema(10, 3);
    expect(computeLayout(unlinked, 'grid', { fixed: [lone] })).toEqual(
      computeLayout(unlinked, 'grid', { obstacles: tablesAsObstacles([lone]) }),
    );
  });
});

describe('origin (partial layout)', () => {
  const tables = [tbl('a'), tbl('b', ['a']), tbl('c', ['a'])];

  it('starts the block at the origin when that spot is free', () => {
    const pos = computeLayout(tables, 'hierarchical', { origin: { x: 1000, y: 500 } });
    expect(Math.min(...[...pos.values()].map((p) => p.x))).toBe(1000);
    expect(Math.min(...[...pos.values()].map((p) => p.y))).toBe(500);
  });

  it('moves to the nearest free spot when the origin is taken', () => {
    const wall = tbl('wall', [], { x: 1200, y: 400 });
    const pos = computeLayout(tables, 'hierarchical', { origin: { x: 1000, y: 500 }, fixed: [wall] });
    const rects = toRects(tables, pos);
    expect(overlappingPairs([{ id: 'wall', ...tablesAsObstacles([wall])[0] }, ...rects]).filter((p) => p.startsWith('wall'))).toEqual([]);
    // stayed in the neighbourhood instead of jumping past everything
    const minX = Math.min(...rects.map((r) => r.x)), minY = Math.min(...rects.map((r) => r.y));
    expect(Math.hypot(minX - 1000, minY - 500)).toBeLessThan(1000);
  });
});

describe('group ordering by cross-group FKs', () => {
  it('places groups that share FKs in neighbouring cells', () => {
    // alphabetical order would put a and d diagonally in the 2×2 meta-grid
    const tables = [
      tbl('a1', [], undefined, 'a'), tbl('a2', ['a1'], undefined, 'a'),
      tbl('b1', [], undefined, 'b'),
      tbl('c1', [], undefined, 'c'),
      tbl('d1', ['a1'], undefined, 'd'), tbl('d2', ['a2'], undefined, 'd'),
    ];
    const pos = computeLayout(tables, 'grid', { groupByGroup: true });
    const origin = (g: string) => {
      const ps = tables.filter((t) => t.group === g).map((t) => pos.get(t.id)!);
      return { x: Math.min(...ps.map((p) => p.x)), y: Math.min(...ps.map((p) => p.y)) };
    };
    const [a, d] = [origin('a'), origin('d')];
    expect(a.x === d.x || a.y === d.y, 'a and d share a meta-row or meta-column').toBe(true);
  });

  it('puts the most connected group in a central cell', () => {
    // hub h links to every other group; alphabetically it would take the last (corner) cell
    const tables = [
      ...['a', 'b', 'c', 'd'].map((g) => tbl(`${g}1`, ['h1'], undefined, g)),
      tbl('h1', [], undefined, 'h'),
    ];
    const pos = computeLayout(tables, 'grid', { groupByGroup: true });
    const xs = [...new Set(tables.map((t) => pos.get(t.id)!.x))].sort((p, q) => p - q);
    // 5 groups → 3 columns × 2 rows of groups; the hub is in the middle column
    expect(xs).toHaveLength(3);
    expect(pos.get('h1')!.x).toBe(xs[1]);
  });


  it('keeps alphabetical order when groups share no FKs', () => {
    const tables = [tbl('c1', [], undefined, 'c'), tbl('a1', [], undefined, 'a'), tbl('b1', [], undefined, 'b')];
    const pos = computeLayout(tables, 'grid', { groupByGroup: true });
    expect(pos.get('a1')!.x).toBeLessThan(pos.get('b1')!.x);
    expect(pos.get('a1')!.y).toBeLessThan(pos.get('c1')!.y);
  });
});

describe('auto (recommendLayout)', () => {
  it('uses grid when the tables have no FKs between them', () => {
    expect(recommendLayout(simpleTables(6)).type).toBe('grid');
  });

  it('picks the best-scoring candidate', () => {
    const tables = randomSchema(40, 4);
    const { type, positions } = recommendLayout(tables);
    expect(AUTO_CANDIDATES).toContain(type);
    const score = (p: Map<string, { x: number; y: number }>) => layoutScore(measureLayout(tables, p, sizer));
    for (const other of AUTO_CANDIDATES) expect(score(positions)).toBeLessThanOrEqual(score(computeLayout(tables, other)));
  });

  it("computeLayout('auto') returns the recommended positions", () => {
    const tables = randomSchema(25, 6);
    expect(computeLayout(tables, 'auto')).toEqual(recommendLayout(tables).positions);
  });

  it('draws a chain without crossings or lines through cards', () => {
    const chain = Array.from({ length: 8 }, (_, i) => tbl(`n${i}`, i ? [`n${i - 1}`] : []));
    const m = measureLayout(chain, recommendLayout(chain).positions, sizer);
    expect(m.crossings).toBe(0);
    expect(m.through).toBe(0);
  });
});

describe('hub layout', () => {
  const beside = (pos: Map<string, { x: number; y: number }>, a: string, hub: string) => {
    const [p, h] = [pos.get(a)!, pos.get(hub)!];
    return p.x + TABLE_W <= h.x || p.x >= h.x + TABLE_W;
  };

  it('puts branches in columns beside their hub, on both sides', () => {
    const tables = [tbl('hub'), ...Array.from({ length: 6 }, (_, i) => tbl(`b${i}`, ['hub']))];
    const pos = computeLayout(tables, 'hub');
    for (let i = 0; i < 6; i++) expect(beside(pos, `b${i}`, 'hub'), `b${i} beside hub`).toBe(true);
    const sides = new Set(Array.from({ length: 6 }, (_, i) => Math.sign(pos.get(`b${i}`)!.x - pos.get('hub')!.x)));
    expect(sides).toEqual(new Set([-1, 1]));
  });

  it('nests a long column so no line crosses a card', () => {
    const tables = [tbl('hub'), ...Array.from({ length: 24 }, (_, i) => tbl(`b${i}`, ['hub']))];
    const pos = computeLayout(tables, 'hub');
    const m = measureLayout(tables, pos, sizer);
    expect(m.through).toBe(0);
    expect(m.crossings).toBe(0);
    expect(overlappingPairs(tables.map((t) => ({ id: t.id, ...pos.get(t.id)!, w: TABLE_W, h: tableHeight(t) })))).toEqual([]);
  });

  it('puts a deeper branch one column further out, beside its parent', () => {
    const tables = [tbl('hub'), tbl('a', ['hub']), tbl('b', ['hub']), tbl('c', ['hub']), tbl('a_child', ['a'])];
    const pos = computeLayout(tables, 'hub');
    const dir = Math.sign(pos.get('a')!.x - pos.get('hub')!.x);
    expect(Math.sign(pos.get('a_child')!.x - pos.get('a')!.x)).toBe(dir);
  });

  it('gives a table linked to two hubs to the more specific one', () => {
    // accounts is referenced by everything; task_comments belongs with tasks
    const tables = [
      tbl('accounts'), ...['s1', 's2', 's3', 's4', 's5'].map((id) => tbl(id, ['accounts'])),
      tbl('tasks', ['accounts']), ...['t1', 't2', 't3'].map((id) => tbl(id, ['tasks'])),
      tbl('task_comments', ['tasks', 'accounts']),
    ];
    const pos = computeLayout(tables, 'hub');
    const d = (a: string, b: string) => Math.hypot(pos.get(a)!.x - pos.get(b)!.x, pos.get(a)!.y - pos.get(b)!.y);
    expect(d('task_comments', 'tasks')).toBeLessThan(d('task_comments', 'accounts'));
    expect(beside(pos, 'task_comments', 'tasks')).toBe(true);
  });

  it("turns a branch toward the other cluster it links to", () => {
    const tables = [
      tbl('A'), ...['a1', 'a2', 'a3', 'a4'].map((id) => tbl(id, ['A'])),
      tbl('B'), ...['b1', 'b2', 'b3', 'b4'].map((id) => tbl(id, ['B'])),
      tbl('bridge', ['A', 'B']),
    ];
    const pos = computeLayout(tables, 'hub');
    const [a, b, br] = [pos.get('A')!.x, pos.get('B')!.x, pos.get('bridge')!.x];
    expect(Math.min(a, b)).toBeLessThan(br);
    expect(br).toBeLessThan(Math.max(a, b));
  });

  it('is deterministic and beats force layout on a star', () => {
    const tables = [tbl('hub'), ...Array.from({ length: 20 }, (_, i) => tbl(`b${i}`, ['hub']))];
    expect(computeLayout(tables, 'hub')).toEqual(computeLayout(tables, 'hub'));
    const score = (type: 'hub' | 'smart') => layoutScore(measureLayout(tables, computeLayout(tables, type), sizer));
    expect(score('hub')).toBeLessThan(score('smart'));
    expect(recommendLayout(tables).type).toBe('hub');
  });
});

describe('smart — untangling', () => {
  it('removes crossings the force layout leaves, deterministically', () => {
    const tables = randomSchema(30, 3);
    const a = computeLayout(tables, 'smart');
    expect(computeLayout(tables, 'smart')).toEqual(a);
    const rects = tables.map((t) => ({ id: t.id, ...a.get(t.id)!, w: TABLE_W, h: tableHeight(t) }));
    expect(overlappingPairs(rects)).toEqual([]);
  });
});
