import { describe, it, expect } from 'vitest';
import type { Column, ERDSchema, Table } from '#lib/types/erd.ts';
import { importDDL } from './ddl-import';
import { exportDDL } from './ddl-export';
import { diffSchemas } from './schema-diff';
import { generateMigrationSQL } from './migration-sql';
import { lintSchema } from './schema-lint';
import { exportPrisma } from './prisma-export';
import { importPrisma } from './prisma-import';
import { exportDrizzle } from './drizzle-export';
import { exportDBML } from './dbml-export';
import { importDBML } from './dbml-import';
import { addColumn } from '#lib/server/mcp/schema-ops.ts';

const col = (id: string, name: string, type: Column['type'], p: Partial<Column> = {}): Column => ({ id, name, type, nullable: true, primaryKey: false, unique: false, autoIncrement: false, ...p });

function schema(unsignedFk = true): ERDSchema {
  const users: Table = { id: 'u', name: 'users', position: { x: 0, y: 0 }, foreignKeys: [], uniqueKeys: [], indexes: [], columns: [
    col('u1', 'id', 'BIGINT', { primaryKey: true, nullable: false, autoIncrement: true, unsigned: true }),
    col('u2', 'age', 'TINYINT', { unsigned: true }),
    col('u3', 'balance', 'DECIMAL', { length: 10, scale: 2, unsigned: true }),
    col('u4', 'name', 'VARCHAR', { length: 50 }),
  ] };
  const posts: Table = { id: 'p', name: 'posts', position: { x: 0, y: 0 }, uniqueKeys: [], indexes: [], columns: [
    col('p1', 'id', 'INT', { primaryKey: true, nullable: false, unsigned: true }),
    col('p2', 'user_id', 'BIGINT', { nullable: false, unsigned: unsignedFk }),
  ], foreignKeys: [{ id: 'f', columnIds: ['p2'], referencedTableId: 'u', referencedColumnIds: ['u1'], onDelete: 'CASCADE', onUpdate: 'NO ACTION' }] };
  return { version: '1', tables: [users, posts], domains: [], memos: [], createdAt: '', updatedAt: '' };
}
const colOf = (tables: Table[], t: string, c: string) => tables.find((x) => x.name === t)!.columns.find((x) => x.name === c)!;

