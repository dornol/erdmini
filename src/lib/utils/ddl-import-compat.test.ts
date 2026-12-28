import { describe, expect, it } from 'vitest';
import type { Dialect, ERDSchema, ReferentialAction } from '#lib/types/erd.ts';
import { columnTypeSql, exportDDL } from './ddl-export';
import { exportPrisma } from './prisma-export';
import { importPrisma } from './prisma-import';
import { exportDrizzle } from './drizzle-export';
import { diffSchemas } from './schema-diff';
import { generateMigrationSQL } from './migration-sql';
import { importDDL } from './ddl-import';

type Result = Awaited<ReturnType<typeof importDDL>>;
const table = (r: Result, name: string) => r.tables.find((t) => t.name === name)!;
const col = (r: Result, t: string, c: string) => table(r, t).columns.find((x) => x.name === c)!;
const ok = async (sql: string, dialect: Dialect) => {
  const r = await importDDL(sql, dialect);
  expect(r.errors).toEqual([]);
  return r;
};

describe('clauses that used to fail the whole table', () => {
  it('PostgreSQL: DEFERRABLE / INITIALLY DEFERRED / NOT VALID foreign keys keep the FK', async () => {
    const r = await ok(`CREATE TABLE p (id int primary key);
CREATE TABLE c (id int primary key, a int REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED, b int, d int,
  CONSTRAINT fb FOREIGN KEY (b) REFERENCES p(id) ON DELETE CASCADE NOT DEFERRABLE);
ALTER TABLE ONLY c ADD CONSTRAINT fd FOREIGN KEY (d) REFERENCES p(id) DEFERRABLE INITIALLY IMMEDIATE NOT VALID;`, 'postgresql');
    expect(table(r, 'c').foreignKeys).toHaveLength(3);
    expect(table(r, 'c').foreignKeys.find((f) => f.onDelete === 'CASCADE')).toBeDefined();
  });

  it('PostgreSQL: UNIQUE NULLS NOT DISTINCT', async () => {
    const r = await ok('CREATE TABLE c (id int primary key, code text, UNIQUE NULLS NOT DISTINCT (code));', 'postgresql');
    expect(col(r, 'c', 'code').unique).toBe(true);
  });

  it('a string containing "deferrable" is left alone', async () => {
    const r = await ok("CREATE TABLE t (id int primary key, note varchar(40) DEFAULT 'not deferrable');", 'postgresql');
    expect(col(r, 't', 'note').defaultValue).toBe("'not deferrable'");
  });

  it('MySQL: INVISIBLE columns', async () => {
    const r = await ok('CREATE TABLE t (id int PRIMARY KEY, c varchar(10) INVISIBLE, visible int);', 'mysql');
    expect(table(r, 't').columns.map((c) => c.name)).toEqual(['id', 'c', 'visible']);
  });

  it('SQLite: ON CONFLICT clauses and DEFERRABLE references', async () => {
    const r = await ok(`CREATE TABLE p (id INTEGER PRIMARY KEY);
CREATE TABLE c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED, code TEXT UNIQUE ON CONFLICT REPLACE, k INT NOT NULL ON CONFLICT IGNORE DEFAULT 1);`, 'sqlite');
    expect(table(r, 'c').foreignKeys[0].onDelete).toBe('CASCADE');
    expect(col(r, 'c', 'code').unique).toBe(true);
    expect(col(r, 'c', 'k')).toMatchObject({ nullable: false, defaultValue: '1' });
  });

  it('SQL Server: system-versioned temporal tables', async () => {
    const r = await ok(`CREATE TABLE [sales].[Order]([Id] [bigint] NOT NULL,
  [ValidFrom] [datetime2](7) GENERATED ALWAYS AS ROW START HIDDEN NOT NULL,
  [ValidTo] [datetime2](7) GENERATED ALWAYS AS ROW END NOT NULL,
  PERIOD FOR SYSTEM_TIME ([ValidFrom], [ValidTo]),
  CONSTRAINT [PK_Order] PRIMARY KEY CLUSTERED ([Id])) WITH (SYSTEM_VERSIONING = ON (HISTORY_TABLE = [sales].[OrderHistory]))
GO`, 'mssql');
    expect(table(r, 'Order').columns.map((c) => [c.name, c.nullable])).toEqual([['Id', false], ['ValidFrom', false], ['ValidTo', false]]);
    expect(col(r, 'Order', 'Id').primaryKey).toBe(true);
  });

  it('SQL Server: alias types become TEXT with a warning', async () => {
    const r = await ok('CREATE TABLE [dbo].[T]([Id] [int] NOT NULL, [Flag] [dbo].[YesNo] NULL)\nGO', 'mssql');
    expect(col(r, 'T', 'Flag').type).toBe('TEXT');
    expect(r.warnings).toContain('Type: dbo.YesNo → TEXT (T.Flag)');
  });

  it('Oracle: virtual columns, typed or not', async () => {
    const r = await ok('CREATE TABLE "T" ("ID" NUMBER(10,0) NOT NULL ENABLE, "V" NUMBER GENERATED ALWAYS AS ("ID"*2) VIRTUAL, "W" AS ("ID"+1));', 'oracle');
    expect(table(r, 'T').columns.map((c) => [c.name, c.type])).toEqual([['ID', 'DECIMAL'], ['V', 'DECIMAL'], ['W', 'TEXT']]);
    expect(r.warnings.filter((w) => w.startsWith('Generated column'))).toHaveLength(2);
  });

  it('Oracle: DEFERRABLE foreign key added by ALTER', async () => {
    const r = await ok(`CREATE TABLE "P" ("ID" NUMBER PRIMARY KEY);
CREATE TABLE "C" ("ID" NUMBER, "PID" NUMBER);
ALTER TABLE "C" ADD CONSTRAINT "FK" FOREIGN KEY ("PID") REFERENCES "P" ("ID") ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED ENABLE;`, 'oracle');
    expect(table(r, 'C').foreignKeys).toHaveLength(1);
  });

  it('H2: generated columns', async () => {
    const r = await ok('CREATE TABLE "T"("ID" INT NOT NULL, "V" INT GENERATED ALWAYS AS ("ID"*2));', 'h2');
    expect(col(r, 'T', 'V').type).toBe('INT');
  });
});

