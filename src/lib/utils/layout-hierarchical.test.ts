import { describe, it, expect } from 'vitest';
import { hierarchicalLayout } from './layout-hierarchical';
import { makeColumn, makeTable } from './test-helpers';
import type { Table } from '#lib/types/erd.ts';
import type { TableSizer } from './layout-shared';
import { TABLE_W, HEADER_H, ROW_H, BOTTOM_PAD } from '#lib/constants/layout.ts';

const sz: TableSizer = {
  w: () => TABLE_W,
  h: (t) => HEADER_H + t.columns.length * ROW_H + BOTTOM_PAD,
};

/** Table `id` with an FK to each id in `refs`. */
function tbl(id: string, refs: string[] = []): Table {
  return makeTable({
    id,
    name: id,
    columns: [
      makeColumn({ id: `${id}_pk`, name: 'id', type: 'INT', primaryKey: true, nullable: false }),
      ...refs.map((r) => makeColumn({ id: `${id}_${r}`, name: `${r}_id`, type: 'INT', nullable: true })),
    ],
    foreignKeys: refs.map((r) => ({
      id: `fk_${id}_${r}`,
      columnIds: [`${id}_${r}`],
      referencedTableId: r,
      referencedColumnIds: [`${r}_pk`],
      onDelete: 'NO ACTION' as const,
      onUpdate: 'NO ACTION' as const,
    })),
  });
}

function layout(tables: Table[], dir: 'TB' | 'LR' = 'TB') {
  const { positions } = hierarchicalLayout(tables, sz, dir);
  const byId = new Map(tables.map((t) => [t.id, t]));
  const rect = (id: string) => {
    const p = positions.get(id)!;
    return { x: p.x, y: p.y, w: TABLE_W, h: sz.h(byId.get(id)!) };
  };
  const cx = (id: string) => rect(id).x + TABLE_W / 2;
  return { positions, rect, cx, y: (id: string) => positions.get(id)!.y, x: (id: string) => positions.get(id)!.x };
}

function bbox(rects: Array<{ x: number; y: number; w: number; h: number }>) {
  return {
    minX: Math.min(...rects.map((r) => r.x)),
    minY: Math.min(...rects.map((r) => r.y)),
    maxX: Math.max(...rects.map((r) => r.x + r.w)),
    maxY: Math.max(...rects.map((r) => r.y + r.h)),
  };
}

function disjoint(a: ReturnType<typeof bbox>, b: ReturnType<typeof bbox>) {
  return a.maxX <= b.minX || b.maxX <= a.minX || a.maxY <= b.minY || b.maxY <= a.minY;
}

describe('hierarchicalLayout — layering', () => {
  it('referenced tables are above the tables that reference them', () => {
    const l = layout([tbl('a'), tbl('b', ['a']), tbl('c', ['b']), tbl('d', ['a', 'c'])]);
    expect(l.y('a')).toBeLessThan(l.y('b'));
    expect(l.y('b')).toBeLessThan(l.y('c'));
    expect(l.y('c')).toBeLessThan(l.y('d'));
  });

  it('a lookup table used only by a deep table sits right above it, not at the top', () => {
    // chain a ← b ← c ← d, and status is referenced only by d
    const l = layout([tbl('a'), tbl('b', ['a']), tbl('c', ['b']), tbl('status'), tbl('d', ['c', 'status'])]);
    expect(l.y('status')).toBe(l.y('c'));
    expect(l.y('status')).toBeGreaterThan(l.y('a'));
  });
});

