import { describe, expect, it } from 'vitest';
import type { Table } from '#lib/types/erd.ts';
import { TABLE_W, HEADER_H, ROW_H, BOTTOM_PAD } from '#lib/constants/layout.ts';
import { untangle } from './layout-untangle';
import { measureLayout } from './layout-score';
import { makeColumn, makeTable } from './test-helpers';

const tbl = (id: string, refs: string[] = []): Table => makeTable({
  id, name: id,
  columns: [
    makeColumn({ id: `${id}_c0`, name: 'id', type: 'INT', primaryKey: true, nullable: false }),
    makeColumn({ id: `${id}_c1`, name: 'ref', type: 'INT' }),
  ],
  foreignKeys: refs.map((r, k) => ({ id: `${id}_fk${k}`, columnIds: [`${id}_c1`], referencedTableId: r, referencedColumnIds: [`${r}_c0`], onDelete: 'NO ACTION' as const, onUpdate: 'NO ACTION' as const })),
});
const sz = { w: () => TABLE_W, h: (t: Table) => HEADER_H + t.columns.length * ROW_H + BOTTOM_PAD };

describe('untangle', () => {
  it('swaps two tables to undo a crossing', () => {
    // a1→a2 and b1→b2 cross as an X; swapping a2 and b2 makes them parallel
    const tables = [tbl('a2'), tbl('b2'), tbl('a1', ['a2']), tbl('b1', ['b2'])];
    const start = new Map([
      ['a1', { x: 0, y: 0 }], ['b1', { x: 0, y: 380 }],
      ['a2', { x: 600, y: 410 }], ['b2', { x: 600, y: 90 }],
    ]);
    expect(measureLayout(tables, start, sz).crossings).toBe(1);
    const out = untangle(tables, start, sz);
    expect(measureLayout(tables, out, sz).crossings).toBe(0);
  });

  it('leaves an uncrossed layout alone', () => {
    const tables = [tbl('a2'), tbl('b2'), tbl('a1', ['a2']), tbl('b1', ['b2'])];
    const start = new Map([
      ['a1', { x: 0, y: 0 }], ['b1', { x: 0, y: 400 }],
      ['a2', { x: 600, y: 0 }], ['b2', { x: 600, y: 400 }],
    ]);
    expect(untangle(tables, start, sz)).toEqual(start);
  });

  it('never moves a table onto another', () => {
    const tables = [tbl('h'), ...Array.from({ length: 8 }, (_, i) => tbl(`l${i}`, ['h']))];
    const start = new Map(tables.map((t, i) => [t.id, { x: (i % 3) * 300, y: Math.floor(i / 3) * 200 }]));
    const out = untangle(tables, start, sz);
    const r = (id: string) => ({ ...out.get(id)!, w: TABLE_W, h: sz.h(tables[0]) });
    for (let i = 0; i < tables.length; i++) for (let j = i + 1; j < tables.length; j++) {
      const [a, b] = [r(tables[i].id), r(tables[j].id)];
      expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false);
    }
  });
});