describe('column types the grammars do not know', () => {
  it('Oracle', async () => {
    const r = await ok(`CREATE TABLE "T" ("ID" NUMBER, "TL" TIMESTAMP (6) WITH LOCAL TIME ZONE, "I" INTERVAL DAY (2) TO SECOND (6),
  "Y" INTERVAL YEAR (2) TO MONTH, "NC" NCHAR(3), "LO" LONG, "LR" LONG RAW, "X" XMLTYPE, "RI" ROWID, "G" "MDSYS"."SDO_GEOMETRY");`, 'oracle');
    expect(table(r, 'T').columns.slice(1).map((c) => [c.name, c.type, c.length])).toEqual([
      ['TL', 'TIMESTAMP', 6], ['I', 'INTERVAL', undefined], ['Y', 'INTERVAL', undefined], ['NC', 'NCHAR', 3],
      ['LO', 'TEXT', undefined], ['LR', 'BLOB', undefined], ['X', 'TEXT', undefined], ['RI', 'TEXT', undefined], ['G', 'TEXT', undefined],
    ]);
    expect(r.warnings).toEqual(expect.arrayContaining(['Type: XMLTYPE → TEXT (T.X)', 'Type: ROWID → TEXT (T.RI)', 'Type: MDSYS.SDO_GEOMETRY → TEXT (T.G)']));
  });

  it('Oracle: a default spelled like a type name is not rewritten', async () => {
    const r = await ok(`CREATE TABLE "T" ("ID" NUMBER, "K" VARCHAR2(10) DEFAULT 'LONG');`, 'oracle');
    expect(col(r, 'T', 'K').defaultValue).toBe("'LONG'");
  });

  it('H2', async () => {
    const r = await ok(`CREATE TABLE "T"("ID" INT, "NV" NVARCHAR(10), "NC" NCHAR(3), "NCV" NATIONAL CHARACTER VARYING(5), "BV" BINARY VARYING(4),
  "I" INTERVAL DAY TO SECOND, "A" INTEGER ARRAY[10], "VI" VARCHAR_IGNORECASE(20), "G" GEOMETRY);`, 'h2');
    expect(table(r, 'T').columns.slice(1).map((c) => [c.name, c.type, c.length])).toEqual([
      ['NV', 'NVARCHAR', 10], ['NC', 'NCHAR', 3], ['NCV', 'NVARCHAR', 5], ['BV', 'VARBINARY', 4],
      ['I', 'INTERVAL', undefined], ['A', 'INT', undefined], ['VI', 'VARCHAR', 20], ['G', 'TEXT', undefined],
    ]);
    expect(r.warnings).toContain('Type: GEOMETRY → TEXT (T.G)');
  });

  it('SQL Server: deprecated ntext / image keep their kind; types with no counterpart warn', async () => {
    const r = await ok('CREATE TABLE [dbo].[T]([Id] [int] NOT NULL, [Nt] [ntext] NULL, [Img] [image] NULL, [X] [xml] NULL, [H] [hierarchyid] NULL)\nGO', 'mssql');
    expect(table(r, 'T').columns.slice(1).map((c) => [c.name, c.type, c.length])).toEqual([
      ['Nt', 'NTEXT', undefined], ['Img', 'VARBINARY', 'MAX'], ['X', 'TEXT', undefined], ['H', 'VARCHAR', 900],
    ]);
    expect(r.warnings).toEqual(['Type: XML → TEXT (T.X)', 'Type: HIERARCHYID → VARCHAR(900) (T.H)']);
  });
});

