import { describe, expect, it } from 'vitest';
import type { Column, Dialect, ERDSchema } from '#lib/types/erd.ts';
import { withoutMaxLength } from './column-length';
import { columnTypeSql, exportDDL } from './ddl-export';
import { importDDL } from './ddl-import';
import { exportDBML } from './dbml-export';
import { importDBML } from './dbml-import';
import { exportPrisma } from './prisma-export';
import { importPrisma } from './prisma-import';
import { exportDrizzle } from './drizzle-export';

const column = (type: Column['type'], length?: Column['length']): Column => ({
  id: type, name: type.toLowerCase(), type, length, nullable: true, primaryKey: false, unique: false, autoIncrement: false,
});
const schemaOf = (columns: Column[]): ERDSchema => ({
  version: '1', domains: [], memos: [], createdAt: '', updatedAt: '',
  tables: [{ id: 't', name: 't', columns: [column('INT'), ...columns].map((c, i) => (i === 0 ? { ...c, name: 'id', primaryKey: true, nullable: false } : c)), foreignKeys: [], uniqueKeys: [], indexes: [], position: { x: 0, y: 0 } }],
});

describe('MAX length', () => {
  it('maps to the unbounded type of the same kind where MAX does not exist', () => {
    expect(withoutMaxLength(column('NVARCHAR', 'MAX'))).toMatchObject({ type: 'NTEXT', length: undefined });
    expect(withoutMaxLength(column('VARCHAR', 'MAX'))).toMatchObject({ type: 'TEXT', length: undefined });
    expect(withoutMaxLength(column('VARBINARY', 'MAX'))).toMatchObject({ type: 'BLOB', length: undefined });
    expect(withoutMaxLength(column('NVARCHAR', 100))).toMatchObject({ type: 'NVARCHAR', length: 100 });
  });

  it('exports to every DDL dialect', () => {
    const expected: Record<Dialect, [string, string, string]> = {
      mssql: ['NVARCHAR(MAX)', 'NVARCHAR(MAX)', 'VARBINARY(MAX)'],
      mysql: ['LONGTEXT', 'LONGTEXT', 'LONGBLOB'],
      mariadb: ['LONGTEXT', 'LONGTEXT', 'LONGBLOB'],
      postgresql: ['TEXT', 'TEXT', 'BYTEA'],
      sqlite: ['TEXT', 'TEXT', 'BLOB'],
      oracle: ['NCLOB', 'CLOB', 'BLOB'],
      h2: ['CLOB', 'CLOB', 'BLOB'],
    };
    for (const [dialect, [nvarchar, varchar, varbinary]] of Object.entries(expected) as [Dialect, [string, string, string]][]) {
      expect(columnTypeSql(column('NVARCHAR', 'MAX'), dialect, true), `${dialect} NVARCHAR(MAX)`).toBe(nvarchar);
      expect(columnTypeSql(column('VARCHAR', 'MAX'), dialect, true), `${dialect} VARCHAR(MAX)`).toBe(varchar);
      expect(columnTypeSql(column('VARBINARY', 'MAX'), dialect, true), `${dialect} VARBINARY(MAX)`).toBe(varbinary);
    }
  });

  it('survives a SQL Server import → export round trip', async () => {
    const r = await importDDL('CREATE TABLE [dbo].[T]([Id] [int] NOT NULL, [Body] [nvarchar](max) NULL, [Note] [varchar](MAX) NULL, [Raw] [varbinary](max) NULL, [Name] [nvarchar](50) NULL, CONSTRAINT [PK_T] PRIMARY KEY CLUSTERED ([Id] ASC))\nGO', 'mssql');
    expect(r.errors).toEqual([]);
    expect(r.tables[0].columns.map((c) => [c.name, c.type, c.length])).toEqual([
      ['Id', 'INT', undefined], ['Body', 'NVARCHAR', 'MAX'], ['Note', 'VARCHAR', 'MAX'], ['Raw', 'VARBINARY', 'MAX'], ['Name', 'NVARCHAR', 50],
    ]);
    const ddl = exportDDL({ ...schemaOf([]), tables: r.tables }, 'mssql');
    expect(ddl).toContain('[Body] NVARCHAR(MAX)');
    expect(ddl).toContain('[Raw] VARBINARY(MAX)');
    expect(ddl).toContain('[Name] NVARCHAR(50)');
    const again = await importDDL(ddl, 'mssql');
    expect(again.tables[0].columns.map((c) => c.length)).toEqual(r.tables[0].columns.map((c) => c.length));
  });

  it('round-trips through DBML and Prisma', () => {
    const schema = schemaOf([column('NVARCHAR', 'MAX'), column('VARCHAR', 'MAX')]);
    const dbml = exportDBML(schema);
    expect(dbml).toMatch(/nvarchar\(MAX\)/);
    expect(importDBML(dbml).tables[0].columns.slice(1).map((c) => [c.type, c.length])).toEqual([['NVARCHAR', 'MAX'], ['VARCHAR', 'MAX']]);

    const prisma = exportPrisma(schema, { provider: 'sqlserver' });
    expect(prisma).toContain('@db.NVarChar(Max)');
    expect(prisma).toContain('@db.VarChar(Max)');
    expect(importPrisma(prisma).tables[0].columns.slice(1).map((c) => [c.type, c.length])).toEqual([['NVARCHAR', 'MAX'], ['VARCHAR', 'MAX']]);
  });

  it('Drizzle writes an unbounded type instead of length: MAX', () => {
    const schema = schemaOf([column('NVARCHAR', 'MAX'), column('VARBINARY', 'MAX')]);
    const pg = exportDrizzle(schema, { dialect: 'postgresql' });
    expect(pg).not.toMatch(/MAX/);
    expect(pg).toMatch(/nvarchar: text\(/);
    expect(pg).toMatch(/varbinary: bytea\(/);
    const my = exportDrizzle(schema, { dialect: 'mysql' });
    expect(my).toMatch(/nvarchar: longtext\(/);
    expect(my).toMatch(/longtext/);
  });
});
