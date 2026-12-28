import { describe, it, expect } from 'vitest';
import { measureLayout, layoutScore, fkPairs } from './layout-score';
import { makeColumn, makeTable } from './test-helpers';
import type { Table } from '#lib/types/erd.ts';

const sz = { w: () => 100, h: () => 60 };
function t(id: string, refs: string[] = []): Table {
  return makeTable({
    id, name: id,
    columns: [makeColumn({ id: `${id}_c0`, name: 'id', type: 'INT', primaryKey: true }), makeColumn({ id: `${id}_c1`, name: 'r', type: 'INT' })],
    foreignKeys: refs.map((r, i) => ({ id: `${id}${i}`, columnIds: [`${id}_c1`], referencedTableId: r, referencedColumnIds: [`${r}_c0`], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' })),
  });
}
const at = (entries: [string, number, number][]) => new Map(entries.map(([id, x, y]) => [id, { x, y }]));

describe('fkPairs', () => {
  it('drops self references and duplicate pairs', () => {
    expect(fkPairs([t('a', ['a', 'b']), t('b', ['a'])])).toEqual([['a', 'b']]);
  });
});

describe('measureLayout', () => {
  it('counts crossing FK lines', () => {
    // a→d and b→c form an X between two columns of tables
    const tables = [t('a', ['d']), t('b', ['c']), t('c'), t('d')];
    const m = measureLayout(tables, at([['a', 0, 0], ['b', 0, 400], ['c', 600, 50], ['d', 800, 450]]), sz);
    expect(m.edges).toBe(2);
    expect(m.crossings).toBe(1);
  });

  it('parallel lines do not cross', () => {
    const tables = [t('a', ['c']), t('b', ['d']), t('c'), t('d')];
    const m = measureLayout(tables, at([['a', 0, 0], ['b', 0, 400], ['c', 600, 0], ['d', 600, 400]]), sz);
    expect(m.crossings).toBe(0);
  });

  it('counts a line passing through a third table', () => {
    const tables = [t('a', ['c']), t('b'), t('c')];
    const m = measureLayout(tables, at([['a', 0, 0], ['b', 300, 0], ['c', 600, 0]]), sz);
    expect(m.through).toBe(1);
  });

  it('reports the bounding box', () => {
    const m = measureLayout([t('a'), t('b')], at([['a', 0, 0], ['b', 500, 300]]), sz);
    expect([m.width, m.height]).toEqual([600, 360]);
  });
});

describe('layoutScore', () => {
  const base = { edges: 4, crossings: 2, through: 1, edgeLength: 0, width: 1000, height: 1000 };
  it('weighs lines through tables above crossings', () => {
    expect(layoutScore({ ...base, through: 2, crossings: 0 })).toBeGreaterThan(layoutScore({ ...base, through: 0, crossings: 3 }));
  });
  it('penalises lopsided canvases', () => {
    expect(layoutScore({ ...base, width: 10000, height: 1000 })).toBeGreaterThan(layoutScore(base));
  });
});
