import { describe, expect, it } from 'vitest';
import type { Column, ERDSchema, Table } from '#lib/types/erd.ts';
import { mergeSchemas, sameContent } from './schema-merge';

const column = (id: string, patch: Partial<Column> = {}): Column =>
  ({ id, name: id, type: 'INT', nullable: true, primaryKey: false, unique: false, autoIncrement: false, ...patch });
const table = (id: string, patch: Partial<Table> = {}): Table =>
  ({ id, name: id, columns: [column(`${id}_c1`), column(`${id}_c2`)], foreignKeys: [], uniqueKeys: [], indexes: [], position: { x: 0, y: 0 }, ...patch });
const schema = (tables: Table[], patch: Partial<ERDSchema> = {}): ERDSchema =>
  ({ version: '1', tables, domains: [], memos: [], groupColors: {}, createdAt: '', updatedAt: '', ...patch });

/** Applies each side's edit to its own copy of `base` and merges them. */
function merge(base: ERDSchema, local: (s: ERDSchema) => void, remote: (s: ERDSchema) => void) {
  const [l, r] = [structuredClone(base), structuredClone(base)];
  local(l);
  remote(r);
  return mergeSchemas(base, l, r);
}
const nothing = () => {};
const ids = (items: { id: string }[]) => items.map((item) => item.id);