describe('hierarchicalLayout — structure', () => {
  it('tables without any FK are packed in their own block, apart from the graph', () => {
    const connected = [tbl('a'), tbl('b', ['a']), tbl('c', ['a'])];
    const orphans = [tbl('o1'), tbl('o2'), tbl('o3'), tbl('o4')];
    const l = layout([...connected, ...orphans]);
    const g = bbox(connected.map((t) => l.rect(t.id)));
    const o = bbox(orphans.map((t) => l.rect(t.id)));
    expect(disjoint(g, o)).toBe(true);
  });

  it('TB: the orphan block sits right of the graph and is no taller than it', () => {
    const connected = [tbl('a'), tbl('b', ['a']), tbl('c', ['b']), tbl('d', ['c'])];
    const orphans = Array.from({ length: 9 }, (_, i) => tbl(`o${i}`));
    const l = layout([...connected, ...orphans]);
    const g = bbox(connected.map((t) => l.rect(t.id)));
    const o = bbox(orphans.map((t) => l.rect(t.id)));
    expect(o.minX).toBeGreaterThanOrEqual(g.maxX);
    expect(o.minY).toBe(g.minY);
    expect(o.maxY - o.minY).toBeLessThanOrEqual(g.maxY - g.minY);
  });

  it('LR: the orphan block sits below the graph and is no wider than it', () => {
    const connected = [tbl('a'), tbl('b', ['a']), tbl('c', ['b']), tbl('d', ['c'])];
    const orphans = Array.from({ length: 5 }, (_, i) => tbl(`o${i}`));
    const l = layout([...connected, ...orphans], 'LR');
    const g = bbox(connected.map((t) => l.rect(t.id)));
    const o = bbox(orphans.map((t) => l.rect(t.id)));
    expect(o.minY).toBeGreaterThanOrEqual(g.maxY);
    expect(o.maxX - o.minX).toBeLessThanOrEqual(g.maxX - g.minX);
  });

  it('only orphans: a plain square-ish grid', () => {
    const l = layout(Array.from({ length: 9 }, (_, i) => tbl(`o${i}`)));
    expect(new Set([...l.positions.values()].map((p) => p.y)).size).toBe(3);
  });

  it('disconnected components get separate, non-overlapping areas', () => {
    const c1 = [tbl('a'), tbl('a1', ['a']), tbl('a2', ['a'])];
    const c2 = [tbl('b'), tbl('b1', ['b']), tbl('b2', ['b1'])];
    const l = layout([...c1, ...c2]);
    expect(disjoint(bbox(c1.map((t) => l.rect(t.id))), bbox(c2.map((t) => l.rect(t.id))))).toBe(true);
  });

  it('a parent is centered over its children', () => {
    const l = layout([tbl('p'), tbl('c1', ['p']), tbl('c2', ['p']), tbl('c3', ['p'])]);
    const mean = (l.cx('c1') + l.cx('c2') + l.cx('c3')) / 3;
    expect(Math.abs(l.cx('p') - mean)).toBeLessThanOrEqual(1);
  });
});

describe('hierarchicalLayout — crossing minimization', () => {
  it('untangles a crossing that name order would create', () => {
    // By name: parents [a, b], children [x, y]; x → b and y → a would cross.
    // `shared` ties both parents into one component.
    const l = layout([tbl('a'), tbl('b'), tbl('x', ['b']), tbl('y', ['a']), tbl('shared', ['a', 'b'])]);
    expect(l.cx('x') < l.cx('y')).toBe(l.cx('b') < l.cx('a'));
  });

  it('keeps each parent’s children on its side', () => {
    const tables = [tbl('top'), tbl('l', ['top']), tbl('r', ['top'])];
    for (let i = 0; i < 4; i++) tables.push(tbl(`r_child${i}`, ['r']), tbl(`l_child${i}`, ['l']));
    const l = layout(tables);
    const leftSide = l.cx('l') < l.cx('r');
    for (let i = 0; i < 4; i++) {
      expect(l.cx(`l_child${i}`) < l.cx(`r_child${i}`)).toBe(leftSide);
    }
  });
});

describe('hierarchicalLayout — wide layers', () => {
  // 4 hubs under users, each with 12 leaves (also referencing users)
  const tables = [tbl('users')];
  for (let h = 0; h < 4; h++) {
    tables.push(tbl(`hub${h}`, ['users']));
    for (let i = 0; i < 12; i++) tables.push(tbl(`h${h}_leaf${String(i).padStart(2, '0')}`, [`hub${h}`, 'users']));
  }

  it('wraps an over-wide layer into several rows', () => {
    const l = layout(tables);
    const leafRows = new Set(tables.filter((t) => t.id.includes('leaf')).map((t) => l.y(t.id)));
    expect(leafRows.size).toBeGreaterThan(1);
    const perRow = new Map<number, number>();
    for (const t of tables) perRow.set(l.y(t.id), (perRow.get(l.y(t.id)) ?? 0) + 1);
    expect(Math.max(...perRow.values())).toBeLessThanOrEqual(Math.ceil(Math.sqrt(tables.length) * 1.5));
  });

  it('keeps each hub’s wrapped leaves together, in the same order as the hubs', () => {
    const l = layout(tables);
    const hubOrder = [0, 1, 2, 3].sort((a, b) => l.cx(`hub${a}`) - l.cx(`hub${b}`));
    const rank = new Map(hubOrder.map((h, i) => [h, i]));
    const leaves = tables.filter((t) => t.id.includes('leaf'));
    for (const y of new Set(leaves.map((t) => l.y(t.id)))) {
      const ranks = leaves
        .filter((t) => l.y(t.id) === y)
        .sort((a, b) => l.cx(a.id) - l.cx(b.id))
        .map((t) => rank.get(Number(t.id[1]))!);
      expect(ranks, `row y=${y}`).toEqual([...ranks].sort((a, b) => a - b));
    }
  });

  it('stays roughly balanced instead of one very wide row', () => {
    const { width, height } = hierarchicalLayout(tables, sz);
    expect(width / height).toBeLessThan(4);
  });
});

