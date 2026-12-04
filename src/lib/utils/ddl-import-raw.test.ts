import { describe, expect, it } from 'vitest';
import { importDDL } from './ddl-import';
import { exportDDL } from './ddl-export';
import { extractRawConstraints, statementTableName, stripCreateTableChecks, stripHandledAlters, stripOuterParens } from './ddl-import-raw';

const col = (r: Awaited<ReturnType<typeof importDDL>>, table: string, name: string) =>
  r.tables.find((t) => t.name === table)!.columns.find((c) => c.name === name)!;

describe('raw helpers', () => {
  it('strips only parentheses that wrap the whole expression', () => {
    expect(stripOuterParens('((1))')).toBe('1');
    expect(stripOuterParens('(a > 0) AND (b > 0)')).toBe('(a > 0) AND (b > 0)');
    expect(stripOuterParens('(newid())')).toBe('newid()');
  });

  it('names the table of a statement with quoted, qualified or IF NOT EXISTS names', () => {
    expect(statementTableName('CREATE TABLE IF NOT EXISTS "a" (x int)')).toBe('a');
    expect(statementTableName('ALTER TABLE ONLY app.orders ADD x')).toBe('orders');
    expect(statementTableName('CREATE CACHED TABLE "PUBLIC"."ACCOUNT"(')).toBe('ACCOUNT');
    expect(statementTableName('CREATE TABLE [db].[dbo].[T] (')).toBe('T');
  });

  it('removes CHECK clauses but not "check (" inside a string literal', () => {
    const out = stripCreateTableChecks("CREATE TABLE t (a int CHECK (a > 0), note varchar(20) DEFAULT 'pls check (x)', CONSTRAINT c CHECK (a < 9));");
    expect(out).toBe("CREATE TABLE t (a int, note varchar(20) DEFAULT 'pls check (x)');");
  });

  it('removes the handled ALTER statements and keeps FK ones', () => {
    const out = stripHandledAlters(`ALTER TABLE ONLY t ADD CONSTRAINT t_pkey PRIMARY KEY (id);
ALTER TABLE t ADD CONSTRAINT c CHECK (a IN ('x;y'));
ALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES u(id);`);
    expect(out.trim()).toBe('ALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES u(id);');
  });

  it('reads index columns without prefix lengths or sort order', () => {
    const raw = extractRawConstraints('CREATE TABLE t (id int, name varchar(99), KEY idx_name (`name`(20) DESC, id))');
    expect(raw.indexes).toEqual([{ schema: undefined, table: 't', columns: ['name', 'id'], name: 'idx_name' }]);
  });
});

describe('importDDL — constraints outside CREATE TABLE', () => {
  it('turns a composite ALTER UNIQUE into a unique key and a single one into a unique column', async () => {
    const r = await importDDL(`CREATE TABLE t (a int, b int, c int);
ALTER TABLE ONLY t ADD CONSTRAINT t_ab UNIQUE (a, b);
ALTER TABLE ONLY t ADD CONSTRAINT t_c UNIQUE (c);`, 'postgresql');
    expect(r.errors).toEqual([]);
    const t = r.tables[0];
    expect(t.uniqueKeys).toHaveLength(1);
    expect(t.uniqueKeys[0].name).toBe('t_ab');
    expect(col(r, 't', 'c').unique).toBe(true);
  });

  it('warns about a CHECK over several columns instead of pinning it on one', async () => {
    const r = await importDDL('CREATE TABLE t (lo int, hi int, CONSTRAINT range_ok CHECK (lo <= hi));', 'mysql');
    expect(r.errors).toEqual([]);
    expect(r.tables[0].columns.every((c) => !c.check)).toBe(true);
    expect(r.warnings.some((w) => w.includes('lo <= hi'))).toBe(true);
  });

  it('keeps a column CHECK over a table CHECK on the same column', async () => {
    const r = await importDDL('CREATE TABLE t (a int CHECK (a > 0), CHECK (a < 100));', 'postgresql');
    expect(col(r, 't', 'a').check).toBe('a > 0');
  });

  it('ignores constraints on tables that are not in the script', async () => {
    const r = await importDDL('CREATE TABLE t (id int); ALTER TABLE ONLY other ADD CONSTRAINT p PRIMARY KEY (id);', 'postgresql');
    expect(r.errors).toEqual([]);
    expect(col(r, 't', 'id').primaryKey).toBe(false);
  });

  it('keeps a default whose text contains "check ("', async () => {
    const r = await importDDL("CREATE TABLE t (id int PRIMARY KEY, note varchar(40) DEFAULT 'pls check (x)');", 'mysql');
    expect(r.errors).toEqual([]);
    expect(col(r, 't', 'note').defaultValue).toBe("'pls check (x)'");
    expect(col(r, 't', 'note').check).toBeUndefined();
  });
});

