import { describe, expect, it } from 'vitest';
import type { Dialect } from '$lib/types/erd';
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
      ['TL', 'TIMESTAMP', 6], ['I', 'INTERVAL', undefined], ['Y', 'INTERVAL', undefined], ['NC', 'CHAR', 3],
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
      ['NV', 'VARCHAR', 10], ['NC', 'CHAR', 3], ['NCV', 'VARCHAR', 5], ['BV', 'VARBINARY', 4],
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
