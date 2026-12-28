import { describe, it, expect } from 'vitest';
import type { Dialect, ERDSchema, Table } from '#lib/types/erd.ts';
import { exportDDL, fitIdentifier, defaultConstraintName, IDENTIFIER_LIMIT } from './ddl-export';
import { importDDL } from './ddl-import';
import { diffSchemas } from './schema-diff';
import { generateMigrationSQL } from './migration-sql';
import { exportDrizzle } from './drizzle-export';
import { lintSchema } from './schema-lint';

const bytes = (s: string) => new TextEncoder().encode(s).length;
const f = { nullable: false, primaryKey: false, unique: false, autoIncrement: false };
const LONG_TABLE = 'customer_purchase_order_line_items_archive';
const LONG_COL = 'author_user_identifier_column';

function schema(childName = LONG_TABLE): ERDSchema {
  const users: Table = { id: 'u', name: 'users', position: { x: 0, y: 0 }, foreignKeys: [], uniqueKeys: [], indexes: [], columns: [{ id: 'u1', name: 'id', type: 'INT', ...f, primaryKey: true }] };
  const child: Table = {
    id: 'c', name: childName, position: { x: 0, y: 0 },
    columns: [
      { id: 'c1', name: 'id', type: 'INT', ...f, primaryKey: true },
      { id: 'c2', name: LONG_COL, type: 'INT', ...f },
      { id: 'c3', name: 'reference_code_for_external_system', type: 'VARCHAR', length: 20, ...f },
    ],
    foreignKeys: [{ id: 'fk', columnIds: ['c2'], referencedTableId: 'u', referencedColumnIds: ['u1'], onDelete: 'CASCADE', onUpdate: 'NO ACTION' }],
    uniqueKeys: [{ id: 'uk', columnIds: ['c2', 'c3'] }],
    indexes: [{ id: 'ix', columnIds: ['c3', 'c2'], unique: false }],
  };
  return { version: '1', tables: [users, child], domains: [], memos: [], createdAt: '', updatedAt: '' };
}
const constraintNames = (sql: string) => [...sql.matchAll(/(?:CONSTRAINT|INDEX)\s+[`"[]?([^`"\]\s(]+)/gi)].map((m) => m[1]);

describe('fitIdentifier', () => {
  it('leaves a name that fits, and every name when no dialect is given', () => {
    expect(fitIdentifier('fk_posts_user_id', 'mysql')).toBe('fk_posts_user_id');
    const long = 'x'.repeat(300);
    expect(fitIdentifier(long)).toBe(long);
  });

  it.each(Object.entries(IDENTIFIER_LIMIT) as [Dialect, number][])('%s: a long name fits in %i bytes, the same every time', (dialect, limit) => {
    const name = `fk_${'a'.repeat(limit)}_${'b'.repeat(40)}`;
    const fitted = fitIdentifier(name, dialect);
    expect(bytes(fitted)).toBeLessThanOrEqual(limit);
    expect(fitted).toMatch(/^fk_a+_[0-9a-f]{8}$/);
    expect(fitIdentifier(name, dialect)).toBe(fitted);
  });

  it('two long names with the same start stay apart', () => {
    const a = fitIdentifier(`fk_${LONG_TABLE}_${LONG_COL}_one`, 'mysql');
    const b = fitIdentifier(`fk_${LONG_TABLE}_${LONG_COL}_two`, 'mysql');
    expect(a).not.toBe(b);
    expect(a.slice(0, -9)).toBe(b.slice(0, -9));
  });

  it('counts bytes, and never cuts a character in two', () => {
    const name = `fk_${'주문'.repeat(20)}_${'고객'.repeat(10)}`; // 3 bytes a character
    const fitted = fitIdentifier(name, 'postgresql');
    expect(bytes(fitted)).toBeLessThanOrEqual(63);
    expect(fitted).not.toContain('�');
    expect(Array.from(fitted.slice(0, -9)).every((ch) => name.includes(ch))).toBe(true);
  });
});

describe('unnamed constraints and indexes in exports', () => {
  it.each(['mysql', 'mariadb', 'postgresql', 'mssql', 'oracle', 'h2'] as Dialect[])('%s: every generated name fits', (dialect) => {
    const names = constraintNames(exportDDL(schema(), dialect));
    // FK and index everywhere; H2 also names its UNIQUE constraint
    expect(names.length).toBe(dialect === 'h2' ? 3 : 2);
    for (const n of names) expect(bytes(n), n).toBeLessThanOrEqual(IDENTIFIER_LIMIT[dialect]);
    expect(names).toContain(defaultConstraintName('fk', LONG_TABLE, [LONG_COL], dialect));
  });

  it('a name that fits is written as it is; only the long one gets the hash', () => {
    const sql = exportDDL(schema('posts'), 'mysql');
    expect(constraintNames(sql)).toEqual([
      defaultConstraintName('idx', 'posts', ['reference_code_for_external_system', LONG_COL], 'mysql'), // 74 bytes in full
      'fk_posts_author_user_identifier_column',
    ]);
    expect(constraintNames(sql)[0]).toMatch(/^idx_posts_reference_code_for_external_system_author_[a-z_]*_[0-9a-f]{8}$/);
  });

  it('migration adds and drops by the same fitted names', () => {
    const before = schema();
    const after = schema();
    after.tables[1].foreignKeys = [];
    after.tables[1].indexes = [];
    const sql = generateMigrationSQL(diffSchemas(before, after), 'mysql', {}, after.tables);
    for (const n of constraintNames(sql)) expect(bytes(n), n).toBeLessThanOrEqual(64);
    const added = generateMigrationSQL(diffSchemas(after, before), 'mysql', {}, before.tables);
    expect(added).toContain(defaultConstraintName('fk', LONG_TABLE, [LONG_COL], 'mysql'));
    expect(added).toContain(defaultConstraintName('idx', LONG_TABLE, ['reference_code_for_external_system', LONG_COL], 'mysql'));
  });

  it('Drizzle (mysql) names unique keys and indexes to fit', () => {
    const out = exportDrizzle(schema(), { dialect: 'mysql' });
    const names = [...out.matchAll(/(?:unique|uniqueIndex|index)\('([^']+)'\)/g)].map((m) => m[1]);
    expect(names.length).toBe(2);
    for (const n of names) expect(bytes(n), n).toBeLessThanOrEqual(64);
  });

  it('import: a fitted name the export made is not kept as the FK name', async () => {
    const r = await importDDL(exportDDL(schema(), 'mysql'), 'mysql');
    const child = r.tables.find((t) => t.name === LONG_TABLE)!;
    expect(child.foreignKeys).toHaveLength(1);
    expect(child.foreignKeys[0].name).toBeUndefined();
  });
});

describe('lint identifier-too-long', () => {
  const ids = (s: ERDSchema) => lintSchema(s).filter((i) => i.ruleId === 'identifier-too-long').map((i) => i.message);

  it('names the model gives: table, column, FK, unique key, index — for the selected DBMS only', () => {
    const s = schema();
    const longName = 'n'.repeat(70);
    s.tables[1].columns[2].name = longName;
    s.tables[1].foreignKeys[0].name = `fk_${longName}`;
    s.tables[1].uniqueKeys![0].name = `uq_${longName}`;
    s.tables[1].indexes![0].name = `ix_${longName}`;
    expect(ids(s)).toEqual([]); // no DBMS selected
    s.dialect = 'mysql';
    expect(ids(s)).toEqual([
      `${LONG_TABLE}: column ${longName} is 70 bytes; MySQL takes at most 64`,
      `${LONG_TABLE}: FK fk_${longName} is 73 bytes; MySQL takes at most 64`,
      `${LONG_TABLE}: unique key uq_${longName} is 73 bytes; MySQL takes at most 64`,
      `${LONG_TABLE}: index ix_${longName} is 73 bytes; MySQL takes at most 64`,
    ]);
    s.dialect = 'mssql';
    expect(ids(s)).toEqual([]);
  });

  it('unnamed constraints are not reported: the export shortens them', () => {
    const s = schema();
    s.dialect = 'mysql';
    expect(ids(s)).toEqual([]);
  });

  it('counts bytes: 22 Korean characters are 66 bytes', () => {
    const s = schema('주'.repeat(22));
    s.dialect = 'postgresql';
    expect(ids(s)).toEqual([`${'주'.repeat(22)}: table ${'주'.repeat(22)} is 66 bytes; PostgreSQL takes at most 63`]);
  });
});

describe('unnamed FKs in Prisma and Drizzle: the tools name them, unless that name is too long', async () => {
  const { exportPrisma } = await import('./prisma-export');
  const twoFks = () => {
    const s = schema();
    const child = s.tables[1];
    child.columns.push({ id: 'c4', name: `${LONG_COL}_two`, type: 'INT', ...f });
    child.columns[1].name = `${LONG_COL}_one`;
    child.foreignKeys.push({ id: 'fk2', columnIds: ['c4'], referencedTableId: 'u', referencedColumnIds: ['u1'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' });
    return s;
  };

  it.each([['postgresql', 63], ['mysql', 64]] as const)('Prisma %s: two long FKs get distinct maps that fit', (provider, limit) => {
    const maps = [...exportPrisma(twoFks(), { provider }).matchAll(/@relation\([^)]*map: "([^"]+)"/g)].map((m) => m[1]);
    expect(maps).toHaveLength(2);
    expect(new Set(maps).size).toBe(2);
    for (const m of maps) expect(bytes(m)).toBeLessThanOrEqual(limit);
  });

  it('Prisma: a short FK stays without map, and SQLite never gets one', () => {
    expect(exportPrisma(schema('posts'), { provider: 'postgresql' })).not.toMatch(/@relation\([^)]*map:/);
    expect(exportPrisma(twoFks(), { provider: 'sqlite' })).not.toMatch(/@relation\([^)]*map:/);
  });

  it.each([['postgresql', 63], ['mysql', 64]] as const)('Drizzle %s: two long FKs get distinct names that fit', (dialect, limit) => {
    const out = exportDrizzle(twoFks(), { dialect });
    const names = [...out.matchAll(/foreignKey\(\{ name: '([^']+)'/g)].map((m) => m[1]);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    for (const n of names) expect(bytes(n)).toBeLessThanOrEqual(limit);
  });

  it('Drizzle: a short single-column FK stays on .references()', () => {
    const out = exportDrizzle(schema('posts'), { dialect: 'postgresql' });
    expect(out).toContain('.references(');
    expect(out).not.toContain('foreignKey({');
  });
});
