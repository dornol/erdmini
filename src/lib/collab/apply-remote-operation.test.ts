/**
 * applyRemoteOperation: every collaboration operation a peer can send, applied to
 * this peer's erdStore. One case per operation kind (src/lib/types/collab.ts).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { applyRemoteOperation } from './operation-bridge';
import { erdStore, defaultSchema } from '#lib/store/erd.svelte.ts';
import type { CollabOperation } from '#lib/types/collab.ts';
import type { Column, ERDSchema, Table } from '#lib/types/erd.ts';

const f = { nullable: true, primaryKey: false, unique: false, autoIncrement: false };
const col = (id: string, name: string, p: Partial<Column> = {}): Column => ({ id, name, type: 'INT', ...f, ...p });

function fixture(): ERDSchema {
  const users: Table = {
    id: 'u', name: 'users', position: { x: 100, y: 100 }, group: 'core', schema: 'app',
    columns: [col('u1', 'id', { primaryKey: true, nullable: false }), col('u2', 'email', { type: 'VARCHAR', length: 80, domainId: 'd1' })],
    foreignKeys: [], uniqueKeys: [{ id: 'uk1', columnIds: ['u2'] }], indexes: [{ id: 'ix1', columnIds: ['u2'], unique: false }],
  };
  const posts: Table = {
    id: 'p', name: 'posts', position: { x: 400, y: 100 },
    columns: [col('p1', 'id', { primaryKey: true, nullable: false }), col('p2', 'user_id'), col('p3', 'title', { type: 'VARCHAR', length: 100 })],
    foreignKeys: [{ id: 'fk1', columnIds: ['p2'], referencedTableId: 'u', referencedColumnIds: ['u1'], onDelete: 'CASCADE', onUpdate: 'NO ACTION' }],
    uniqueKeys: [], indexes: [],
  };
  return {
    ...defaultSchema(),
    tables: [users, posts],
    domains: [{ id: 'd1', name: 'email', type: 'VARCHAR', length: 80, ...f }],
    memos: [
      { id: 'm1', content: 'on users', position: { x: 100, y: 0 }, width: 200, height: 80, attachedTableId: 'u' },
      { id: 'm2', content: 'free', position: { x: 700, y: 400 }, width: 200, height: 80 },
    ],
    schemas: ['app', 'audit'],
    groupColors: { core: '#111' },
    dbObjects: [{ id: 'o1', category: 'Views', name: 'v_users', sql: 'select 1' }],
    dbObjectCategories: ['Views', 'Procs'],
  };
}

const s = () => erdStore.schema;
const table = (id: string) => s().tables.find((t) => t.id === id)!;
const apply = (op: CollabOperation) => applyRemoteOperation(op);

beforeEach(() => {
  erdStore.loadSchema(fixture());
  erdStore._isLoadingSchema = false;
  erdStore._isRemoteOp = false;
  erdStore.clearHistory();
});

describe('applyRemoteOperation — tables', () => {
  it('add-table / duplicate-table add the table as sent', () => {
    const t: Table = { id: 'n', name: 'new', position: { x: 1, y: 2 }, columns: [], foreignKeys: [], uniqueKeys: [], indexes: [] };
    apply({ kind: 'add-table', table: t });
    apply({ kind: 'duplicate-table', table: { ...t, id: 'n2', name: 'new_copy' } });
    expect(s().tables.map((x) => x.id)).toEqual(['u', 'p', 'n', 'n2']);
  });

  it('delete-table removes FKs to it and detaches its memos', () => {
    apply({ kind: 'delete-table', tableId: 'u' });
    expect(s().tables.map((x) => x.id)).toEqual(['p']);
    expect(table('p').foreignKeys).toEqual([]);
    expect(s().memos[0].attachedTableId).toBeUndefined();
  });

  it('delete-tables', () => {
    apply({ kind: 'delete-tables', tableIds: ['u', 'p'] });
    expect(s().tables).toEqual([]);
  });

  it('update-table-name / comment / color / group / schema', () => {
    apply({ kind: 'update-table-name', tableId: 'p', name: 'articles' });
    apply({ kind: 'update-table-comment', tableId: 'p', comment: 'blog' });
    apply({ kind: 'update-table-color', tableId: 'p', color: 'red' });
    apply({ kind: 'update-table-group', tableId: 'p', group: 'core' });
    apply({ kind: 'update-table-schema', tableId: 'p', schema: 'audit' });
    expect(table('p')).toMatchObject({ name: 'articles', comment: 'blog', color: 'red', group: 'core', schema: 'audit' });
    apply({ kind: 'update-table-schema', tableId: 'p', schema: '' });
    expect(table('p').schema).toBeUndefined();
  });

  it('move-table moves its attached memos by the same delta', () => {
    apply({ kind: 'move-table', tableId: 'u', x: 150, y: 130 });
    expect(table('u').position).toEqual({ x: 150, y: 130 });
    expect(s().memos[0].position).toEqual({ x: 150, y: 30 });
    expect(s().memos[1].position).toEqual({ x: 700, y: 400 });
  });

  it('move-tables, unknown tables ignored', () => {
    apply({ kind: 'move-tables', moves: [{ tableId: 'u', x: 0, y: 0 }, { tableId: 'p', x: 10, y: 20 }, { tableId: 'zz', x: 1, y: 1 }] });
    expect(table('u').position).toEqual({ x: 0, y: 0 });
    expect(table('p').position).toEqual({ x: 10, y: 20 });
    expect(s().memos[0].position).toEqual({ x: 0, y: -100 });
  });

  it('apply-layout moves tables (and attached memos)', () => {
    apply({ kind: 'apply-layout', positions: [{ tableId: 'u', x: 200, y: 100 }] });
    expect(table('u').position).toEqual({ x: 200, y: 100 });
    expect(s().memos[0].position.x).toBe(200);
  });
});

describe('applyRemoteOperation — columns', () => {
  it('add-column appends; unknown table ignored', () => {
    apply({ kind: 'add-column', tableId: 'p', column: col('p4', 'body') });
    apply({ kind: 'add-column', tableId: 'zz', column: col('z1', 'x') });
    expect(table('p').columns.map((c) => c.id)).toEqual(['p1', 'p2', 'p3', 'p4']);
  });

  it('update-column patches; unsetFields clears', () => {
    apply({ kind: 'update-column', tableId: 'p', columnId: 'p3', patch: { length: 200, nullable: false } });
    expect(table('p').columns[2]).toMatchObject({ length: 200, nullable: false });
    apply({ kind: 'update-column', tableId: 'u', columnId: 'u2', patch: {}, unsetFields: ['domainId'] });
    expect(table('u').columns[1].domainId).toBeUndefined();
  });

  it('delete-column drops its FKs, keys and indexes', () => {
    apply({ kind: 'delete-column', tableId: 'u', columnId: 'u2' });
    expect(table('u').columns.map((c) => c.id)).toEqual(['u1']);
    expect(table('u').uniqueKeys).toEqual([]);
    expect(table('u').indexes).toEqual([]);
    apply({ kind: 'delete-column', tableId: 'u', columnId: 'u1' });
    expect(table('p').foreignKeys).toEqual([]);
  });

  it('move-column by index, or by the full order', () => {
    apply({ kind: 'move-column', tableId: 'p', columnId: 'p3', toIndex: 0 });
    expect(table('p').columns.map((c) => c.id)).toEqual(['p3', 'p1', 'p2']);
    apply({ kind: 'move-column', tableId: 'p', columnId: 'p3', toIndex: 0, columnIds: ['p1', 'p2', 'p3'] });
    expect(table('p').columns.map((c) => c.id)).toEqual(['p1', 'p2', 'p3']);
  });
});

describe('applyRemoteOperation — keys', () => {
  const fk2 = { id: 'fk2', columnIds: ['p3'], referencedTableId: 'u', referencedColumnIds: ['u2'], onDelete: 'NO ACTION' as const, onUpdate: 'NO ACTION' as const };

  it('add-fk only when both ends exist', () => {
    apply({ kind: 'add-fk', tableId: 'p', fk: fk2 });
    apply({ kind: 'add-fk', tableId: 'p', fk: { ...fk2, id: 'fk3', referencedTableId: 'gone' } });
    expect(table('p').foreignKeys.map((x) => x.id)).toEqual(['fk1', 'fk2']);
  });

  it('update-fk replaces it, or drops it when an end is gone', () => {
    apply({ kind: 'update-fk', tableId: 'p', fk: { ...table('p').foreignKeys[0], onDelete: 'SET NULL', name: 'fk_named' } });
    expect(table('p').foreignKeys[0]).toMatchObject({ onDelete: 'SET NULL', name: 'fk_named' });
    apply({ kind: 'update-fk', tableId: 'p', fk: { ...table('p').foreignKeys[0], referencedColumnIds: ['gone'] } });
    expect(table('p').foreignKeys).toEqual([]);
  });

  it('delete-fk', () => {
    apply({ kind: 'delete-fk', tableId: 'p', fkId: 'fk1' });
    expect(table('p').foreignKeys).toEqual([]);
  });

  it('add-uk / add-index only with existing columns; delete-uk / delete-index', () => {
    apply({ kind: 'add-uk', tableId: 'p', uk: { id: 'uk2', columnIds: ['p3'] } });
    apply({ kind: 'add-uk', tableId: 'p', uk: { id: 'uk3', columnIds: ['gone'] } });
    apply({ kind: 'add-index', tableId: 'p', index: { id: 'ix2', columnIds: ['p2', 'p3'], unique: true } });
    apply({ kind: 'add-index', tableId: 'p', index: { id: 'ix3', columnIds: ['gone'], unique: false } });
    expect(table('p').uniqueKeys.map((k) => k.id)).toEqual(['uk2']);
    expect(table('p').indexes.map((k) => k.id)).toEqual(['ix2']);
    apply({ kind: 'delete-uk', tableId: 'u', ukId: 'uk1' });
    apply({ kind: 'delete-index', tableId: 'u', indexId: 'ix1' });
    expect(table('u').uniqueKeys).toEqual([]);
    expect(table('u').indexes).toEqual([]);
  });
});

describe('applyRemoteOperation — domains and groups', () => {
  it('add-domain / update-domain (propagates) / delete-domain (unlinks)', () => {
    apply({ kind: 'add-domain', domain: { id: 'd2', name: 'code', type: 'CHAR', length: 3, ...f } });
    expect(s().domains.map((d) => d.id)).toEqual(['d1', 'd2']);
    apply({ kind: 'update-domain', domainId: 'd1', patch: { length: 120 } });
    expect(table('u').columns[1].length).toBe(120);
    apply({ kind: 'delete-domain', domainId: 'd1' });
    expect(s().domains.map((d) => d.id)).toEqual(['d2']);
    expect(table('u').columns[1].domainId).toBeUndefined();
  });

  it('update-group-color / rename-group', () => {
    apply({ kind: 'update-group-color', group: 'core', color: '#222' });
    expect(s().groupColors?.core).toBe('#222');
    apply({ kind: 'rename-group', oldName: 'core', newName: 'main' });
    expect(table('u').group).toBe('main');
    expect(s().groupColors?.main).toBe('#222');
  });
});

describe('applyRemoteOperation — memos', () => {
  it('add-memo / delete-memo / delete-memos', () => {
    apply({ kind: 'add-memo', memo: { id: 'm3', content: '', position: { x: 0, y: 0 }, width: 10, height: 10 } });
    expect(s().memos.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
    apply({ kind: 'delete-memo', memoId: 'm3' });
    apply({ kind: 'delete-memos', memoIds: ['m1', 'm2'] });
    expect(s().memos).toEqual([]);
  });

  it('move-memo / move-memos', () => {
    apply({ kind: 'move-memo', memoId: 'm2', x: 1, y: 2 });
    apply({ kind: 'move-memos', moves: [{ memoId: 'm1', x: 3, y: 4 }, { memoId: 'zz', x: 0, y: 0 }] });
    expect(s().memos.map((m) => m.position)).toEqual([{ x: 3, y: 4 }, { x: 1, y: 2 }]);
  });

  it('update-memo', () => {
    apply({ kind: 'update-memo', memoId: 'm2', patch: { content: 'edited', color: 'yellow' } });
    expect(s().memos[1]).toMatchObject({ content: 'edited', color: 'yellow' });
  });

  it('attach-memo to an existing table only; detach-memo takes the sender position', () => {
    apply({ kind: 'attach-memo', memoId: 'm2', tableId: 'gone' });
    expect(s().memos[1].attachedTableId).toBeUndefined();
    apply({ kind: 'attach-memo', memoId: 'm2', tableId: 'p' });
    expect(s().memos[1].attachedTableId).toBe('p');
    apply({ kind: 'detach-memo', memoId: 'm1', position: { x: 5, y: 6 } });
    expect(s().memos[0]).toMatchObject({ position: { x: 5, y: 6 } });
    expect(s().memos[0].attachedTableId).toBeUndefined();
  });

  it('detach-memo without a position puts it above its table', () => {
    apply({ kind: 'detach-memo', memoId: 'm1' });
    expect(s().memos[0].position).toEqual({ x: 100, y: 100 - 80 - 12 });
  });
});

describe('applyRemoteOperation — schema namespaces and dialect', () => {
  it('add / rename / reorder / delete schema', () => {
    apply({ kind: 'add-schema', name: 'billing' });
    apply({ kind: 'rename-schema', oldName: 'app', newName: 'core' });
    expect(table('u').schema).toBe('core');
    apply({ kind: 'reorder-schemas', schemas: ['billing', 'audit', 'core'] });
    expect(s().schemas).toEqual(['billing', 'audit', 'core']);
    apply({ kind: 'delete-schema', name: 'core' });
    expect(s().schemas).toEqual(['billing', 'audit']);
    expect(table('u').schema).toBeUndefined();
  });

  it('reorder-schemas keeps schemas the sender did not list', () => {
    apply({ kind: 'reorder-schemas', schemas: ['audit'] });
    expect([...(s().schemas ?? [])].sort()).toEqual(['app', 'audit']);
    expect(s().schemas?.[0]).toBe('audit');
  });

  it('set-dialect', () => {
    apply({ kind: 'set-dialect', dialect: 'mysql' });
    expect(s().dialect).toBe('mysql');
  });
});

describe('applyRemoteOperation — DB objects', () => {
  it('add-db-object lists a new category', () => {
    apply({ kind: 'add-db-object', object: { id: 'o2', category: 'Triggers', name: 't', sql: '' } });
    expect(s().dbObjects?.map((o) => o.id)).toEqual(['o1', 'o2']);
    expect(s().dbObjectCategories).toEqual(['Views', 'Procs', 'Triggers']);
  });

  it('update-db-object / delete-db-object', () => {
    apply({ kind: 'update-db-object', objectId: 'o1', updates: { name: 'v2', sql: 'select 2' } });
    expect(s().dbObjects?.[0]).toMatchObject({ name: 'v2', sql: 'select 2' });
    apply({ kind: 'delete-db-object', objectId: 'o1' });
    expect(s().dbObjects).toEqual([]);
  });

  it('a schema saved before DB objects existed gets the lists', () => {
    const old = fixture();
    delete old.dbObjects;
    delete old.dbObjectCategories;
    erdStore.loadSchema(old);
    apply({ kind: 'add-db-object-category', category: 'Seq' });
    expect(s().dbObjectCategories).toEqual(['Seq']);
    erdStore.loadSchema({ ...old, dbObjectCategories: undefined });
    apply({ kind: 'add-db-object', object: { id: 'o9', category: 'Views', name: 'v', sql: '' } });
    expect(s().dbObjects?.map((o) => o.id)).toEqual(['o9']);
    expect(s().dbObjectCategories).toEqual(['Views']);
  });

  it('add / rename / reorder / delete category', () => {
    apply({ kind: 'add-db-object-category', category: 'Seq' });
    apply({ kind: 'add-db-object-category', category: 'Seq' });
    expect(s().dbObjectCategories).toEqual(['Views', 'Procs', 'Seq']);
    apply({ kind: 'rename-db-object-category', oldName: 'Views', newName: 'V' });
    expect(s().dbObjects?.[0].category).toBe('V');
    apply({ kind: 'reorder-db-object-categories', categories: ['Seq', 'V', 'Procs'] });
    expect(s().dbObjectCategories).toEqual(['Seq', 'V', 'Procs']);
    apply({ kind: 'delete-db-object-category', category: 'V' });
    expect(s().dbObjectCategories).toEqual(['Seq', 'Procs']);
    expect(s().dbObjects).toEqual([]);
  });
});

describe('applyRemoteOperation — whole schema and bookkeeping', () => {
  it('load-schema replaces the schema', () => {
    const next = { ...fixture(), tables: [] };
    apply({ kind: 'load-schema', schema: next });
    expect(s().tables).toEqual([]);
  });

  it('marks the change remote (no undo entry) and moves updatedAt forward', () => {
    const before = Date.parse(s().updatedAt);
    apply({ kind: 'update-table-name', tableId: 'u', name: 'members' });
    expect(erdStore._isRemoteOp).toBe(true);
    expect(Date.parse(s().updatedAt)).toBeGreaterThan(before);
  });

  it('an operation on something already gone changes nothing else', () => {
    const before = JSON.stringify({ ...s(), updatedAt: '' });
    for (const op of [
      { kind: 'delete-column', tableId: 'gone', columnId: 'x' },
      { kind: 'update-column', tableId: 'gone', columnId: 'x', patch: { name: 'y' } },
      { kind: 'move-memo', memoId: 'gone', x: 1, y: 1 },
      { kind: 'update-memo', memoId: 'gone', patch: { content: 'x' } },
      { kind: 'update-db-object', objectId: 'gone', updates: { name: 'x' } },
    ] as CollabOperation[]) apply(op);
    expect(JSON.stringify({ ...s(), updatedAt: '' })).toBe(before);
  });
});
