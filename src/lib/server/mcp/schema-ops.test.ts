import { describe, it, expect } from 'vitest';
import type { ERDSchema, Table, Column, ForeignKey, Memo, ColumnDomain } from '#lib/types/erd.ts';
import {
  addTable, updateTable, deleteTable, deleteTables,
  addColumn, updateColumn, deleteColumn,
  addForeignKey, deleteForeignKey,
  addMemo, updateMemo, deleteMemo,
  addDomain, updateDomain, deleteDomain,
  suggestDomains,
  updateForeignKey, addUniqueKey, deleteUniqueKey,
  addIndex, deleteIndex, moveColumn, duplicateTable,
  attachMemo, detachMemo, renameGroup, renameSchema,
  addSchemaNamespace, deleteSchemaNamespace,
  applyAutoLayout,
} from './schema-ops';

function emptySchema(): ERDSchema {
  return {
    version: '1',
    tables: [],
    domains: [],
    memos: [],
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
  };
}

function makeTable(name: string, overrides: Partial<Table> = {}): Table {
  return {
    id: name,
    name,
    columns: [],
    foreignKeys: [],
    uniqueKeys: [],
    indexes: [],
    position: { x: 0, y: 0 },
    ...overrides,
  };
}

function makeCol(id: string, name: string, overrides: Partial<Column> = {}): Column {
  return {
    id, name,
    type: 'INT',
    nullable: false,
    primaryKey: false,
    unique: false,
    autoIncrement: false,
    ...overrides,
  };
}

// ═══════════════════════════════════════════
// addTable
// ═══════════════════════════════════════════

describe('addTable', () => {
  it('adds a table with default name to empty schema', () => {
    const { schema, tableId } = addTable(emptySchema());
    expect(schema.tables).toHaveLength(1);
    expect(schema.tables[0].name).toBe('table_1');
    expect(tableId).toBe(schema.tables[0].id);
  });

  it('generates unique 8-char id', () => {
    const { tableId } = addTable(emptySchema());
    expect(tableId).toMatch(/^[a-z0-9]{8}$/);
  });

  it('uses custom name when provided', () => {
    const { schema } = addTable(emptySchema(), { name: 'users' });
    expect(schema.tables[0].name).toBe('users');
  });

  it('adds PK column by default (withPk !== false)', () => {
    const { schema } = addTable(emptySchema());
    const t = schema.tables[0];
    expect(t.columns).toHaveLength(1);
    expect(t.columns[0].name).toBe('id');
    expect(t.columns[0].primaryKey).toBe(true);
    expect(t.columns[0].autoIncrement).toBe(true);
    expect(t.columns[0].nullable).toBe(false);
  });

  it('skips PK column when withPk=false', () => {
    const { schema } = addTable(emptySchema(), { withPk: false });
    expect(schema.tables[0].columns).toHaveLength(0);
  });

  it('applies comment, color, group, schema options', () => {
    const { schema } = addTable(emptySchema(), {
      name: 'users',
      comment: 'User accounts',
      color: '#FF0000',
      group: 'auth',
      schema: 'public',
    });
    const t = schema.tables[0];
    expect(t.comment).toBe('User accounts');
    expect(t.color).toBe('#FF0000');
    expect(t.group).toBe('auth');
    expect(t.schema).toBe('public');
  });

  it('auto-increments default name (table_1, table_2, ...)', () => {
    let s = emptySchema();
    s.tables = [makeTable('table_1')];
    const { schema } = addTable(s);
    expect(schema.tables[1].name).toBe('table_2');
  });

  it('fills gaps in default naming', () => {
    let s = emptySchema();
    s.tables = [makeTable('table_1', { name: 'table_1' }), makeTable('table_3', { name: 'table_3' })];
    const { schema } = addTable(s);
    expect(schema.tables[2].name).toBe('table_2');
  });

  it('updates updatedAt timestamp', () => {
    const original = emptySchema();
    const { schema } = addTable(original);
    expect(schema.updatedAt).not.toBe(original.updatedAt);
  });

  it('does not mutate original schema', () => {
    const original = emptySchema();
    addTable(original);
    expect(original.tables).toHaveLength(0);
  });

  it('positions table to avoid overlap with existing tables', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { position: { x: 0, y: 0 } })];
    const { schema } = addTable(s);
    const newT = schema.tables[1];
    // New table should not be at (0, 0) — must avoid overlap
    expect(newT.position.x !== 0 || newT.position.y !== 0).toBe(true);
  });
});

// ═══════════════════════════════════════════
// updateTable
// ═══════════════════════════════════════════

describe('updateTable', () => {
  it('renames a table', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { name: 'old_name' })];
    const result = updateTable(s, 't1', { name: 'new_name' });
    expect(result.tables[0].name).toBe('new_name');
  });

  it('updates comment', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = updateTable(s, 't1', { comment: 'A comment' });
    expect(result.tables[0].comment).toBe('A comment');
  });

  it('clears comment with empty string', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { comment: 'old' })];
    const result = updateTable(s, 't1', { comment: '' });
    expect(result.tables[0].comment).toBeUndefined();
  });

  it('updates color', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = updateTable(s, 't1', { color: '#00FF00' });
    expect(result.tables[0].color).toBe('#00FF00');
  });

  it('clears color with empty string', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { color: '#FF0000' })];
    const result = updateTable(s, 't1', { color: '' });
    expect(result.tables[0].color).toBeUndefined();
  });

  it('updates group', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = updateTable(s, 't1', { group: 'auth' });
    expect(result.tables[0].group).toBe('auth');
  });

  it('updates schema namespace', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = updateTable(s, 't1', { schema: 'billing' });
    expect(result.tables[0].schema).toBe('billing');
  });

  it('clears schema with empty string', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { schema: 'old' })];
    const result = updateTable(s, 't1', { schema: '' });
    expect(result.tables[0].schema).toBeUndefined();
  });

  it('does not affect other tables', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { name: 'first' }), makeTable('t2', { name: 'second' })];
    const result = updateTable(s, 't1', { name: 'changed' });
    expect(result.tables[0].name).toBe('changed');
    expect(result.tables[1].name).toBe('second');
  });

  it('preserves unpatched fields', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { name: 'original', comment: 'keep', color: '#FFF' })];
    const result = updateTable(s, 't1', { name: 'renamed' });
    expect(result.tables[0].name).toBe('renamed');
    expect(result.tables[0].comment).toBe('keep');
    expect(result.tables[0].color).toBe('#FFF');
  });
});

// ═══════════════════════════════════════════
// deleteTable
// ═══════════════════════════════════════════