describe('defaults', () => {
  it('niladic datetime functions are kept without parentheses', async () => {
    for (const dialect of ['mysql', 'postgresql', 'sqlite', 'oracle', 'h2', 'mssql'] as Dialect[]) {
      const r = await ok('CREATE TABLE t (id int, a timestamp DEFAULT CURRENT_TIMESTAMP, b date DEFAULT CURRENT_DATE, c timestamp DEFAULT CURRENT_TIMESTAMP(3));', dialect);
      expect(table(r, 't').columns.slice(1).map((c) => c.defaultValue), dialect).toEqual(['CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIMESTAMP(3)']);
    }
  });

  it('keyword defaults such as CURRENT_USER no longer fail the table', async () => {
    for (const dialect of ['mysql', 'postgresql', 'sqlite', 'oracle', 'h2', 'mssql'] as Dialect[]) {
      const r = await ok("CREATE TABLE t (id int, created_by varchar(50) DEFAULT CURRENT_USER, s varchar(50) DEFAULT SESSION_USER, note varchar(20) DEFAULT 'current_user');", dialect);
      expect(table(r, 't').columns.slice(1).map((c) => c.defaultValue), dialect).toEqual(['CURRENT_USER', 'SESSION_USER', "'current_user'"]);
    }
  });

  it('MySQL: LOCALTIMESTAMP default', async () => {
    const r = await ok('CREATE TABLE t (id int, a datetime DEFAULT LOCALTIMESTAMP);', 'mysql');
    expect(col(r, 't', 'a').defaultValue).toBe('LOCALTIMESTAMP');
  });
});

describe('comments', () => {
  it("MySQL: doubled quotes in table and column comments are unescaped", async () => {
    const r = await ok("CREATE TABLE t (id int PRIMARY KEY COMMENT 'parent''s id') COMMENT='it''s';", 'mysql');
    expect(table(r, 't').comment).toBe("it's");
    expect(col(r, 't', 'id').comment).toBe("parent's id");
  });
});

