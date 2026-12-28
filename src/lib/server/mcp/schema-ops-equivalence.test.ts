/**
 * MCP's schema ops and the editor's store ops must leave the same schema: each MCP
 * mutation is a store op applied to a copy (schema-ops.ts onCopy). These run both
 * on one fixture (self FK, attached memos, domain hierarchy, namespaces, DB objects).
 */
import { describe, it, expect } from 'vitest';
import type { ERDSchema } from '#lib/types/erd.ts';
import * as M from './schema-ops';
import * as T from '#lib/store/ops/table-ops.ts';
import * as C from '#lib/store/ops/column-ops.ts';
import * as F from '#lib/store/ops/fk-ops.ts';
import * as Me from '#lib/store/ops/memo-ops.ts';
import * as D from '#lib/store/ops/domain-ops.ts';
import * as S from '#lib/store/ops/schema-ns-ops.ts';
import * as O from '#lib/store/ops/db-object-ops.ts';

const f = { nullable: true, primaryKey: false, unique: false, autoIncrement: false };
function fixture(): ERDSchema {
  return {
    version: '1', createdAt: 'c', updatedAt: 'u', schemas: ['sales', 'hr'], groupColors: { g1: '#f00' },
    domains: [
      { id: 'd1', name: 'id', type: 'BIGINT', ...f, nullable: false },
      { id: 'd2', name: 'fk', type: 'BIGINT', ...f, parentId: 'd1' },
    ],
    memos: [
      { id: 'm1', content: 'a', position: { x: 1, y: 2 }, width: 100, height: 80, attachedTableId: 'emp' } as any,
      { id: 'm2', content: 'b', position: { x: 5, y: 6 }, width: 100, height: 80 } as any,
    ],
    dbObjects: [{ id: 'o1', category: 'Views', name: 'v1', sql: 'select 1', schema: 'sales' } as any, { id: 'o2', category: 'Procs', name: 'p1', sql: '' } as any],
    dbObjectCategories: ['Views', 'Procs'] as any,
    tables: [
      { id: 'dept', name: 'dept', schema: 'hr', group: 'g1', position: { x: 0, y: 0 }, columns: [
        { id: 'dept_id', name: 'id', type: 'BIGINT', ...f, nullable: false, primaryKey: true, domainId: 'd1' },
        { id: 'dept_name', name: 'name', type: 'VARCHAR', length: 50, ...f },
      ], foreignKeys: [], uniqueKeys: [{ id: 'uk1', columnIds: ['dept_name'] }], indexes: [{ id: 'ix1', columnIds: ['dept_name', 'dept_id'], unique: false }] },
      { id: 'emp', name: 'emp', schema: 'hr', group: 'g1', position: { x: 300, y: 0 }, columns: [
        { id: 'emp_id', name: 'id', type: 'BIGINT', ...f, nullable: false, primaryKey: true },
        { id: 'emp_dept', name: 'dept_id', type: 'BIGINT', ...f, domainId: 'd2' },
        { id: 'emp_mgr', name: 'manager_id', type: 'BIGINT', ...f },
        { id: 'emp_name', name: 'name', type: 'VARCHAR', length: 50, ...f },
      ], foreignKeys: [
        { id: 'fk_dept', columnIds: ['emp_dept'], referencedTableId: 'dept', referencedColumnIds: ['dept_id'], onDelete: 'CASCADE', onUpdate: 'NO ACTION', name: 'fk_e_d' },
        { id: 'fk_mgr', columnIds: ['emp_mgr'], referencedTableId: 'emp', referencedColumnIds: ['emp_id'], onDelete: 'SET NULL', onUpdate: 'NO ACTION' },
      ], uniqueKeys: [{ id: 'uk2', columnIds: ['emp_name', 'emp_dept'] }], indexes: [{ id: 'ix2', columnIds: ['emp_mgr'], unique: false }] },
      { id: 'ord', name: 'orders', schema: 'sales', position: { x: 0, y: 300 }, columns: [
        { id: 'ord_id', name: 'id', type: 'INT', ...f, nullable: false, primaryKey: true },
        { id: 'ord_emp', name: 'emp_id', type: 'BIGINT', ...f },
      ], foreignKeys: [{ id: 'fk_oe', columnIds: ['ord_emp'], referencedTableId: 'emp', referencedColumnIds: ['emp_id'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' }], uniqueKeys: [], indexes: [] },
    ],
  } as ERDSchema;
}
const norm = (s: any) => JSON.parse(JSON.stringify({ ...s, updatedAt: undefined }));
function diff(a: any, b: any, path = ''): string[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return [`${path}: mcp=${JSON.stringify(a)} store=${JSON.stringify(b)}`];
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].flatMap((k) => diff(a[k], b[k], `${path}.${k}`));
}
describe('MCP schema ops = store ops', () => {
  const cmp = (name: string, mcp: (s: ERDSchema) => any, store: (s: ERDSchema) => void) => it(name, () => {
    const input = fixture();
    const m = mcp(input); const ms = m && 'schema' in m && !('tables' in m) ? m.schema : m;
    const s = fixture(); store(s);
    expect(ms, 'MCP returned null').toBeTruthy();
    expect(diff(norm(ms), norm(s))).toEqual([]);
    // MCP leaves its input alone
    expect(input).toEqual(fixture());
  });
  cmp('deleteTable emp', (s) => M.deleteTable(s, 'emp'), (s) => T.deleteTableOp(s, 'emp'));
  cmp('deleteTables', (s) => M.deleteTables(s, ['emp', 'ord']), (s) => T.deleteTablesOp(s, ['emp', 'ord']));
  cmp('deleteColumn emp_id (self FK target)', (s) => M.deleteColumn(s, 'emp', 'emp_id'), (s) => C.deleteColumnOp(s, 'emp', 'emp_id'));
  cmp('deleteColumn dept_name', (s) => M.deleteColumn(s, 'dept', 'dept_name'), (s) => C.deleteColumnOp(s, 'dept', 'dept_name'));
  cmp('updateColumn', (s) => M.updateColumn(s, 'emp', 'emp_name', { length: 80, nullable: false }), (s) => C.updateColumnOp(s, 'emp', 'emp_name', { length: 80, nullable: false }));
  cmp('updateColumn rename', (s) => M.updateColumn(s, 'emp', 'emp_name', { name: 'full_name' }), (s) => C.updateColumnOp(s, 'emp', 'emp_name', { name: 'full_name' }));
  cmp('deleteForeignKey', (s) => M.deleteForeignKey(s, 'emp', 'fk_dept'), (s) => F.deleteForeignKeyOp(s, 'emp', 'fk_dept'));
  cmp('updateForeignKey', (s) => M.updateForeignKey(s, 'emp', 'fk_dept', { onDelete: 'RESTRICT' } as any), (s) => F.updateForeignKeyOp(s, 'emp', 'fk_dept', ['emp_dept'], 'dept', ['dept_id'], 'RESTRICT', 'NO ACTION'));
  cmp('deleteUniqueKey', (s) => M.deleteUniqueKey(s, 'emp', 'uk2'), (s) => F.deleteUniqueKeyOp(s, 'emp', 'uk2'));
  cmp('deleteIndex', (s) => M.deleteIndex(s, 'emp', 'ix2'), (s) => F.deleteIndexOp(s, 'emp', 'ix2'));
  cmp('deleteMemo', (s) => M.deleteMemo(s, 'm1'), (s) => Me.deleteMemoOp(s, 'm1'));
  cmp('updateMemo', (s) => M.updateMemo(s, 'm2', { content: 'z', color: 'blue' }), (s) => Me.updateMemoOp(s, 'm2', { content: 'z', color: 'blue' } as any));
  cmp('attachMemo', (s) => M.attachMemo(s, 'm2', 'dept'), (s) => Me.attachMemoOp(s, 'm2', 'dept'));
  cmp('detachMemo', (s) => M.detachMemo(s, 'm1'), (s) => { Me.detachMemoOp(s, 'm1'); });
  cmp('updateDomain', (s) => M.updateDomain(s, 'd1', { type: 'INT' }), (s) => D.updateDomainOp(s, 'd1', { type: 'INT' }));
  cmp('deleteDomain d1', (s) => M.deleteDomain(s, 'd1'), (s) => D.deleteDomainOp(s, 'd1'));
  cmp('renameSchema', (s) => M.renameSchema(s, 'hr', 'people'), (s) => { S.renameSchemaOp(s, 'hr', 'people'); });
  cmp('deleteSchemaNamespace', (s) => M.deleteSchemaNamespace(s, 'hr'), (s) => S.deleteSchemaOp(s, 'hr'));
  cmp('moveColumn', (s) => M.moveColumn(s, 'emp', 'emp_name', 0), (s) => { C.moveColumnToIndexOp(s, 'emp', 'emp_name', 0); });
  cmp('updateDbObject', (s) => M.updateDbObject(s, 'o1', { name: 'v2', category: 'Procs' }), (s) => { O.updateDbObjectOp(s, 'o1', { name: 'v2', category: 'Procs' }); });
  cmp('deleteDbObject', (s) => M.deleteDbObject(s, 'o1'), (s) => { O.deleteDbObjectOp(s, 'o1'); });
  cmp('addDbObjectCategory', (s) => M.addDbObjectCategory(s, 'Triggers'), (s) => { O.addDbObjectCategoryOp(s, 'Triggers'); });
  cmp('deleteDbObjectCategory', (s) => M.deleteDbObjectCategory(s, 'Views'), (s) => { O.deleteDbObjectCategoryOp(s, 'Views'); });
  cmp('renameDbObjectCategory', (s) => M.renameDbObjectCategory(s, 'Views', 'V'), (s) => { O.renameDbObjectCategoryOp(s, 'Views', 'V'); });
  cmp('addSchemaNamespace', (s) => M.addSchemaNamespace(s, 'x'), (s) => { S.addSchemaOp(s, 'x'); });
});

describe('what had drifted apart, now one behavior', () => {
  it('deleteColumn removes a self FK that points at the deleted column', () => {
    const r = M.deleteColumn(fixture(), 'emp', 'emp_id');
    expect(r.tables.find((t) => t.id === 'emp')!.foreignKeys.map((f) => f.id)).toEqual(['fk_dept']);
  });

  it('detachMemo puts the memo just above its table', () => {
    const r = M.detachMemo(fixture(), 'm1');
    expect(r.memos[0]).toMatchObject({ position: { x: 300, y: -92 } });
    expect(r.memos[0].attachedTableId).toBeUndefined();
  });

  it('deleteDomain re-applies what the children now inherit to their columns', () => {
    const s = fixture();
    s.domains[1] = { id: 'd2', name: 'fk', parentId: 'd1' } as never; // inherits BIGINT NOT NULL from d1
    s.domains[0].scale = 4;
    const col = (x: ERDSchema) => x.tables.find((t) => t.id === 'emp')!.columns.find((c) => c.id === 'emp_dept')!;
    const r = M.deleteDomain(s, 'd1');
    expect(r.domains.find((d) => d.id === 'd2')!.parentId).toBeUndefined();
    expect(col(r).domainId).toBe('d2');
    const store = fixture(); store.domains[1] = s.domains[1]; store.domains[0].scale = 4; D.deleteDomainOp(store, 'd1');
    expect(col(r)).toEqual(col(store));
  });

  it('duplicateTable: +30 offset, no lock, same as the canvas', () => {
    const s = fixture();
    s.tables[0].locked = true;
    const r = M.duplicateTable(s, 'dept')!;
    const copy = r.schema.tables.find((t) => t.id === r.newTableId)!;
    expect(copy).toMatchObject({ name: 'dept_copy', position: { x: 30, y: 30 }, schema: 'hr', group: 'g1' });
    expect(copy.locked).toBeUndefined();
  });

  it('updateDbObject into a new category lists the category (both sides)', () => {
    expect(M.updateDbObject(fixture(), 'o1', { category: 'Triggers' }).dbObjectCategories).toContain('Triggers');
    const s = fixture(); O.updateDbObjectOp(s, 'o1', { category: 'Triggers' });
    expect(s.dbObjectCategories).toContain('Triggers');
  });

  it('renameDbObjectCategory refuses a taken name instead of merging', () => {
    expect(M.renameDbObjectCategory(fixture(), 'Views', 'Procs')).toBeNull();
    expect(M.renameDbObjectCategory(fixture(), 'Nope', 'X')).toBeNull();
  });

  it('updateColumn: a primary key is NOT NULL; the patch passed in is not changed', () => {
    const patch = { primaryKey: true };
    const r = M.updateColumn(fixture(), 'emp', 'emp_name', patch);
    expect(r.tables[1].columns.find((c) => c.id === 'emp_name')!.nullable).toBe(false);
    expect(patch).toEqual({ primaryKey: true });
    const s = fixture(); C.updateColumnOp(s, 'emp', 'emp_name', patch);
    expect(patch).toEqual({ primaryKey: true });
  });

  it('addForeignKey: unknown tables give null; a name is trimmed', () => {
    expect(M.addForeignKey(fixture(), 'emp', { columnIds: ['emp_mgr'], referencedTableId: 'nope', referencedColumnIds: ['x'] })).toBeNull();
    const r = M.addForeignKey(fixture(), 'ord', { columnIds: ['ord_emp'], referencedTableId: 'emp', referencedColumnIds: ['emp_id'], name: ' fk_x ' })!;
    expect(r.schema.tables[2].foreignKeys.find((f) => f.id === r.fkId)).toMatchObject({ name: 'fk_x', onDelete: 'RESTRICT', onUpdate: 'RESTRICT' });
  });
});