describe('deleteTable', () => {
  it('removes the table', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1'), makeTable('t2')];
    const result = deleteTable(s, 't1');
    expect(result.tables).toHaveLength(1);
    expect(result.tables[0].id).toBe('t2');
  });

  it('removes FK references to deleted table from other tables', () => {
    const s = emptySchema();
    s.tables = [
      makeTable('users'),
      makeTable('orders', {
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['user_id'],
          referencedTableId: 'users',
          referencedColumnIds: ['id'],
          onDelete: 'CASCADE',
          onUpdate: 'NO ACTION',
        }],
      }),
    ];
    const result = deleteTable(s, 'users');
    expect(result.tables).toHaveLength(1);
    expect(result.tables[0].foreignKeys).toHaveLength(0);
  });

  it('does not remove FKs referencing other tables', () => {
    const s = emptySchema();
    s.tables = [
      makeTable('users'),
      makeTable('categories'),
      makeTable('orders', {
        foreignKeys: [
          { id: 'fk1', columnIds: ['user_id'], referencedTableId: 'users', referencedColumnIds: ['id'], onDelete: 'CASCADE', onUpdate: 'NO ACTION' },
          { id: 'fk2', columnIds: ['cat_id'], referencedTableId: 'categories', referencedColumnIds: ['id'], onDelete: 'RESTRICT', onUpdate: 'RESTRICT' },
        ],
      }),
    ];
    const result = deleteTable(s, 'users');
    const orders = result.tables.find(t => t.id === 'orders')!;
    expect(orders.foreignKeys).toHaveLength(1);
    expect(orders.foreignKeys[0].referencedTableId).toBe('categories');
  });

  it('deleting non-existent table is a no-op', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = deleteTable(s, 'nonexistent');
    expect(result.tables).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════
// addColumn
// ═══════════════════════════════════════════

describe('addColumn', () => {
  it('adds column to table', () => {
    const s = emptySchema();
    s.tables = [makeTable('users')];
    const result = addColumn(s, 'users', { name: 'email', type: 'VARCHAR', length: 255 });
    expect(result).not.toBeNull();
    expect(result!.schema.tables[0].columns).toHaveLength(1);
    expect(result!.schema.tables[0].columns[0].name).toBe('email');
    expect(result!.schema.tables[0].columns[0].type).toBe('VARCHAR');
    expect(result!.schema.tables[0].columns[0].length).toBe(255);
  });

  it('returns null for non-existent table', () => {
    const result = addColumn(emptySchema(), 'nonexistent', { name: 'col' });
    expect(result).toBeNull();
  });

  it('uses default name column_N', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { columns: [makeCol('c1', 'existing')] })];
    const result = addColumn(s, 't1');
    expect(result!.schema.tables[0].columns[1].name).toBe('column_2');
  });

  it('defaults to VARCHAR, nullable, non-PK', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = addColumn(s, 't1');
    const col = result!.schema.tables[0].columns[0];
    expect(col.type).toBe('VARCHAR');
    expect(col.nullable).toBe(true);
    expect(col.primaryKey).toBe(false);
    expect(col.unique).toBe(false);
    expect(col.autoIncrement).toBe(false);
  });

  it('PK column implies NOT NULL', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = addColumn(s, 't1', { name: 'id', primaryKey: true, nullable: true });
    expect(result!.schema.tables[0].columns[0].primaryKey).toBe(true);
    expect(result!.schema.tables[0].columns[0].nullable).toBe(false);
  });

  it('supports ENUM with enumValues', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = addColumn(s, 't1', { name: 'status', type: 'ENUM', enumValues: ['active', 'inactive'] });
    expect(result!.schema.tables[0].columns[0].enumValues).toEqual(['active', 'inactive']);
  });

  it('preserves comment and defaultValue', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = addColumn(s, 't1', {
      name: 'created',
      type: 'TIMESTAMP',
      defaultValue: 'CURRENT_TIMESTAMP',
      comment: 'Record creation time',
    });
    const col = result!.schema.tables[0].columns[0];
    expect(col.defaultValue).toBe('CURRENT_TIMESTAMP');
    expect(col.comment).toBe('Record creation time');
  });

  it('returns generated columnId', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = addColumn(s, 't1', { name: 'col1' });
    expect(result!.columnId).toMatch(/^[a-z0-9]{8}$/);
    expect(result!.schema.tables[0].columns[0].id).toBe(result!.columnId);
  });
});

// ═══════════════════════════════════════════
// updateColumn
// ═══════════════════════════════════════════

describe('updateColumn', () => {
  it('updates column name', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { columns: [makeCol('c1', 'old')] })];
    const result = updateColumn(s, 't1', 'c1', { name: 'new_name' });
    expect(result.tables[0].columns[0].name).toBe('new_name');
  });

  it('updates column type and length', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { columns: [makeCol('c1', 'col', { type: 'INT' })] })];
    const result = updateColumn(s, 't1', 'c1', { type: 'VARCHAR', length: 100 });
    expect(result.tables[0].columns[0].type).toBe('VARCHAR');
    expect(result.tables[0].columns[0].length).toBe(100);
  });

  it('PK patch forces nullable=false', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { columns: [makeCol('c1', 'col', { nullable: true })] })];
    const result = updateColumn(s, 't1', 'c1', { primaryKey: true });
    expect(result.tables[0].columns[0].primaryKey).toBe(true);
    expect(result.tables[0].columns[0].nullable).toBe(false);
  });

  it('does not affect other columns', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { columns: [makeCol('c1', 'first'), makeCol('c2', 'second')] })];
    const result = updateColumn(s, 't1', 'c1', { name: 'changed' });
    expect(result.tables[0].columns[0].name).toBe('changed');
    expect(result.tables[0].columns[1].name).toBe('second');
  });
});

// ═══════════════════════════════════════════
// deleteColumn
// ═══════════════════════════════════════════

describe('deleteColumn', () => {
  it('removes column from table', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { columns: [makeCol('c1', 'a'), makeCol('c2', 'b')] })];
    const result = deleteColumn(s, 't1', 'c1');
    expect(result.tables[0].columns).toHaveLength(1);
    expect(result.tables[0].columns[0].id).toBe('c2');
  });

  it('removes FKs that reference the deleted column (same table)', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', {
      columns: [makeCol('c1', 'user_id')],
      foreignKeys: [{ id: 'fk1', columnIds: ['c1'], referencedTableId: 'users', referencedColumnIds: ['uid'], onDelete: 'CASCADE', onUpdate: 'NO ACTION' }],
    })];
    const result = deleteColumn(s, 't1', 'c1');
    expect(result.tables[0].foreignKeys).toHaveLength(0);
  });

  it('removes FKs from other tables referencing the deleted column', () => {
    const s = emptySchema();
    s.tables = [
      makeTable('users', { columns: [makeCol('uid', 'id')] }),
      makeTable('orders', {
        columns: [makeCol('oid', 'id'), makeCol('user_id', 'user_id')],
        foreignKeys: [{ id: 'fk1', columnIds: ['user_id'], referencedTableId: 'users', referencedColumnIds: ['uid'], onDelete: 'CASCADE', onUpdate: 'NO ACTION' }],
      }),
    ];
    const result = deleteColumn(s, 'users', 'uid');
    expect(result.tables[1].foreignKeys).toHaveLength(0);
  });

  it('removes uniqueKeys that include the deleted column', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', {
      columns: [makeCol('c1', 'a'), makeCol('c2', 'b')],
      uniqueKeys: [{ id: 'uk1', columnIds: ['c1'] }, { id: 'uk2', columnIds: ['c2'] }],
    })];
    const result = deleteColumn(s, 't1', 'c1');
    expect(result.tables[0].uniqueKeys).toHaveLength(1);
    expect(result.tables[0].uniqueKeys![0].id).toBe('uk2');
  });

  it('removes indexes that include the deleted column', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', {
      columns: [makeCol('c1', 'a'), makeCol('c2', 'b')],
      indexes: [{ id: 'idx1', columnIds: ['c1'], unique: false }, { id: 'idx2', columnIds: ['c2'], unique: false }],
    })];
    const result = deleteColumn(s, 't1', 'c1');
    expect(result.tables[0].indexes).toHaveLength(1);
    expect(result.tables[0].indexes![0].id).toBe('idx2');
  });
});

