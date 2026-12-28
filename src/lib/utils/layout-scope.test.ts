import { describe, it, expect } from 'vitest';
import { scopedLayoutOptions } from './layout-scope';
import { computeLayout } from './auto-layout';
import { makeColumn, makeTable } from './test-helpers';
import type { Memo, Table } from '#lib/types/erd.ts';
import { TABLE_W, HEADER_H, ROW_H, BOTTOM_PAD } from '#lib/constants/layout.ts';

function t(id: string, schema: string, position: { x: number; y: number }, refs: string[] = []): Table {
  return makeTable({
    id, name: id, schema, position,
    columns: [makeColumn({ id: `${id}_c0`, name: 'id', type: 'INT', primaryKey: true }), makeColumn({ id: `${id}_c1`, name: 'r', type: 'INT' })],
    foreignKeys: refs.map((r, i) => ({ id: `${id}${i}`, columnIds: [`${id}_c1`], referencedTableId: r, referencedColumnIds: [`${r}_c0`], onDelete: 'NO ACTION' as const, onUpdate: 'NO ACTION' as const })),
  });
}
const h = HEADER_H + 2 * ROW_H + BOTTOM_PAD;
const overlap = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  a.x < b.x + TABLE_W && b.x < a.x + TABLE_W && a.y < b.y + h && b.y < a.y + h;

// sales sits at the canvas origin, hr further down
const tables = [
  t('customers', 'sales', { x: 40, y: 40 }), t('orders', 'sales', { x: 340, y: 40 }, ['customers', 'employees']),
  t('employees', 'hr', { x: 40, y: 700 }, ['departments']), t('departments', 'hr', { x: 340, y: 700 }), t('salaries', 'hr', { x: 640, y: 700 }, ['employees']),
];
const memos: Memo[] = [{ id: 'm', content: '', position: { x: 2000, y: 2000 }, width: 200, height: 100, schema: 'sales' }];

describe('scopedLayoutOptions', () => {
  it('in a schema tab, other schemas are obstacles and the block stays where the schema was', () => {
    const hr = tables.filter((x) => x.schema === 'hr');
    const pos = computeLayout(hr, 'hierarchical-lr', scopedLayoutOptions({ tables, memos }, 'hr', hr));
    for (const s of tables.filter((x) => x.schema === 'sales')) {
      for (const id of pos.keys()) expect(overlap(pos.get(id)!, s.position), `${id} overlaps ${s.id}`).toBe(false);
    }
    expect(Math.min(...[...pos.values()].map((p) => p.y))).toBe(700);
  });

  it('in a tab, memos of other schemas count as obstacles too', () => {
    const opts = scopedLayoutOptions({ tables, memos }, 'hr', tables.filter((x) => x.schema === 'hr'));
    expect(opts.obstacles).toContainEqual({ x: 2000, y: 2000, w: 200, h: 100 });
  });

  it('the (all) view arranges from the origin with nothing hidden', () => {
    const opts = scopedLayoutOptions({ tables, memos }, '(all)', tables);
    expect(opts.origin).toBeUndefined();
    expect(opts.fixed).toEqual([]);
    expect(opts.obstacles).toEqual([{ x: 2000, y: 2000, w: 200, h: 100 }]);
  });

  it('a partial layout keeps the selection in place and the rest of the view fixed', () => {
    const sel = [tables[2], tables[4]];
    const opts = scopedLayoutOptions({ tables, memos }, '(all)', sel, { partial: true });
    expect(opts.origin).toEqual({ x: 40, y: 700 });
    expect(opts.fixed!.map((x) => x.id)).toEqual(['customers', 'orders', 'departments']);
  });
});