describe('national character types (Oracle, H2)', () => {
  it('Oracle keeps NVARCHAR2 / NCHAR / NCLOB and exports them back', async () => {
    const r = await ok('CREATE TABLE "T" ("ID" NUMBER, "A" NVARCHAR2(50), "B" NCHAR(2), "C" NCLOB, "D" VARCHAR2(20 CHAR), "NCHAR_LIKE" VARCHAR2(5));', 'oracle');
    expect(table(r, 'T').columns.slice(1).map((c) => [c.name, c.type, c.length])).toEqual([
      ['A', 'NVARCHAR', 50], ['B', 'NCHAR', 2], ['C', 'NTEXT', undefined], ['D', 'VARCHAR', 20], ['NCHAR_LIKE', 'VARCHAR', 5],
    ]);
    const ddl = exportDDL({ version: '1', tables: r.tables, domains: [], memos: [], createdAt: '', updatedAt: '' }, 'oracle');
    expect(ddl).toMatch(/"A" NVARCHAR2\(50\)/);
    expect(ddl).toMatch(/"B" NCHAR\(2\)/);
    expect(ddl).toMatch(/"C" NCLOB/);
  });

  it('Oracle export falls back to a LOB past the length limits', () => {
    const c = (type: 'VARCHAR' | 'NVARCHAR' | 'NCHAR', length: number) => columnTypeSql({ id: 'x', name: 'x', type, length, nullable: true, primaryKey: false, unique: false, autoIncrement: false }, 'oracle', true);
    expect([c('NVARCHAR', 2000), c('NVARCHAR', 4000), c('VARCHAR', 4000), c('VARCHAR', 8000), c('NCHAR', 1000), c('NCHAR', 2000)])
      .toEqual(['NVARCHAR2(2000)', 'NCLOB', 'VARCHAR2(4000)', 'CLOB', 'NCHAR(1000)', 'NCLOB']);
  });
});

describe('foreign key actions', () => {
  const schemaWith = (onDelete: ReferentialAction, onUpdate: ReferentialAction): ERDSchema => {
    const c = (id: string, pk = false) => ({ id, name: id, type: 'INT' as const, nullable: !pk, primaryKey: pk, unique: false, autoIncrement: false });
    return { version: '1', domains: [], memos: [], createdAt: '', updatedAt: '', tables: [
      { id: 'p', name: 'p', columns: [c('id', true)], foreignKeys: [], uniqueKeys: [], indexes: [], position: { x: 0, y: 0 } },
      { id: 'c', name: 'c', columns: [c('cid', true), c('pid')], foreignKeys: [{ id: 'f', columnIds: ['pid'], referencedTableId: 'p', referencedColumnIds: ['id'], onDelete, onUpdate }], uniqueKeys: [], indexes: [], position: { x: 0, y: 0 } },
    ] };
  };

  it('an unspecified action imports as NO ACTION, the SQL default', async () => {
    const r = await ok('CREATE TABLE p (id int primary key); CREATE TABLE c (id int primary key, pid int REFERENCES p(id), CONSTRAINT x FOREIGN KEY (id) REFERENCES p(id) ON DELETE CASCADE);', 'postgresql');
    expect(table(r, 'c').foreignKeys.map((f) => [f.onDelete, f.onUpdate]).sort()).toEqual([['CASCADE', 'NO ACTION'], ['NO ACTION', 'NO ACTION']]);
  });

  it('SQL Server gets NO ACTION for RESTRICT, which it does not have', () => {
    const ddl = exportDDL(schemaWith('RESTRICT', 'CASCADE'), 'mssql');
    expect(ddl).toContain('ON DELETE NO ACTION ON UPDATE CASCADE;');
    expect(ddl).not.toContain('RESTRICT');
  });

  it('Oracle only gets ON DELETE CASCADE / SET NULL', () => {
    expect(exportDDL(schemaWith('RESTRICT', 'RESTRICT'), 'oracle')).not.toMatch(/ON (DELETE|UPDATE)/);
    expect(exportDDL(schemaWith('NO ACTION', 'CASCADE'), 'oracle')).not.toMatch(/ON (DELETE|UPDATE)/);
    const cascade = exportDDL(schemaWith('CASCADE', 'CASCADE'), 'oracle');
    expect(cascade).toContain('ON DELETE CASCADE;');
    expect(cascade).not.toContain('ON UPDATE');
  });

  it('other dialects keep RESTRICT', () => {
    for (const d of ['postgresql', 'mysql', 'mariadb', 'sqlite', 'h2'] as Dialect[]) {
      expect(exportDDL(schemaWith('RESTRICT', 'RESTRICT'), d), d).toContain('ON DELETE RESTRICT ON UPDATE RESTRICT');
    }
  });
});