// ═══════════════════════════════════════════
// addForeignKey
// ═══════════════════════════════════════════

describe('addForeignKey', () => {
  it('adds FK to table', () => {
    const s = emptySchema();
    s.tables = [makeTable('users'), makeTable('orders')];
    const result = addForeignKey(s, 'orders', {
      columnIds: ['user_id'],
      referencedTableId: 'users',
      referencedColumnIds: ['id'],
    });
    expect(result).not.toBeNull();
    expect(result!.schema.tables[1].foreignKeys).toHaveLength(1);
    expect(result!.fkId).toMatch(/^[a-z0-9]{8}$/);
  });

  it('defaults onDelete and onUpdate to RESTRICT', () => {
    const s = emptySchema();
    s.tables = [makeTable('users'), makeTable('orders')];
    const result = addForeignKey(s, 'orders', {
      columnIds: ['user_id'],
      referencedTableId: 'users',
      referencedColumnIds: ['id'],
    });
    const fk = result!.schema.tables[1].foreignKeys[0];
    expect(fk.onDelete).toBe('RESTRICT');
    expect(fk.onUpdate).toBe('RESTRICT');
  });

  it('uses custom referential actions', () => {
    const s = emptySchema();
    s.tables = [makeTable('users'), makeTable('orders')];
    const result = addForeignKey(s, 'orders', {
      columnIds: ['user_id'],
      referencedTableId: 'users',
      referencedColumnIds: ['id'],
      onDelete: 'CASCADE',
      onUpdate: 'SET NULL',
    });
    const fk = result!.schema.tables[1].foreignKeys[0];
    expect(fk.onDelete).toBe('CASCADE');
    expect(fk.onUpdate).toBe('SET NULL');
  });

  it('returns null if source table not found', () => {
    const s = emptySchema();
    s.tables = [makeTable('users')];
    const result = addForeignKey(s, 'nonexistent', {
      columnIds: ['user_id'],
      referencedTableId: 'users',
      referencedColumnIds: ['id'],
    });
    expect(result).toBeNull();
  });

  it('returns null if referenced table not found', () => {
    const s = emptySchema();
    s.tables = [makeTable('orders')];
    const result = addForeignKey(s, 'orders', {
      columnIds: ['user_id'],
      referencedTableId: 'nonexistent',
      referencedColumnIds: ['id'],
    });
    expect(result).toBeNull();
  });

  it('supports composite FK (multiple columns)', () => {
    const s = emptySchema();
    s.tables = [makeTable('parent'), makeTable('child')];
    const result = addForeignKey(s, 'child', {
      columnIds: ['a', 'b'],
      referencedTableId: 'parent',
      referencedColumnIds: ['x', 'y'],
    });
    expect(result!.schema.tables[1].foreignKeys[0].columnIds).toEqual(['a', 'b']);
    expect(result!.schema.tables[1].foreignKeys[0].referencedColumnIds).toEqual(['x', 'y']);
  });
});

// ═══════════════════════════════════════════
// deleteForeignKey
// ═══════════════════════════════════════════

describe('deleteForeignKey', () => {
  it('removes FK from table', () => {
    const fk: ForeignKey = { id: 'fk1', columnIds: ['c1'], referencedTableId: 'users', referencedColumnIds: ['id'], onDelete: 'CASCADE', onUpdate: 'NO ACTION' };
    const s = emptySchema();
    s.tables = [makeTable('users'), makeTable('orders', { foreignKeys: [fk] })];
    const result = deleteForeignKey(s, 'orders', 'fk1');
    expect(result.tables[1].foreignKeys).toHaveLength(0);
  });

  it('does not affect other FKs', () => {
    const fk1: ForeignKey = { id: 'fk1', columnIds: ['c1'], referencedTableId: 'a', referencedColumnIds: ['id'], onDelete: 'CASCADE', onUpdate: 'NO ACTION' };
    const fk2: ForeignKey = { id: 'fk2', columnIds: ['c2'], referencedTableId: 'b', referencedColumnIds: ['id'], onDelete: 'RESTRICT', onUpdate: 'RESTRICT' };
    const s = emptySchema();
    s.tables = [makeTable('a'), makeTable('b'), makeTable('t', { foreignKeys: [fk1, fk2] })];
    const result = deleteForeignKey(s, 't', 'fk1');
    expect(result.tables[2].foreignKeys).toHaveLength(1);
    expect(result.tables[2].foreignKeys[0].id).toBe('fk2');
  });
});

// ═══════════════════════════════════════════
// addMemo
// ═══════════════════════════════════════════

describe('addMemo', () => {
  it('adds memo to schema', () => {
    const { schema, memoId } = addMemo(emptySchema(), { content: 'Hello' });
    expect(schema.memos).toHaveLength(1);
    expect(schema.memos[0].content).toBe('Hello');
    expect(memoId).toBe(schema.memos[0].id);
  });

  it('defaults to empty content', () => {
    const { schema } = addMemo(emptySchema());
    expect(schema.memos[0].content).toBe('');
  });

  it('uses custom position and dimensions', () => {
    const { schema } = addMemo(emptySchema(), { x: 100, y: 200, width: 300, height: 250 });
    const m = schema.memos[0];
    expect(m.position).toEqual({ x: 100, y: 200 });
    expect(m.width).toBe(300);
    expect(m.height).toBe(250);
  });

  it('defaults width=200, height=150', () => {
    const { schema } = addMemo(emptySchema());
    expect(schema.memos[0].width).toBe(200);
    expect(schema.memos[0].height).toBe(150);
  });

  it('applies color and schema namespace', () => {
    const { schema } = addMemo(emptySchema(), { color: '#FFE082', schema: 'public' });
    expect(schema.memos[0].color).toBe('#FFE082');
    expect(schema.memos[0].schema).toBe('public');
  });

  it('preserves existing memos', () => {
    const s = emptySchema();
    s.memos = [{ id: 'existing', content: 'Old', position: { x: 0, y: 0 }, width: 100, height: 100 }];
    const { schema } = addMemo(s, { content: 'New' });
    expect(schema.memos).toHaveLength(2);
  });
});

// ═══════════════════════════════════════════
// updateMemo
// ═══════════════════════════════════════════