describe('hierarchicalLayout — direction LR', () => {
  it('referenced tables are left of the tables that reference them', () => {
    const l = layout([tbl('a'), tbl('b', ['a']), tbl('c', ['b'])], 'LR');
    expect(l.x('a')).toBeLessThan(l.x('b'));
    expect(l.x('b')).toBeLessThan(l.x('c'));
  });

  it('tables do not overlap', () => {
    const tables = [tbl('p'), tbl('q')];
    for (let i = 0; i < 10; i++) tables.push(tbl(`c${i}`, [i % 2 ? 'p' : 'q']));
    tables.push(tbl('link', ['p', 'q']));
    const l = layout(tables, 'LR');
    const rects = tables.map((t) => l.rect(t.id));
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const [a, b] = [rects[i], rects[j]];
        const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        expect(overlap, `${tables[i].id} × ${tables[j].id}`).toBe(false);
      }
    }
  });
});

describe('hierarchicalLayout — robustness', () => {
  it('is deterministic regardless of input order', () => {
    const tables = [tbl('a'), tbl('b', ['a']), tbl('c', ['a', 'b']), tbl('d', ['c']), tbl('e', ['d', 'a']), tbl('o')];
    const p1 = hierarchicalLayout(tables, sz).positions;
    const p2 = hierarchicalLayout([...tables].reverse(), sz).positions;
    for (const t of tables) expect(p2.get(t.id)).toEqual(p1.get(t.id));
  });

  it('lays out 300 tables quickly', () => {
    const tables: Table[] = [];
    for (let i = 0; i < 300; i++) {
      const refs = i === 0 ? [] : [`t${(i * 7) % i}`, `t${(i * 13) % i}`].filter((v, k, a) => a.indexOf(v) === k);
      tables.push(tbl(`t${i}`, refs));
    }
    const t0 = performance.now();
    const { positions } = hierarchicalLayout(tables, sz);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(positions.size).toBe(300);
  });
});

describe('hierarchicalLayout — FK row alignment (LR)', () => {
  const rowCenter = (t: Table, columnId: string) => {
    const i = t.columns.findIndex((c) => c.id === columnId);
    return i < 0 ? undefined : HEADER_H + i * ROW_H + ROW_H / 2;
  };
  const szRows: TableSizer = { ...sz, rowCenter };

  /** Child whose FK column sits `pad` rows below its PK. */
  function childAt(id: string, parent: string, pad: number): Table {
    const t = tbl(id, [parent]);
    const fkCol = t.columns.pop()!;
    for (let i = 0; i < pad; i++) {
      t.columns.push(makeColumn({ id: `${id}_pad${i}`, name: `pad${i}`, type: 'INT', nullable: true }));
    }
    t.columns.push(fkCol);
    return t;
  }

  it('lines up a lone child’s FK row with the parent’s PK row', () => {
    const parent = tbl('parent');
    const child = childAt('child', 'parent', 4);
    const { positions } = hierarchicalLayout([parent, child], szRows, 'LR');
    const parentRow = positions.get('parent')!.y + rowCenter(parent, 'parent_pk')!;
    const childRow = positions.get('child')!.y + rowCenter(child, 'child_parent')!;
    expect(childRow).toBe(parentRow);
  });

  it('without row info (or in TB) it aligns centres instead', () => {
    const parent = tbl('parent');
    const child = childAt('child', 'parent', 4);
    const centreY = (p: Map<string, { y: number }>, t: Table) => p.get(t.id)!.y + sz.h(t) / 2;
    const lr = hierarchicalLayout([parent, child], sz, 'LR').positions;
    expect(centreY(lr, child)).toBe(centreY(lr, parent));
    const tb = hierarchicalLayout([parent, child], szRows, 'TB').positions;
    expect(tb.get('child')!.x).toBe(tb.get('parent')!.x);
  });
});