describe('indexes the ERD cannot hold', () => {
  it('PostgreSQL: expression indexes are skipped, partial ones lose WHERE and uniqueness — both with a warning', async () => {
    const r = await ok(`CREATE TABLE t (id int primary key, email text, deleted_at timestamp, name text);
CREATE UNIQUE INDEX ux_email ON public.t USING btree (lower(email)) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX ux_name ON t (name) WHERE deleted_at IS NULL;
CREATE INDEX ix_name ON t USING btree (name text_pattern_ops);`, 'postgresql');
    expect(table(r, 't').indexes.map((i) => [i.name, i.unique])).toEqual([['ux_name', false], ['ix_name', false]]);
    expect(col(r, 't', 'name').unique).toBe(false);
    expect(r.warnings).toEqual([
      'Index ux_email on t skipped: expression index (lower(email))',
      'Index ux_name on t: WHERE deleted_at IS NULL dropped, imported as a non-unique index',
    ]);
  });

  it('SQL Server: filtered unique indexes are not imported as unique', async () => {
    const r = await ok(`CREATE TABLE [dbo].[T]([Id] [int] NOT NULL, [A] [nvarchar](20) NULL)
GO
CREATE UNIQUE NONCLUSTERED INDEX [IX_T_A] ON [dbo].[T] ([A] ASC) INCLUDE ([Id]) WHERE ([A] IS NOT NULL) WITH (STATISTICS_NORECOMPUTE = OFF) ON [PRIMARY]
GO`, 'mssql');
    expect(table(r, 'T').indexes.map((i) => [i.name, i.unique])).toEqual([['IX_T_A', false]]);
    expect(col(r, 'T', 'A').unique).toBe(false);
    expect(r.warnings).toEqual(['Index IX_T_A on T: WHERE [A] IS NOT NULL dropped, imported as a non-unique index']);
  });

  it('MySQL: FULLTEXT, SPATIAL and functional keys are reported', async () => {
    const r = await ok('CREATE TABLE t (id int PRIMARY KEY, a int, d text, KEY k_a (a), KEY k_f ((a+1)), FULLTEXT KEY ft (d), FULLTEXT (d));', 'mysql');
    expect(table(r, 't').indexes.map((i) => i.name)).toEqual(['k_a']);
    expect(r.warnings).toEqual([
      'Index k_f on t skipped: expression index ((a+1))',
      'FULLTEXT index ft on t skipped',
      'FULLTEXT index (unnamed) on t skipped',
    ]);
  });
});

describe('DEFAULT NULL', () => {
  it('is no default at all, inline or added by ALTER', async () => {
    const my = await ok('CREATE TABLE t (id int PRIMARY KEY, nick varchar(50) DEFAULT NULL);', 'mysql');
    expect(col(my, 't', 'nick').defaultValue).toBeUndefined();
    const ms = await ok('CREATE TABLE [dbo].[T]([Id] [int] NOT NULL, [N] [int] NULL)\nGO\nALTER TABLE [dbo].[T] ADD CONSTRAINT [DF_N] DEFAULT (NULL) FOR [N]\nGO', 'mssql');
    expect(col(ms, 'T', 'N').defaultValue).toBeUndefined();
  });
});