describe('updateMemo', () => {
  const baseMemo: Memo = { id: 'm1', content: 'Old', position: { x: 10, y: 20 }, width: 200, height: 150, color: '#FFF' };

  it('updates content', () => {
    const s = emptySchema();
    s.memos = [baseMemo];
    const result = updateMemo(s, 'm1', { content: 'New content' });
    expect(result.memos[0].content).toBe('New content');
  });

  it('updates position', () => {
    const s = emptySchema();
    s.memos = [baseMemo];
    const result = updateMemo(s, 'm1', { x: 500, y: 600 });
    expect(result.memos[0].position).toEqual({ x: 500, y: 600 });
  });

  it('updates only x, keeps y', () => {
    const s = emptySchema();
    s.memos = [baseMemo];
    const result = updateMemo(s, 'm1', { x: 999 });
    expect(result.memos[0].position).toEqual({ x: 999, y: 20 });
  });

  it('updates dimensions', () => {
    const s = emptySchema();
    s.memos = [baseMemo];
    const result = updateMemo(s, 'm1', { width: 400, height: 300 });
    expect(result.memos[0].width).toBe(400);
    expect(result.memos[0].height).toBe(300);
  });

  it('clears color with empty string', () => {
    const s = emptySchema();
    s.memos = [baseMemo];
    const result = updateMemo(s, 'm1', { color: '' });
    expect(result.memos[0].color).toBeUndefined();
  });

  it('sets locked', () => {
    const s = emptySchema();
    s.memos = [baseMemo];
    const result = updateMemo(s, 'm1', { locked: true });
    expect(result.memos[0].locked).toBe(true);
  });

  it('clears locked with false', () => {
    const s = emptySchema();
    s.memos = [{ ...baseMemo, locked: true }];
    const result = updateMemo(s, 'm1', { locked: false });
    expect(result.memos[0].locked).toBeUndefined();
  });
});

// ═══════════════════════════════════════════
// deleteMemo
// ═══════════════════════════════════════════

describe('deleteMemo', () => {
  it('removes memo', () => {
    const s = emptySchema();
    s.memos = [
      { id: 'm1', content: 'A', position: { x: 0, y: 0 }, width: 100, height: 100 },
      { id: 'm2', content: 'B', position: { x: 0, y: 0 }, width: 100, height: 100 },
    ];
    const result = deleteMemo(s, 'm1');
    expect(result.memos).toHaveLength(1);
    expect(result.memos[0].id).toBe('m2');
  });

  it('deleting non-existent memo is a no-op', () => {
    const s = emptySchema();
    s.memos = [{ id: 'm1', content: 'A', position: { x: 0, y: 0 }, width: 100, height: 100 }];
    const result = deleteMemo(s, 'nonexistent');
    expect(result.memos).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════
// addDomain
// ═══════════════════════════════════════════

describe('addDomain', () => {
  it('adds domain to schema', () => {
    const { schema, domainId } = addDomain(emptySchema(), {
      name: 'email',
      type: 'VARCHAR',
      length: 255,
      nullable: false,
      primaryKey: false,
      unique: true,
      autoIncrement: false,
    });
    expect(schema.domains).toHaveLength(1);
    expect(schema.domains[0].name).toBe('email');
    expect(schema.domains[0].type).toBe('VARCHAR');
    expect(schema.domains[0].unique).toBe(true);
    expect(domainId).toMatch(/^[a-z0-9]{8}$/);
  });

  it('supports hierarchy (parentId)', () => {
    const s = emptySchema();
    s.domains = [{ id: 'parent', name: 'base', type: 'VARCHAR', nullable: true, primaryKey: false, unique: false, autoIncrement: false }];
    const { schema } = addDomain(s, {
      name: 'child',
      type: 'VARCHAR',
      nullable: false,
      primaryKey: false,
      unique: false,
      autoIncrement: false,
      parentId: 'parent',
    });
    expect(schema.domains).toHaveLength(2);
    expect(schema.domains[1].parentId).toBe('parent');
  });

  it('supports documentation fields', () => {
    const { schema } = addDomain(emptySchema(), {
      name: 'email',
      type: 'VARCHAR',
      nullable: false,
      primaryKey: false,
      unique: false,
      autoIncrement: false,
      description: 'Email address',
      alias: 'e-mail',
      tags: ['contact', 'pii'],
    });
    expect(schema.domains[0].description).toBe('Email address');
    expect(schema.domains[0].alias).toBe('e-mail');
    expect(schema.domains[0].tags).toEqual(['contact', 'pii']);
  });
});

// ═══════════════════════════════════════════
// deleteDomain
// ═══════════════════════════════════════════

describe('deleteDomain', () => {
  it('removes domain', () => {
    const s = emptySchema();
    s.domains = [
      { id: 'd1', name: 'a', type: 'VARCHAR', nullable: true, primaryKey: false, unique: false, autoIncrement: false },
      { id: 'd2', name: 'b', type: 'INT', nullable: false, primaryKey: false, unique: false, autoIncrement: false },
    ];
    const result = deleteDomain(s, 'd1');
    expect(result.domains).toHaveLength(1);
    expect(result.domains[0].id).toBe('d2');
  });

  it('clears domainId from columns referencing deleted domain', () => {
    const s = emptySchema();
    s.domains = [{ id: 'd1', name: 'email', type: 'VARCHAR', nullable: true, primaryKey: false, unique: false, autoIncrement: false }];
    s.tables = [makeTable('t1', { columns: [makeCol('c1', 'email', { domainId: 'd1' })] })];
    const result = deleteDomain(s, 'd1');
    expect(result.tables[0].columns[0].domainId).toBeUndefined();
  });

  it('re-parents children of deleted domain to its parent', () => {
    const s = emptySchema();
    s.domains = [
      { id: 'grandparent', name: 'gp', type: 'VARCHAR', nullable: true, primaryKey: false, unique: false, autoIncrement: false },
      { id: 'parent', name: 'p', type: 'VARCHAR', nullable: true, primaryKey: false, unique: false, autoIncrement: false, parentId: 'grandparent' },
      { id: 'child', name: 'c', type: 'VARCHAR', nullable: true, primaryKey: false, unique: false, autoIncrement: false, parentId: 'parent' },
    ];
    const result = deleteDomain(s, 'parent');
    expect(result.domains).toHaveLength(2);
    const child = result.domains.find(d => d.id === 'child')!;
    expect(child.parentId).toBe('grandparent');
  });

  it('re-parents children to undefined if deleted domain has no parent', () => {
    const s = emptySchema();
    s.domains = [
      { id: 'parent', name: 'p', type: 'VARCHAR', nullable: true, primaryKey: false, unique: false, autoIncrement: false },
      { id: 'child', name: 'c', type: 'VARCHAR', nullable: true, primaryKey: false, unique: false, autoIncrement: false, parentId: 'parent' },
    ];
    const result = deleteDomain(s, 'parent');
    expect(result.domains[0].parentId).toBeUndefined();
  });
});

// ═══════════════════════════════════════════
// suggestDomains
// ═══════════════════════════════════════════

describe('suggestDomains', () => {
  it('returns empty for schema with no duplicate patterns', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { columns: [makeCol('c1', 'unique_col')] })];
    expect(suggestDomains(s)).toEqual([]);
  });

  it('suggests domain for columns with same name/type appearing 2+ times', () => {
    const s = emptySchema();
    s.tables = [
      makeTable('users', { columns: [makeCol('c1', 'email', { type: 'VARCHAR', length: 255 })] }),
      makeTable('contacts', { columns: [makeCol('c2', 'email', { type: 'VARCHAR', length: 255 })] }),
    ];
    const suggestions = suggestDomains(s);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].suggestedName).toBe('email');
    expect(suggestions[0].type).toBe('VARCHAR');
    expect(suggestions[0].length).toBe(255);
    expect(suggestions[0].columns).toHaveLength(2);
  });

  it('does not suggest for columns already linked to a domain', () => {
    const s = emptySchema();
    s.domains = [{ id: 'd1', name: 'email', type: 'VARCHAR', length: 255, nullable: true, primaryKey: false, unique: false, autoIncrement: false }];
    s.tables = [
      makeTable('users', { columns: [makeCol('c1', 'email', { type: 'VARCHAR', length: 255, domainId: 'd1' })] }),
      makeTable('contacts', { columns: [makeCol('c2', 'email', { type: 'VARCHAR', length: 255, domainId: 'd1' })] }),
    ];
    const suggestions = suggestDomains(s);
    expect(suggestions).toEqual([]);
  });

  it('sorts suggestions by column count descending', () => {
    const s = emptySchema();
    s.tables = [
      makeTable('t1', { columns: [makeCol('c1', 'name', { type: 'VARCHAR', length: 100 }), makeCol('c2', 'status', { type: 'VARCHAR', length: 20 })] }),
      makeTable('t2', { columns: [makeCol('c3', 'name', { type: 'VARCHAR', length: 100 }), makeCol('c4', 'status', { type: 'VARCHAR', length: 20 })] }),
      makeTable('t3', { columns: [makeCol('c5', 'name', { type: 'VARCHAR', length: 100 })] }),
    ];
    const suggestions = suggestDomains(s);
    expect(suggestions[0].suggestedName).toBe('name');
    expect(suggestions[0].columns).toHaveLength(3);
    expect(suggestions[1].suggestedName).toBe('status');
    expect(suggestions[1].columns).toHaveLength(2);
  });

  it('only groups columns with matching type AND length', () => {
    const s = emptySchema();
    s.tables = [
      makeTable('t1', { columns: [makeCol('c1', 'code', { type: 'VARCHAR', length: 10 })] }),
      makeTable('t2', { columns: [makeCol('c2', 'code', { type: 'VARCHAR', length: 50 })] }),
    ];
    const suggestions = suggestDomains(s);
    // Different lengths → no suggestion
    expect(suggestions).toEqual([]);
  });

  it('returns empty for empty schema', () => {
    expect(suggestDomains(emptySchema())).toEqual([]);
  });
});