describe('mergeSchemas', () => {
  const base = schema([table('a'), table('b')]);

  it('returns the only changed side as it is', () => {
    const edit = (s: ERDSchema) => { s.tables[0].name = 'x'; s.tables.push(table('n')); s.tables.splice(1, 1); };
    const edited = structuredClone(base);
    edit(edited);
    expect(merge(base, edit, nothing)).toEqual(edited);
    expect(merge(base, nothing, edit)).toEqual(edited);
  });

  it('keeps additions, edits and deletions of both sides', () => {
    const merged = merge(base,
      (s) => { s.tables[0].name = 'local'; s.tables[0].columns.push(column('l')); s.tables.push(table('lt')); },
      (s) => { s.tables[0].comment = 'remote'; s.tables[0].columns.push(column('r')); s.tables.push(table('rt')); s.tables.splice(1, 1); });
    expect(ids(merged.tables).sort()).toEqual(['a', 'lt', 'rt']);
    expect(merged.tables[0]).toMatchObject({ name: 'local', comment: 'remote' });
    expect(ids(merged.tables[0].columns).sort()).toEqual(['a_c1', 'a_c2', 'l', 'r']);
  });

  it('prefers the local value where both changed the same one', () => {
    const merged = merge(base, (s) => { s.tables[0].name = 'local'; s.tables[0].position.x = 5; }, (s) => { s.tables[0].name = 'remote'; s.tables[0].position.y = 7; });
    expect(merged.tables[0]).toMatchObject({ name: 'local', position: { x: 5, y: 7 } });
  });

  it('removes a value cleared on one side', () => {
    const commented = schema([table('a', { comment: 'old' })]);
    expect(merge(commented, (s) => { s.tables[0].comment = undefined; }, (s) => { s.tables[0].name = 'x'; }).tables[0].comment).toBeUndefined();
    expect(merge(commented, (s) => { s.tables[0].name = 'x'; }, (s) => { delete s.tables[0].comment; }).tables[0]).not.toHaveProperty('comment');
  });

  it('keeps an item edited on one side and deleted on the other', () => {
    const edit = (s: ERDSchema) => { s.tables[0].name = 'edited'; };
    const remove = (s: ERDSchema) => { s.tables.shift(); };
    expect(merge(base, edit, remove).tables.map((t) => t.name)).toContain('edited');
    expect(merge(base, remove, edit).tables.map((t) => t.name)).toContain('edited');
  });

  it('takes the position of a remote insertion and keeps a local reordering', () => {
    const insert = (s: ERDSchema) => { s.tables[0].columns.splice(1, 0, column('mid')); };
    expect(ids(merge(base, (s) => { s.tables[0].name = 'x'; s.tables[0].columns[0].name = 'y'; }, insert).tables[0].columns)).toEqual(['a_c1', 'mid', 'a_c2']);
    expect(ids(merge(base, (s) => { s.tables[0].columns.reverse(); }, insert).tables[0].columns)).toEqual(['a_c2', 'a_c1', 'mid']);
    expect(ids(merge(base, insert, (s) => { s.tables[0].columns.pop(); }).tables[0].columns)).toEqual(['a_c1', 'mid']);
  });

  it('merges namespaces, categories and group colors by name, and the rest of a list as one value', () => {
    const named = schema([table('a', { uniqueKeys: [{ id: 'u', columnIds: ['a_c1'] }] })], { schemas: ['s1', 's2'], dbObjectCategories: ['View'], groupColors: { g: 'red' } });
    const merged = merge(named,
      (s) => { s.schemas = ['s1', 's2', 'l']; s.dbObjectCategories!.push('L'); s.groupColors!.l = 'blue'; s.tables[0].uniqueKeys[0].columnIds = ['a_c2']; },
      (s) => { s.schemas = ['s2', 'r']; s.dbObjectCategories!.push('R'); s.groupColors!.r = 'green'; s.tables[0].uniqueKeys[0].columnIds = ['a_c1', 'a_c2']; });
    expect(merged.schemas!.slice().sort()).toEqual(['l', 'r', 's2']);
    expect(merged.dbObjectCategories!.slice().sort()).toEqual(['L', 'R', 'View']);
    expect(merged.groupColors).toEqual({ g: 'red', l: 'blue', r: 'green' });
    expect(merged.tables[0].uniqueKeys[0].columnIds).toEqual(['a_c2']);
  });

  it('drops references to what the other side deleted', () => {
    const fk = { id: 'fk', columnIds: ['a_c1'], referencedTableId: 'b', referencedColumnIds: ['b_c1'], onDelete: 'CASCADE' as const, onUpdate: 'CASCADE' as const };
    const domain = { ...column('d'), id: 'd', name: 'd' };
    const linked = schema([table('a'), table('b')], { domains: [domain], schemas: ['s'] });
    const merged = merge(linked,
      (s) => {
        s.tables[0].foreignKeys.push(fk);
        s.tables[0].indexes.push({ id: 'i', columnIds: ['a_c2'], unique: false });
        s.tables[0].columns[0].domainId = 'd';
        s.tables[0].schema = 's';
        s.memos.push({ id: 'm', content: '', position: { x: 0, y: 0 }, width: 1, height: 1, attachedTableId: 'b', schema: 's' });
      },
      (s) => { s.tables.pop(); s.tables[0].columns.pop(); s.domains = []; s.schemas = []; });
    expect(merged.tables).toHaveLength(1);
    expect(merged.tables[0]).toMatchObject({ foreignKeys: [], indexes: [] });
    expect(merged.tables[0].columns[0]).not.toHaveProperty('domainId');
    expect(merged.tables[0]).not.toHaveProperty('schema');
    expect(merged.memos[0]).not.toHaveProperty('attachedTableId');
    expect(merged.memos[0]).not.toHaveProperty('schema');
  });

  it('does not change its inputs', () => {
    const [l, r] = [structuredClone(base), structuredClone(base)];
    l.tables[0].name = 'l';
    r.tables.pop();
    const before = JSON.stringify([base, l, r]);
    mergeSchemas(base, l, r).tables[0].columns.pop();
    expect(JSON.stringify([base, l, r])).toBe(before);
  });
});

describe('sameContent', () => {
  it('ignores key order and undefined values but not list order', () => {
    expect(sameContent({ a: 1, b: [{ c: 2 }] }, { b: [{ c: 2, d: undefined }], a: 1 })).toBe(true);
    expect(sameContent([1, 2], [2, 1])).toBe(false);
    expect(sameContent({ a: null }, {})).toBe(false);
    expect(sameContent([], {})).toBe(false);
  });
});
