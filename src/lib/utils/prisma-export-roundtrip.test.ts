/**
 * The Prisma export (checked valid by `prisma validate`, scripts/verify-ddl.sh orm)
 * read back by importPrisma: the same tables, columns and relations.
 */
import { describe, expect, it } from 'vitest';
import type { Column, ERDSchema } from '#lib/types/erd.ts';
import { exportPrisma, type PrismaProvider } from './prisma-export';
import { importPrisma } from './prisma-import';
import { verifySources } from './ddl-verify-sources';

describe('Prisma export → import', async () => {
  const sources = await verifySources();
  for (const provider of ['postgresql', 'mysql', 'sqlserver', 'sqlite'] as PrismaProvider[]) {
    it.each(sources.map(([name, schema]) => [name, schema] as const))(`%s (${provider})`, (_, schema) => {
      const r = importPrisma(exportPrisma(schema, { provider }));
      expect(r.errors).toEqual([]);
      const names = (ts: { name: string }[]) => ts.map((t) => t.name).sort();
      expect(names(r.tables)).toEqual(names(schema.tables));
      for (const t of schema.tables) {
        const back = r.tables.find((x) => x.name === t.name)!;
        expect(back.columns.map((c) => c.name)).toEqual(t.columns.map((c) => c.name));
      }
      const fks = (ts: typeof schema.tables) => ts.reduce((n, t) => n + t.foreignKeys.length, 0);
      expect(fks(r.tables)).toBeGreaterThan(0);
    });
  }
});

describe('composite keys in another order', () => {
  const column = (id: string, name: string, p: Partial<Column> = {}): Column => ({ id, name, type: 'INT', nullable: false, primaryKey: false, unique: false, autoIncrement: false, ...p });
  const schema = (): ERDSchema => ({ version: '1', createdAt: '', updatedAt: '', domains: [], memos: [], tables: [
    { id: 'parent', name: 'parent_records', position: { x: 0, y: 0 }, columns: [column('p_tenant', 'tenant_id', { primaryKey: true }), column('p_id', 'id', { primaryKey: true }), column('p_code', 'code')],
      uniqueKeys: [{ id: 'uq', name: 'uq_code_tenant', columnIds: ['p_code', 'p_tenant'] }], indexes: [{ id: 'ui', name: 'idx_tenant_code', columnIds: ['p_tenant', 'p_code'], unique: true }], foreignKeys: [] },
    { id: 'child', name: 'child_records', position: { x: 0, y: 0 }, columns: [column('c_id', 'id', { primaryKey: true }), column('c_tenant', 'tenant_id', { nullable: true }), column('c_parent', 'parent_id', { nullable: true })],
      uniqueKeys: [], indexes: [],
      foreignKeys: [{ id: 'fk', columnIds: ['c_parent', 'c_tenant'], referencedTableId: 'parent', referencedColumnIds: ['p_id', 'p_tenant'], onDelete: 'SET NULL', onUpdate: 'RESTRICT' }] }] });

  it('keeps the FK column order elsewhere', () => {
    expect(exportPrisma(schema())).toContain('@relation(fields: [parent_id, tenant_id], references: [id, tenant_id]');
  });

  it('keeps both uniques of the same columns in different orders', () => {
    const prisma = exportPrisma(schema());
    expect(prisma).toContain('@@unique([code, tenant_id], map: "uq_code_tenant")');
    expect(prisma).toContain('@@unique([tenant_id, code], map: "idx_tenant_code")');
  });

  it('writes references in the order of the key they match (SQL Server requires it), the pairs kept together', () => {
    const prisma = exportPrisma(schema(), { provider: 'sqlserver' });
    expect(prisma).toContain('@relation(fields: [tenant_id, parent_id], references: [tenant_id, id]');
    expect(prisma).toContain('childRecords ChildRecords[]');
  });
});