describe('importDDL — types and identity from dumps', () => {
  it('PostgreSQL: inline nextval default is an identity, not a default', async () => {
    const r = await importDDL("CREATE TABLE t (id integer DEFAULT nextval('t_id_seq'::regclass) NOT NULL);", 'postgresql');
    expect(col(r, 't', 'id').defaultValue).toBeUndefined();
    expect(col(r, 't', 'id').autoIncrement).toBe(true);
  });

  it('PostgreSQL: arrays keep the element type and warn', async () => {
    const r = await importDDL('CREATE TABLE t (tags text[], ids integer[]);', 'postgresql');
    expect(col(r, 't', 'tags').type).toBe('TEXT');
    expect(col(r, 't', 'ids').type).toBe('INT');
    expect(r.warnings.some((w) => w.includes('TEXT[]'))).toBe(true);
  });

  it('PostgreSQL: cast defaults keep the value', async () => {
    const r = await importDDL("CREATE TABLE t (meta jsonb DEFAULT '{}'::jsonb);", 'postgresql');
    expect(col(r, 't', 'meta').defaultValue).toBe("'{}'");
  });

  it('SQL Server: uniqueidentifier survives an export round trip', async () => {
    const r = await importDDL('CREATE TABLE [dbo].[T]([Id] [uniqueidentifier] NOT NULL, [Code] [nvarchar](10) NULL)\nGO', 'mssql');
    expect(r.errors).toEqual([]);
    expect(col(r, 'T', 'Id')).toMatchObject({ type: 'UUID', length: undefined });
    expect(col(r, 'T', 'Code')).toMatchObject({ type: 'NVARCHAR', length: 10 });
    const ddl = exportDDL({ version: '1', tables: r.tables, domains: [], memos: [], createdAt: '', updatedAt: '' }, 'mssql');
    expect(ddl).toMatch(/UNIQUEIDENTIFIER/i);
  });

  it('Oracle: CHAR length semantics', async () => {
    const r = await importDDL('CREATE TABLE "T" ("N" VARCHAR2(20 CHAR) NOT NULL);', 'oracle');
    expect(r.errors).toEqual([]);
    expect(col(r, 'T', 'N')).toMatchObject({ type: 'VARCHAR', length: 20 });
  });

  it('names a quoted table in the parse error', async () => {
    const r = await importDDL('CREATE TABLE "orders" (id int, x int ))) junk;', 'sqlite');
    expect(r.errors.join()).toContain('orders');
  });
});

describe('importDDL — dump keywords used as quoted column names', () => {
  it('Oracle: a quoted "PARALLEL" or "BLOB" column keeps its name', async () => {
    const r = await importDDL('CREATE TABLE "T" ("PARALLEL" NUMBER(1), "BLOB" BLOB, "COMPRESS" VARCHAR2(5 BYTE)) NOCOMPRESS PARALLEL;', 'oracle');
    expect(r.errors).toEqual([]);
    expect(r.tables[0].columns.map((c) => [c.name, c.type])).toEqual([['PARALLEL', 'DECIMAL'], ['BLOB', 'BLOB'], ['COMPRESS', 'VARCHAR']]);
  });
});