// ═══════════════════════════════════════════
// updateForeignKey
// ═══════════════════════════════════════════

describe('updateForeignKey', () => {
  it('updates referential actions', () => {
    const fk = { id: 'fk1', columnIds: ['c1'], referencedTableId: 'users', referencedColumnIds: ['id'], onDelete: 'RESTRICT' as const, onUpdate: 'RESTRICT' as const };
    const s = emptySchema();
    s.tables = [makeTable('users'), makeTable('orders', { foreignKeys: [fk] })];
    const result = updateForeignKey(s, 'orders', 'fk1', { onDelete: 'CASCADE', onUpdate: 'SET NULL' });
    expect(result).not.toBeNull();
    const updatedFk = result!.tables[1].foreignKeys[0];
    expect(updatedFk.onDelete).toBe('CASCADE');
    expect(updatedFk.onUpdate).toBe('SET NULL');
  });

  it('updates columnIds and referencedColumnIds', () => {
    const fk = { id: 'fk1', columnIds: ['c1'], referencedTableId: 'users', referencedColumnIds: ['id'], onDelete: 'RESTRICT' as const, onUpdate: 'RESTRICT' as const };
    const s = emptySchema();
    s.tables = [makeTable('users'), makeTable('orders', { foreignKeys: [fk] })];
    const result = updateForeignKey(s, 'orders', 'fk1', { columnIds: ['c2'], referencedColumnIds: ['uid'] });
    expect(result!.tables[1].foreignKeys[0].columnIds).toEqual(['c2']);
    expect(result!.tables[1].foreignKeys[0].referencedColumnIds).toEqual(['uid']);
  });

  it('returns null for non-existent FK', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    expect(updateForeignKey(s, 't1', 'nonexistent', { onDelete: 'CASCADE' })).toBeNull();
  });

  it('returns null for non-existent referenced table', () => {
    const fk = { id: 'fk1', columnIds: ['c1'], referencedTableId: 'users', referencedColumnIds: ['id'], onDelete: 'RESTRICT' as const, onUpdate: 'RESTRICT' as const };
    const s = emptySchema();
    s.tables = [makeTable('orders', { foreignKeys: [fk] })];
    expect(updateForeignKey(s, 'orders', 'fk1', { referencedTableId: 'nonexistent' })).toBeNull();
  });
});

// ═══════════════════════════════════════════
// addUniqueKey / deleteUniqueKey
// ═══════════════════════════════════════════

describe('addUniqueKey', () => {
  it('adds unique key to table', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { columns: [makeCol('c1', 'email'), makeCol('c2', 'name')] })];
    const result = addUniqueKey(s, 't1', ['c1', 'c2']);
    expect(result).not.toBeNull();
    expect(result!.schema.tables[0].uniqueKeys).toHaveLength(1);
    expect(result!.schema.tables[0].uniqueKeys[0].columnIds).toEqual(['c1', 'c2']);
    expect(result!.ukId).toMatch(/^[a-z0-9]{8}$/);
  });

  it('supports optional name', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = addUniqueKey(s, 't1', ['c1'], 'uk_email');
    expect(result!.schema.tables[0].uniqueKeys[0].name).toBe('uk_email');
  });

  it('returns null for non-existent table', () => {
    expect(addUniqueKey(emptySchema(), 'nonexistent', ['c1'])).toBeNull();
  });
});

describe('deleteUniqueKey', () => {
  it('removes unique key from table', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { uniqueKeys: [{ id: 'uk1', columnIds: ['c1'] }, { id: 'uk2', columnIds: ['c2'] }] })];
    const result = deleteUniqueKey(s, 't1', 'uk1');
    expect(result.tables[0].uniqueKeys).toHaveLength(1);
    expect(result.tables[0].uniqueKeys[0].id).toBe('uk2');
  });
});

// ═══════════════════════════════════════════
// addIndex / deleteIndex
// ═══════════════════════════════════════════

describe('addIndex', () => {
  it('adds non-unique index', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = addIndex(s, 't1', ['c1'], false);
    expect(result).not.toBeNull();
    expect(result!.schema.tables[0].indexes).toHaveLength(1);
    expect(result!.schema.tables[0].indexes[0].unique).toBe(false);
    expect(result!.indexId).toMatch(/^[a-z0-9]{8}$/);
  });

  it('adds unique index with name', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = addIndex(s, 't1', ['c1', 'c2'], true, 'idx_email_name');
    expect(result!.schema.tables[0].indexes[0].unique).toBe(true);
    expect(result!.schema.tables[0].indexes[0].name).toBe('idx_email_name');
  });

  it('returns null for non-existent table', () => {
    expect(addIndex(emptySchema(), 'nonexistent', ['c1'], false)).toBeNull();
  });
});

describe('deleteIndex', () => {
  it('removes index from table', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { indexes: [{ id: 'idx1', columnIds: ['c1'], unique: false }, { id: 'idx2', columnIds: ['c2'], unique: true }] })];
    const result = deleteIndex(s, 't1', 'idx1');
    expect(result.tables[0].indexes).toHaveLength(1);
    expect(result.tables[0].indexes[0].id).toBe('idx2');
  });
});

// ═══════════════════════════════════════════
// moveColumn
// ═══════════════════════════════════════════