describe('ON UPDATE CURRENT_TIMESTAMP', () => {
  const sql = "CREATE TABLE `t` (`id` int NOT NULL, `p` int, `u` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, `m` datetime(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3), `n` datetime ON UPDATE now(), PRIMARY KEY (`id`), CONSTRAINT fk FOREIGN KEY (`p`) REFERENCES `t` (`id`) ON UPDATE CASCADE);";

  it('is read from MySQL and kept apart from FK ON UPDATE actions', async () => {
    const r = await ok(sql, 'mysql');
    expect(table(r, 't').columns.map((c) => [c.name, c.defaultValue, c.onUpdate])).toEqual([
      ['id', undefined, undefined], ['p', undefined, undefined],
      ['u', 'CURRENT_TIMESTAMP', 'CURRENT_TIMESTAMP'], ['m', 'CURRENT_TIMESTAMP(3)', 'CURRENT_TIMESTAMP(3)'], ['n', undefined, 'CURRENT_TIMESTAMP'],
    ]);
    expect(table(r, 't').foreignKeys[0].onUpdate).toBe('CASCADE');
  });

  it('round-trips through MySQL DDL, Prisma and Drizzle; other dialects leave it out', async () => {
    const r = await ok(sql, 'mysql');
    const schema: ERDSchema = { version: '1', domains: [], memos: [], createdAt: '', updatedAt: '', tables: r.tables };
    const ddl = exportDDL(schema, 'mysql');
    expect(ddl).toMatch(/`u` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP/);
    expect(ddl).toMatch(/`m` DATETIME\(3\) DEFAULT CURRENT_TIMESTAMP\(3\) ON UPDATE CURRENT_TIMESTAMP\(3\)/);
    const again = await ok(ddl, 'mysql');
    expect(again.tables[0].columns.map((c) => c.onUpdate)).toEqual(r.tables[0].columns.map((c) => c.onUpdate));
    for (const d of ['postgresql', 'mssql', 'oracle', 'sqlite', 'h2'] as Dialect[]) {
      expect(exportDDL(schema, d), d).not.toMatch(/ON UPDATE CURRENT_TIMESTAMP/i);
    }
    const prisma = exportPrisma(schema);
    expect(prisma).toMatch(/u\s+DateTime[^\n]*@updatedAt/);
    expect(importPrisma(prisma).tables[0].columns.find((c) => c.name === 'u')!.onUpdate).toBe('CURRENT_TIMESTAMP');
    expect(exportDrizzle(schema, { dialect: 'mysql' })).toMatch(/u: timestamp\([^\n]*\.onUpdateNow\(\)/);
  });

  it('a changed ON UPDATE produces a MySQL MODIFY COLUMN', () => {
    const base = { id: 'u', name: 'u', type: 'TIMESTAMP' as const, nullable: true, primaryKey: false, unique: false, autoIncrement: false };
    const tableOf = (onUpdate?: string) => ({ id: 't', name: 't', columns: [{ ...base, ...(onUpdate ? { onUpdate } : {}) }], foreignKeys: [], uniqueKeys: [], indexes: [], position: { x: 0, y: 0 } });
    const prev: ERDSchema = { version: '1', domains: [], memos: [], createdAt: '', updatedAt: '', tables: [tableOf()] };
    const curr: ERDSchema = { ...prev, tables: [tableOf('CURRENT_TIMESTAMP')] };
    const sqlOut = generateMigrationSQL(diffSchemas(prev, curr), 'mysql');
    expect(sqlOut).toContain('MODIFY COLUMN `u` TIMESTAMP ON UPDATE CURRENT_TIMESTAMP;');
    expect(generateMigrationSQL(diffSchemas(prev, curr), 'postgresql')).not.toContain('ON UPDATE');
  });
});

describe('date-time precision on export', () => {
  const c = (type: 'DATETIME' | 'TIMESTAMP' | 'DATETIMEOFFSET', length?: number) => ({ id: 'x', name: 'x', type, length, nullable: true, primaryKey: false, unique: false, autoIncrement: false });
  it('MySQL / MariaDB / PostgreSQL keep DATETIME(n) / TIMESTAMP(n), clamped to 6', () => {
    expect(columnTypeSql(c('DATETIME', 3), 'mysql', true)).toBe('DATETIME(3)');
    expect(columnTypeSql(c('TIMESTAMP', 6), 'mariadb', true)).toBe('TIMESTAMP(6)');
    expect(columnTypeSql(c('DATETIME', 7), 'mysql', true)).toBe('DATETIME(6)');
    expect(columnTypeSql(c('DATETIME'), 'mysql', true)).toBe('DATETIME');
    expect(columnTypeSql(c('TIMESTAMP', 3), 'postgresql', true)).toBe('TIMESTAMP(3)');
    expect(columnTypeSql(c('DATETIMEOFFSET', 7), 'postgresql', true)).toBe('TIMESTAMP(6) WITH TIME ZONE');
  });
});