describe('MySQL UNSIGNED — DDL', () => {
  it('reads UNSIGNED (and ZEROFILL) from mysqldump', async () => {
    const r = await importDDL('CREATE TABLE `t` (`a` int(10) unsigned NOT NULL, `b` bigint unsigned zerofill, `c` decimal(10,2) unsigned, `d` tinyint(1) unsigned, `e` int);', 'mysql');
    const t = r.tables[0];
    expect(colOf(r.tables, 't', 'a').unsigned).toBe(true);
    expect(colOf(r.tables, 't', 'b').unsigned).toBe(true);
    expect(colOf(r.tables, 't', 'c').unsigned).toBe(true);
    // tinyint(1) is a boolean: no sign
    expect(colOf(r.tables, 't', 'd')).toMatchObject({ type: 'BOOLEAN' });
    expect(colOf(r.tables, 't', 'd').unsigned).toBeUndefined();
    expect(t.columns.find((c) => c.name === 'e')!.unsigned).toBeUndefined();
  });

  it.each(['mysql', 'mariadb'] as const)('%s: writes UNSIGNED and reads it back', async (d) => {
    const sql = exportDDL(schema(), d);
    expect(sql).toMatch(/`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT/);
    expect(sql).toContain('`age` TINYINT UNSIGNED');
    expect(sql).toContain('`balance` DECIMAL(10,2) UNSIGNED');
    const r = await importDDL(sql, d);
    for (const [t, c] of [['users', 'id'], ['users', 'age'], ['users', 'balance'], ['posts', 'id'], ['posts', 'user_id']]) expect(colOf(r.tables, t, c).unsigned, `${t}.${c}`).toBe(true);
    expect(colOf(r.tables, 'users', 'name').unsigned).toBeUndefined();
  });

  it.each(['postgresql', 'mssql', 'oracle', 'sqlite', 'h2'] as const)('%s: no UNSIGNED, and a NOTE names the columns', (d) => {
    const sql = exportDDL(schema(), d);
    expect(sql).not.toMatch(/\bUNSIGNED\b(?! types)/);
    expect(sql).toContain(`-- NOTE: ${d} has no UNSIGNED types, written signed: users.id, users.age, users.balance, posts.id, posts.user_id`);
  });

  it('a sign change is a column change: MODIFY on MySQL', () => {
    const next = schema();
    next.tables[0].columns[1].unsigned = false;
    const diff = diffSchemas(schema(), next);
    expect(diff.modifiedTables[0].modifiedColumns[0].changes).toContain('unsigned: true → false');
    const sql = generateMigrationSQL(diff, 'mysql', undefined, next.tables);
    expect(sql).toMatch(/MODIFY COLUMN `age` TINYINT(?! UNSIGNED)/);
  });

  it('lint: an FK between a signed and an UNSIGNED column (MySQL refuses it)', () => {
    expect(lintSchema(schema()).filter((i) => i.ruleId === 'fk-type-mismatch')).toEqual([]);
    const issues = lintSchema(schema(false)).filter((i) => i.ruleId === 'fk-type-mismatch');
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toBe('posts.user_id(BIGINT) → users.id(BIGINT UNSIGNED)');
  });
});

describe('MySQL UNSIGNED — ORM formats and MCP', () => {
  it('Prisma (mysql): @db.Unsigned* both ways; other providers leave it out', () => {
    const prisma = exportPrisma(schema(), { provider: 'mysql' });
    expect(prisma).toMatch(/id\s+BigInt\s+@id @default\(autoincrement\(\)\) @db\.UnsignedBigInt/);
    expect(prisma).toMatch(/age\s+Int\?\s+@db\.UnsignedTinyInt/);
    const back = importPrisma(prisma).tables;
    expect(colOf(back, 'users', 'id')).toMatchObject({ type: 'BIGINT', unsigned: true });
    expect(colOf(back, 'users', 'age')).toMatchObject({ type: 'TINYINT', unsigned: true });
    expect(exportPrisma(schema(), { provider: 'postgresql' })).not.toContain('Unsigned');
  });

  it('Drizzle (mysql): { unsigned: true }', () => {
    const ts = exportDrizzle(schema(), { dialect: 'mysql' });
    expect(ts).toContain(`id: bigint('id', { mode: 'number', unsigned: true })`);
    expect(ts).toContain(`age: tinyint('age', { unsigned: true })`);
    expect(ts).toContain(`balance: decimal('balance', { precision: 10, scale: 2, unsigned: true })`);
    expect(exportDrizzle(schema(), { dialect: 'postgresql' })).not.toContain('unsigned');
  });

  it('DBML: "int unsigned" both ways', () => {
    const dbml = exportDBML(schema());
    expect(dbml).toContain('age "tinyint unsigned"');
    const back = importDBML(dbml).tables;
    expect(colOf(back, 'users', 'age')).toMatchObject({ type: 'TINYINT', unsigned: true });
    expect(colOf(back, 'users', 'balance')).toMatchObject({ type: 'DECIMAL', length: 10, scale: 2, unsigned: true });
    expect(colOf(back, 'users', 'name').unsigned).toBeUndefined();
  });

  it('MCP add_column takes unsigned', () => {
    const r = addColumn(schema(), 'u', { name: 'score', type: 'INT', unsigned: true })!;
    expect(colOf(r.schema.tables, 'users', 'score').unsigned).toBe(true);
  });
});

describe('MySQL UNSIGNED — domains', () => {
  it('a domain carries unsigned to its columns and its child domains', async () => {
    const { propagateWithHierarchy, resolveEffectiveDomain } = await import('./domain-hierarchy');
    const s = schema();
    s.domains = [
      { id: 'd_id', name: 'id', type: 'BIGINT', nullable: false, primaryKey: false, unique: false, autoIncrement: false },
      { id: 'd_fk', name: 'fk_id', type: 'BIGINT', nullable: true, primaryKey: false, unique: false, autoIncrement: false, parentId: 'd_id' },
    ] as ERDSchema['domains'];
    s.tables[1].columns[1] = { ...s.tables[1].columns[1], domainId: 'd_fk', unsigned: undefined };
    const next = propagateWithHierarchy(s, 'd_id', { unsigned: true });
    expect(resolveEffectiveDomain('d_fk', next.domains)!.unsigned).toBe(true);
    expect(colOf(next.tables, 'posts', 'user_id').unsigned).toBe(true);
    // the child says otherwise: its own value wins
    const own = propagateWithHierarchy(next, 'd_fk', { unsigned: false });
    expect(colOf(own.tables, 'posts', 'user_id').unsigned).toBe(false);
  });
});

describe('MySQL UNSIGNED — domain XLSX and MCP', () => {
  async function readSheet(rows: Record<string, unknown>[]) {
    const XLSX = await import('xlsx');
    const { importDomainsFromXlsx } = await import('./domain-xlsx');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Domains');
    const buf: ArrayBuffer = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    return importDomainsFromXlsx(new File([buf], 'domains.xlsx'));
  }

  it('XLSX: Unsigned Y on a numeric type; ignored on others; an older sheet without the column reads', async () => {
    const domains = await readSheet([
      { Name: 'counter', Type: 'INT', Unsigned: 'Y' },
      { Name: 'amount', Type: 'DECIMAL', Length: 10, Scale: 2, Unsigned: 'y' },
      { Name: 'label', Type: 'VARCHAR', Length: 20, Unsigned: 'Y' },
      { Name: 'signed_int', Type: 'INT', Unsigned: '' },
    ]);
    expect(domains.map((d) => [d.name, d.unsigned])).toEqual([['counter', true], ['amount', true], ['label', undefined], ['signed_int', undefined]]);
    const older = await readSheet([{ Name: 'id', Type: 'BIGINT', PrimaryKey: 'Y' }]);
    expect(older[0]).toMatchObject({ name: 'id', type: 'BIGINT', primaryKey: true });
    expect(older[0].unsigned).toBeUndefined();
  });

  it('MCP: add_domain stores unsigned; update_domain carries it to linked columns', async () => {
    const { addDomain, updateDomain } = await import('#lib/server/mcp/schema-ops.ts');
    const base = schema();
    const added = addDomain(base, { name: 'counter', type: 'INT', nullable: true, primaryKey: false, unique: false, autoIncrement: false, unsigned: true });
    expect(added.schema.domains!.find((d) => d.id === added.domainId)!.unsigned).toBe(true);
    const s = addDomain(base, { name: 'fk', type: 'BIGINT', nullable: false, primaryKey: false, unique: false, autoIncrement: false });
    s.schema.tables[1].columns[1] = { ...s.schema.tables[1].columns[1], domainId: s.domainId, unsigned: undefined };
    const on = updateDomain(s.schema, s.domainId, { unsigned: true });
    expect(colOf(on.tables, 'posts', 'user_id').unsigned).toBe(true);
    const off = updateDomain(on, s.domainId, { unsigned: false });
    expect(colOf(off.tables, 'posts', 'user_id').unsigned).toBe(false);
    // columns not linked to the domain keep theirs
    expect(colOf(off.tables, 'users', 'age').unsigned).toBe(true);
  });
});