describe('moveColumn', () => {
  it('moves column to new position', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { columns: [makeCol('c1', 'a'), makeCol('c2', 'b'), makeCol('c3', 'c')] })];
    const result = moveColumn(s, 't1', 'c1', 2);
    expect(result).not.toBeNull();
    expect(result!.tables[0].columns.map(c => c.id)).toEqual(['c2', 'c3', 'c1']);
  });

  it('returns null for out-of-range index', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { columns: [makeCol('c1', 'a')] })];
    expect(moveColumn(s, 't1', 'c1', 5)).toBeNull();
    expect(moveColumn(s, 't1', 'c1', -1)).toBeNull();
  });

  it('returns null for non-existent column', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { columns: [makeCol('c1', 'a')] })];
    expect(moveColumn(s, 't1', 'nonexistent', 0)).toBeNull();
  });

  it('same position is a no-op (still updates timestamp)', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { columns: [makeCol('c1', 'a'), makeCol('c2', 'b')] })];
    const result = moveColumn(s, 't1', 'c1', 0);
    expect(result).not.toBeNull();
    expect(result!.tables[0].columns.map(c => c.id)).toEqual(['c1', 'c2']);
  });
});

// ═══════════════════════════════════════════
// duplicateTable
// ═══════════════════════════════════════════

describe('duplicateTable', () => {
  it('copies columns with new IDs', () => {
    const s = emptySchema();
    s.tables = [makeTable('users', { name: 'users', columns: [makeCol('c1', 'id'), makeCol('c2', 'email')] })];
    const result = duplicateTable(s, 'users');
    expect(result).not.toBeNull();
    expect(result!.schema.tables).toHaveLength(2);
    const copy = result!.schema.tables[1];
    expect(copy.name).toBe('users_copy');
    expect(copy.columns).toHaveLength(2);
    expect(copy.columns[0].name).toBe('id');
    expect(copy.columns[0].id).not.toBe('c1');
    expect(copy.columns[1].name).toBe('email');
  });

  it('offsets position by +30,+30, as on the canvas', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { position: { x: 100, y: 200 } })];
    const result = duplicateTable(s, 't1');
    expect(result!.schema.tables[1].position).toEqual({ x: 130, y: 230 });
  });

  it('does not copy FKs, uniqueKeys, or indexes', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', {
      foreignKeys: [{ id: 'fk1', columnIds: ['c1'], referencedTableId: 'x', referencedColumnIds: ['id'], onDelete: 'CASCADE', onUpdate: 'NO ACTION' }],
      uniqueKeys: [{ id: 'uk1', columnIds: ['c1'] }],
      indexes: [{ id: 'idx1', columnIds: ['c1'], unique: false }],
    })];
    const result = duplicateTable(s, 't1');
    const copy = result!.schema.tables[1];
    expect(copy.foreignKeys).toHaveLength(0);
    expect(copy.uniqueKeys).toHaveLength(0);
    expect(copy.indexes).toHaveLength(0);
  });

  it('returns null for non-existent table', () => {
    expect(duplicateTable(emptySchema(), 'nonexistent')).toBeNull();
  });
});

// ═══════════════════════════════════════════
// attachMemo / detachMemo
// ═══════════════════════════════════════════

describe('attachMemo', () => {
  it('attaches memo to table', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    s.memos = [{ id: 'm1', content: 'Note', position: { x: 0, y: 0 }, width: 200, height: 150 }];
    const result = attachMemo(s, 'm1', 't1');
    expect(result.memos[0].attachedTableId).toBe('t1');
  });

  it('does not attach to a table that does not exist', () => {
    const s = emptySchema();
    s.memos = [{ id: 'm1', content: 'Note', position: { x: 0, y: 0 }, width: 200, height: 150 }];
    expect(attachMemo(s, 'm1', 'missing').memos[0].attachedTableId).toBeUndefined();
  });
});

describe('detachMemo', () => {
  it('detaches memo from table', () => {
    const s = emptySchema();
    s.memos = [{ id: 'm1', content: 'Note', position: { x: 0, y: 0 }, width: 200, height: 150, attachedTableId: 't1' }];
    const result = detachMemo(s, 'm1');
    expect(result.memos[0].attachedTableId).toBeUndefined();
  });

  it('no-op for non-existent memo', () => {
    const s = emptySchema();
    s.memos = [{ id: 'm1', content: 'Note', position: { x: 0, y: 0 }, width: 200, height: 150 }];
    const result = detachMemo(s, 'nonexistent');
    expect(result.memos).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════
// renameGroup
// ═══════════════════════════════════════════

describe('renameGroup', () => {
  it('updates group on all matching tables', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { group: 'auth' }), makeTable('t2', { group: 'auth' }), makeTable('t3', { group: 'billing' })];
    const result = renameGroup(s, 'auth', 'identity');
    expect(result.tables[0].group).toBe('identity');
    expect(result.tables[1].group).toBe('identity');
    expect(result.tables[2].group).toBe('billing');
  });

  it('moves groupColors entry', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { group: 'old' })];
    s.groupColors = { old: '#FF0000' };
    const result = renameGroup(s, 'old', 'new');
    expect(result.groupColors).toEqual({ new: '#FF0000' });
  });

  it('same name is a no-op (updates timestamp)', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1', { group: 'auth' })];
    const result = renameGroup(s, 'auth', 'auth');
    expect(result.tables[0].group).toBe('auth');
    expect(result.updatedAt).not.toBe(s.updatedAt);
  });
});

// ═══════════════════════════════════════════
// renameSchema
// ═══════════════════════════════════════════

describe('renameSchema', () => {
  it('updates tables, memos, and schemas list', () => {
    const s = emptySchema();
    s.schemas = ['public', 'auth'];
    s.tables = [makeTable('t1', { schema: 'public' }), makeTable('t2', { schema: 'auth' })];
    s.memos = [{ id: 'm1', content: '', position: { x: 0, y: 0 }, width: 100, height: 100, schema: 'public' }];
    const result = renameSchema(s, 'public', 'main');
    expect(result).not.toBeNull();
    expect(result!.schemas).toEqual(['main', 'auth']);
    expect(result!.tables[0].schema).toBe('main');
    expect(result!.tables[1].schema).toBe('auth');
    expect(result!.memos[0].schema).toBe('main');
  });

  it('rejects duplicate name', () => {
    const s = emptySchema();
    s.schemas = ['public', 'auth'];
    expect(renameSchema(s, 'public', 'auth')).toBeNull();
  });

  it('rejects empty name', () => {
    const s = emptySchema();
    s.schemas = ['public'];
    expect(renameSchema(s, 'public', '')).toBeNull();
  });

  it('same name is a no-op', () => {
    const s = emptySchema();
    s.schemas = ['public'];
    const result = renameSchema(s, 'public', 'public');
    expect(result).not.toBeNull();
    expect(result!.schemas).toEqual(['public']);
  });
});

// ═══════════════════════════════════════════
// deleteTables (bulk)
// ═══════════════════════════════════════════

describe('deleteTables', () => {
  it('removes multiple tables at once', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1'), makeTable('t2'), makeTable('t3')];
    const result = deleteTables(s, ['t1', 't3']);
    expect(result.tables).toHaveLength(1);
    expect(result.tables[0].id).toBe('t2');
  });

  it('cleans up FKs referencing deleted tables', () => {
    const s = emptySchema();
    s.tables = [
      makeTable('t1', { foreignKeys: [{ id: 'fk1', columnIds: ['c1'], referencedTableId: 't2', referencedColumnIds: ['c2'], onDelete: 'RESTRICT', onUpdate: 'RESTRICT' }] }),
      makeTable('t2'),
      makeTable('t3', { foreignKeys: [{ id: 'fk2', columnIds: ['c3'], referencedTableId: 't1', referencedColumnIds: ['c1'], onDelete: 'CASCADE', onUpdate: 'CASCADE' }] }),
    ];
    const result = deleteTables(s, ['t2']);
    expect(result.tables.find(t => t.id === 't1')!.foreignKeys).toHaveLength(0);
    expect(result.tables.find(t => t.id === 't3')!.foreignKeys).toHaveLength(1);
  });

  it('clears attachedTableId on memos attached to deleted tables', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1'), makeTable('t2')];
    s.memos = [
      { id: 'm1', content: '', position: { x: 0, y: 0 }, width: 200, height: 150, attachedTableId: 't1' },
      { id: 'm2', content: '', position: { x: 0, y: 0 }, width: 200, height: 150, attachedTableId: 't2' },
    ];
    const result = deleteTables(s, ['t1']);
    expect(result.memos!.find(m => m.id === 'm1')!.attachedTableId).toBeUndefined();
    expect(result.memos!.find(m => m.id === 'm2')!.attachedTableId).toBe('t2');
  });

  it('handles non-existent table IDs gracefully', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = deleteTables(s, ['t1', 'nonexistent']);
    expect(result.tables).toHaveLength(0);
  });

  it('empty array is a no-op', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = deleteTables(s, []);
    expect(result.tables).toHaveLength(1);
  });

  it('updates updatedAt timestamp', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = deleteTables(s, ['t1']);
    expect(result.updatedAt).not.toBe(s.updatedAt);
  });
});

// ═══════════════════════════════════════════
// addSchemaNamespace
// ═══════════════════════════════════════════

describe('addSchemaNamespace', () => {
  it('adds schema to empty schemas list', () => {
    const s = emptySchema();
    const result = addSchemaNamespace(s, 'public');
    expect(result).not.toBeNull();
    expect(result!.schemas).toEqual(['public']);
  });

  it('appends schema to existing list', () => {
    const s = emptySchema();
    s.schemas = ['public'];
    const result = addSchemaNamespace(s, 'auth');
    expect(result).not.toBeNull();
    expect(result!.schemas).toEqual(['public', 'auth']);
  });

  it('returns null for duplicate name', () => {
    const s = emptySchema();
    s.schemas = ['public'];
    expect(addSchemaNamespace(s, 'public')).toBeNull();
  });

  it('handles schema with no schemas array (undefined)', () => {
    const s = emptySchema();
    delete (s as any).schemas;
    const result = addSchemaNamespace(s, 'public');
    expect(result).not.toBeNull();
    expect(result!.schemas).toEqual(['public']);
  });

  it('updates updatedAt timestamp', () => {
    const s = emptySchema();
    const result = addSchemaNamespace(s, 'public');
    expect(result!.updatedAt).not.toBe(s.updatedAt);
  });
});

// ═══════════════════════════════════════════
// deleteSchemaNamespace
// ═══════════════════════════════════════════

describe('deleteSchemaNamespace', () => {
  it('removes schema from schemas list', () => {
    const s = emptySchema();
    s.schemas = ['public', 'auth'];
    const result = deleteSchemaNamespace(s, 'public');
    expect(result.schemas).toEqual(['auth']);
  });

  it('unsets schema on tables in deleted namespace', () => {
    const s = emptySchema();
    s.schemas = ['public'];
    s.tables = [
      makeTable('t1', { schema: 'public' } as any),
      makeTable('t2', { schema: 'auth' } as any),
      makeTable('t3'),
    ];
    const result = deleteSchemaNamespace(s, 'public');
    expect((result.tables[0] as any).schema).toBeUndefined();
    expect((result.tables[1] as any).schema).toBe('auth');
    expect((result.tables[2] as any).schema).toBeUndefined();
  });

  it('unsets schema on memos in deleted namespace', () => {
    const s = emptySchema();
    s.schemas = ['public'];
    s.memos = [
      { id: 'm1', content: '', position: { x: 0, y: 0 }, width: 200, height: 150, schema: 'public' },
      { id: 'm2', content: '', position: { x: 0, y: 0 }, width: 200, height: 150, schema: 'other' },
    ];
    const result = deleteSchemaNamespace(s, 'public');
    expect(result.memos![0].schema).toBeUndefined();
    expect(result.memos![1].schema).toBe('other');
  });

  it('deleting non-existent schema is a no-op on schemas list', () => {
    const s = emptySchema();
    s.schemas = ['public'];
    const result = deleteSchemaNamespace(s, 'nonexistent');
    expect(result.schemas).toEqual(['public']);
  });

  it('updates updatedAt timestamp', () => {
    const s = emptySchema();
    s.schemas = ['public'];
    const result = deleteSchemaNamespace(s, 'public');
    expect(result.updatedAt).not.toBe(s.updatedAt);
  });
});

// ═══════════════════════════════════════════
// addColumn — check & domainId support
// ═══════════════════════════════════════════

describe('addColumn — check & domainId', () => {
  it('stores check constraint expression', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = addColumn(s, 't1', { name: 'age', type: 'INT', check: 'age > 0' });
    expect(result).not.toBeNull();
    const col = result!.schema.tables[0].columns[0];
    expect(col.check).toBe('age > 0');
  });

  it('stores domainId', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = addColumn(s, 't1', { name: 'email', type: 'VARCHAR', domainId: 'dom_email' });
    expect(result).not.toBeNull();
    const col = result!.schema.tables[0].columns[0];
    expect(col.domainId).toBe('dom_email');
  });

  it('omits check and domainId when not provided', () => {
    const s = emptySchema();
    s.tables = [makeTable('t1')];
    const result = addColumn(s, 't1', { name: 'foo' });
    expect(result).not.toBeNull();
    const col = result!.schema.tables[0].columns[0];
    expect(col.check).toBeUndefined();
    expect(col.domainId).toBeUndefined();
  });
});

describe('MCP mutation integrity regressions', () => {
  it('single-table deletion detaches only its own memos, preserves world coordinates and cleans incoming references without mutating input', () => {
    const schema = emptySchema();
    schema.tables = [makeTable('parent', { columns: [makeCol('id', 'id')] }), makeTable('child', { columns: [makeCol('parent_id', 'parent_id')], foreignKeys: [{ id: 'link', columnIds: ['parent_id'], referencedTableId: 'parent', referencedColumnIds: ['id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT' }] })];
    schema.memos = [{ id: 'attached', content: 'Retain metadata', position: { x: 75, y: 125 }, width: 180, height: 100, attachedTableId: 'parent', color: 'blue' }, { id: 'other', content: 'Keep other attachment', position: { x: 300, y: 400 }, width: 180, height: 100, attachedTableId: 'child' }];
    const before = structuredClone(schema), result = deleteTable(schema, 'parent');
    expect(result.tables).toEqual([{ ...before.tables[1], foreignKeys: [] }]);
    expect(result.memos[0]).toEqual({ ...before.memos[0], attachedTableId: undefined });
    expect(result.memos[1]).toEqual(before.memos[1]);
    expect(schema).toEqual(before);
  });
  it('empty domain linkage clears the field while PK normalization preserves metadata and the caller patch', () => {
    const schema = emptySchema();
    schema.tables = [makeTable('t', { columns: [makeCol('c', 'label', { type: 'VARCHAR', length: 40, defaultValue: "'retained'", domainId: 'domain', comment: 'Keep metadata' }), makeCol('stable', 'stable')] })];
    const before = structuredClone(schema), patch = { domainId: '', primaryKey: true, nullable: true };
    const result = updateColumn(schema, 't', 'c', patch);
    expect(result.tables[0].columns[0]).toEqual({ ...before.tables[0].columns[0], domainId: undefined, primaryKey: true, nullable: false });
    expect(result.tables[0].columns[1]).toEqual(before.tables[0].columns[1]);
    expect(patch).toEqual({ domainId: '', primaryKey: true, nullable: true });
    expect(schema).toEqual(before);
  });
});

describe('applyAutoLayout', () => {
  const tbl = (id: string, extra: Partial<Table> = {}): Table => ({
    id,
    name: id,
    columns: [{ id: `${id}_id`, name: 'id', type: 'INT', nullable: false, primaryKey: true, unique: false, autoIncrement: false }],
    foreignKeys: [],
    uniqueKeys: [],
    indexes: [],
    position: { x: 0, y: 0 },
    ...extra,
  });
  const withTables = (tables: Table[]): ERDSchema => ({ ...emptySchema(), tables });

  it('never moves locked tables and keeps others clear of them', () => {
    const locked = tbl('locked', { locked: true, position: { x: 40, y: 40 } });
    const schema = withTables([locked, tbl('a'), tbl('b'), tbl('c')]);
    const { schema: out, moved } = applyAutoLayout(schema, 'grid');
    expect(moved).toBe(3);
    expect(out.tables.find((t) => t.id === 'locked')!.position).toEqual({ x: 40, y: 40 });
    for (const t of out.tables.filter((t) => t.id !== 'locked')) {
      const clear = t.position.x >= 40 + 220 || t.position.y >= 40 + 37 + 26 + 8;
      expect(clear, `${t.id} overlaps locked`).toBe(true);
    }
  });

  it('arranges only the requested schema namespace', () => {
    const schema = withTables([
      tbl('s1', { schema: 'sales' }),
      tbl('s2', { schema: 'sales' }),
      tbl('h1', { schema: 'hr', position: { x: 999, y: 888 } }),
    ]);
    const { schema: out, moved } = applyAutoLayout(schema, 'grid', { namespace: 'sales' });
    expect(moved).toBe(2);
    expect(out.tables.find((t) => t.id === 'h1')!.position).toEqual({ x: 999, y: 888 });
  });

  it('supports smart and left-to-right hierarchical layouts', () => {
    const schema = withTables([tbl('a'), tbl('b'), tbl('c')]);
    expect(applyAutoLayout(schema, 'smart').moved).toBe(3);
    expect(applyAutoLayout(schema, 'hierarchical-lr').moved).toBe(3);
  });

  it('moves attached memos with their table, leaves other memos alone', () => {
    const memo = (id: string, attachedTableId?: string): Memo => ({
      id, content: id, position: { x: 500, y: 600 }, width: 200, height: 120, attachedTableId,
    });
    const schema: ERDSchema = {
      ...withTables([tbl('a', { position: { x: 1000, y: 1000 } }), tbl('b'), tbl('lk', { locked: true, position: { x: 3000, y: 3000 } })]),
      memos: [memo('onA', 'a'), memo('free'), memo('onLocked', 'lk')],
    };
    const { schema: out } = applyAutoLayout(schema, 'grid');
    const a = out.tables.find((t) => t.id === 'a')!.position;
    const byId = new Map(out.memos.map((m) => [m.id, m.position]));
    expect(byId.get('onA')).toEqual({ x: 500 + a.x - 1000, y: 600 + a.y - 1000 });
    expect(byId.get('free')).toEqual({ x: 500, y: 600 });
    expect(byId.get('onLocked')).toEqual({ x: 500, y: 600 });
  });

  it('returns the schema unchanged when every table is locked', () => {
    const schema = withTables([tbl('a', { locked: true })]);
    const result = applyAutoLayout(schema, 'grid');
    expect(result).toMatchObject({ schema, moved: 0 });
    expect(result.schema).toBe(schema);
  });

  const fk = (id: string, ref: string) => ({
    id: `${id}_fk`, columnIds: [`${id}_id`], referencedTableId: ref, referencedColumnIds: [`${ref}_id`],
    onDelete: 'NO ACTION' as const, onUpdate: 'NO ACTION' as const,
  });

  it('auto reports which layout it chose', () => {
    const chain = withTables([tbl('a'), tbl('b', { foreignKeys: [fk('b', 'a')] }), tbl('c', { foreignKeys: [fk('c', 'b')] })]);
    const result = applyAutoLayout(chain, 'auto');
    expect(result.moved).toBe(3);
    expect(['hierarchical', 'hierarchical-lr', 'smart']).toContain(result.type);
    expect(applyAutoLayout(withTables([tbl('x'), tbl('y')]), 'auto').type).toBe('grid');
  });

  it('tableIds arranges only those tables, near where they were', () => {
    const schema = withTables([
      tbl('a', { position: { x: 2000, y: 2000 } }),
      tbl('b', { position: { x: 2600, y: 2300 } }),
      tbl('other', { position: { x: 0, y: 0 } }),
    ]);
    const { schema: out, moved } = applyAutoLayout(schema, 'grid', { tableIds: ['a', 'b'] });
    expect(moved).toBe(2);
    const pos = new Map(out.tables.map((t) => [t.id, t.position]));
    expect(pos.get('other')).toEqual({ x: 0, y: 0 });
    expect(Math.min(pos.get('a')!.x, pos.get('b')!.x)).toBe(2000);
    expect(Math.min(pos.get('a')!.y, pos.get('b')!.y)).toBe(2000);
  });

  it('a namespace is arranged in place, clear of the other namespaces', () => {
    const schema = withTables([
      tbl('s1', { schema: 'sales', position: { x: 40, y: 40 } }),
      tbl('s2', { schema: 'sales', position: { x: 300, y: 40 } }),
      tbl('h1', { schema: 'hr', position: { x: 40, y: 800 } }),
      tbl('h2', { schema: 'hr', position: { x: 300, y: 800 } }),
    ]);
    const { schema: out } = applyAutoLayout(schema, 'grid', { namespace: 'hr' });
    const pos = new Map(out.tables.map((t) => [t.id, t.position]));
    expect(Math.min(pos.get('h1')!.y, pos.get('h2')!.y)).toBe(800);
    for (const h of ['h1', 'h2']) for (const s of ['s1', 's2']) {
      const [a, b] = [pos.get(h)!, pos.get(s)!];
      expect(a.x < b.x + 220 && b.x < a.x + 220 && a.y < b.y + 71 && b.y < a.y + 71, `${h} overlaps ${s}`).toBe(false);
    }
  });

  it('keeps arranged tables clear of free-standing memos', () => {
    const schema: ERDSchema = {
      ...withTables([tbl('a'), tbl('b'), tbl('c')]),
      memos: [{ id: 'm', content: '', position: { x: 0, y: 0 }, width: 600, height: 400 }],
    };
    const { schema: out } = applyAutoLayout(schema, 'grid');
    for (const t of out.tables) {
      expect(t.position.x >= 600 || t.position.y >= 400, `${t.id} overlaps memo`).toBe(true);
    }
  });
});
