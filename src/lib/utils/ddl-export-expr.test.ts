import { describe, expect, it } from 'vitest';
import type { Column, ColumnType, Dialect, ERDSchema, ForeignKey, ReferentialAction, Table } from '#lib/types/erd.ts';
import { exportDDL } from './ddl-export';
import { checkSql, defaultValueSql, isJsonValidCheck, stripPostgresCasts } from './ddl-export-expr';
import { importDDL } from './ddl-import';

let seq = 0;
function col(name: string, type: ColumnType, extra: Partial<Column> = {}): Column {
  return { id: `c${++seq}`, name, type, nullable: true, primaryKey: false, unique: false, autoIncrement: false, ...extra };
}
function table(name: string, columns: Column[], extra: Partial<Table> = {}): Table {
  return { id: `t${++seq}`, name, columns, foreignKeys: [], uniqueKeys: [], indexes: [], position: { x: 0, y: 0 }, ...extra } as Table;
}
function fk(child: Table, colName: string, parent: Table, parentCol: string, onDelete: ReferentialAction = 'NO ACTION', onUpdate: ReferentialAction = 'NO ACTION'): ForeignKey {
  const f: ForeignKey = {
    id: `f${++seq}`,
    columnIds: [child.columns.find((c) => c.name === colName)!.id],
    referencedTableId: parent.id,
    referencedColumnIds: [parent.columns.find((c) => c.name === parentCol)!.id],
    onDelete, onUpdate,
  };
  child.foreignKeys.push(f);
  return f;
}
const schemaOf = (...tables: Table[]) => ({ tables, domains: [], memos: [] }) as unknown as ERDSchema;
const ALL: Dialect[] = ['postgresql', 'mysql', 'mariadb', 'mssql', 'oracle', 'sqlite', 'h2'];

describe('defaultValueSql', () => {
  it('writes boolean defaults the way each dialect reads them', () => {
    const b = col('b', 'BOOLEAN', { defaultValue: 'true' });
    expect(defaultValueSql(b, 'mssql')).toBe('1');
    expect(defaultValueSql(b, 'oracle')).toBe('1');
    expect(defaultValueSql(b, 'sqlite')).toBe('1');
    expect(defaultValueSql(b, 'postgresql')).toBe('TRUE');
    expect(defaultValueSql(b, 'mysql')).toBe('TRUE');
    expect(defaultValueSql({ ...b, defaultValue: '((0))' }, 'postgresql')).toBe('FALSE');
    expect(defaultValueSql({ ...b, defaultValue: "b'1'" }, 'h2')).toBe('TRUE');
  });

  it('translates "now" for the column type', () => {
    const ts = col('t', 'TIMESTAMP', { defaultValue: 'getdate()' });
    expect(defaultValueSql(ts, 'postgresql')).toBe('CURRENT_TIMESTAMP');
    expect(defaultValueSql(ts, 'mssql')).toBe('SYSDATETIME()');
    expect(defaultValueSql({ ...ts, defaultValue: 'now()' }, 'mssql')).toBe('SYSDATETIME()');
    expect(defaultValueSql({ ...ts, defaultValue: 'SYSDATE' }, 'sqlite')).toBe('CURRENT_TIMESTAMP');
    expect(defaultValueSql({ ...ts, length: 3, defaultValue: 'now()' }, 'mysql')).toBe('CURRENT_TIMESTAMP(3)');
    expect(defaultValueSql({ ...ts, defaultValue: 'sysutcdatetime()' }, 'postgresql')).toBe("(now() AT TIME ZONE 'utc')");
    // MySQL takes CURRENT_TIMESTAMP(n) only as wide as the column; SQLite has no precision
    expect(defaultValueSql({ ...ts, length: 3, defaultValue: 'CURRENT_TIMESTAMP(3)' }, 'sqlite')).toBe('CURRENT_TIMESTAMP');
    const d = col('d', 'DATE', { defaultValue: 'CURRENT_DATE' });
    expect(defaultValueSql(d, 'mysql')).toBe('(CURRENT_DATE)');
    expect(defaultValueSql(d, 'mssql')).toBe('CONVERT(date, GETDATE())');
    expect(defaultValueSql(d, 'oracle')).toBe('CURRENT_DATE');
  });

  it('translates UUID generators', () => {
    const u = col('u', 'UUID', { defaultValue: 'gen_random_uuid()' });
    expect(defaultValueSql(u, 'mssql')).toBe('NEWID()');
    expect(defaultValueSql(u, 'mysql')).toBe('(UUID())');
    expect(defaultValueSql(u, 'oracle')).toBe('SYS_GUID()');
    expect(defaultValueSql({ ...u, defaultValue: 'newid()' }, 'postgresql')).toBe('gen_random_uuid()');
    expect(defaultValueSql({ ...u, defaultValue: 'uuid()' }, 'h2')).toBe('RANDOM_UUID()');
  });

  it('removes PostgreSQL casts outside PostgreSQL and parenthesizes expressions for MySQL / SQLite', () => {
    const s = col('s', 'VARCHAR', { length: 20, defaultValue: "'new'::character varying" });
    expect(defaultValueSql(s, 'mysql')).toBe("'new'");
    expect(defaultValueSql(s, 'postgresql')).toBe("'new'::character varying");
    const n = col('n', 'INT', { defaultValue: '1 + 1' });
    expect(defaultValueSql(n, 'mysql')).toBe('(1 + 1)');
    expect(defaultValueSql(n, 'sqlite')).toBe('(1 + 1)');
    expect(defaultValueSql(n, 'postgresql')).toBe('1 + 1');
    // MySQL takes a literal default on TEXT / JSON only as an expression
    expect(defaultValueSql(col('j', 'JSON', { defaultValue: "'{}'" }), 'mysql')).toBe("('{}')");
    expect(defaultValueSql(col('j', 'JSON', { defaultValue: "'{}'" }), 'mariadb')).toBe("'{}'");
  });

  it('leaves unknown expressions alone', () => {
    expect(defaultValueSql(col('x', 'INT', { defaultValue: 'nextval(\'seq\')' }), 'postgresql')).toBe("nextval('seq')");
    expect(defaultValueSql(col('x', 'INT', {}), 'mysql')).toBeUndefined();
  });
});

describe('checkSql', () => {
  const t = table('t', [col('Total', 'DECIMAL'), col('qty', 'INT'), col('status', 'VARCHAR')]);
  it('quotes column references like the columns, converting foreign quoting', () => {
    expect(checkSql('[Total] >= (0)', t, 'oracle', (n) => `"${n}"`).sql).toBe('"Total" >= (0)');
    expect(checkSql('total >= 0 AND qty > 0', t, 'h2', (n) => `"${n}"`).sql).toBe('"Total" >= 0 AND "qty" > 0');
    expect(checkSql('`qty` > 0', t, 'mssql', (n) => `[${n}]`).sql).toBe('[qty] > 0');
  });
  it('keeps strings, function names and unknown words', () => {
    const r = checkSql("status IN ('qty', 'Total') AND length(status) > 0 AND x > 1", t, 'postgresql', (n) => `"${n}"`);
    expect(r.sql).toBe(`"status" IN ('qty', 'Total') AND length("status") > 0 AND x > 1`);
    expect(r.columns.map((c) => c.name)).toEqual(['status']);
  });
  it('removes PostgreSQL casts elsewhere', () => {
    expect(checkSql('(qty)::numeric >= (0)::numeric', t, 'mysql', (n) => `\`${n}\``).sql).toBe('(`qty`) >= (0)');
    expect(stripPostgresCasts("x = 'a'::character varying(20)")).toBe("x = 'a'");
  });
  it('recognises the MariaDB json_valid check', () => {
    expect(isJsonValidCheck('json_valid(`meta`)')).toBe(true);
    expect(isJsonValidCheck('(json_valid(meta))')).toBe(true);
    expect(isJsonValidCheck('json_valid(meta) and 1')).toBe(false);
  });
});

describe('exportDDL — DDL the target database accepts', () => {
  it('PostgreSQL writes DOUBLE PRECISION', () => {
    expect(exportDDL(schemaOf(table('t', [col('d', 'DOUBLE')])), 'postgresql')).toContain('"d" DOUBLE PRECISION');
  });

  it('SQLite writes foreign keys inside CREATE TABLE', () => {
    const p = table('p', [col('id', 'INT', { primaryKey: true, nullable: false })]);
    const c = table('c', [col('id', 'INT', { primaryKey: true, nullable: false }), col('p_id', 'INT')]);
    fk(c, 'p_id', p, 'id', 'CASCADE');
    const ddl = exportDDL(schemaOf(p, c), 'sqlite');
    expect(ddl).not.toContain('ALTER TABLE');
    expect(ddl).toMatch(/CREATE TABLE "c" \([\s\S]*CONSTRAINT "fk_c_p_id" FOREIGN KEY \("p_id"\) REFERENCES "p" \("id"\) ON DELETE CASCADE[\s\S]*\);/);
  });

  it('Oracle writes DEFAULT before NOT NULL', () => {
    const ddl = exportDDL(schemaOf(table('t', [col('n', 'INT', { nullable: false, defaultValue: '0' })])), 'oracle');
    expect(ddl).toContain('"n" NUMBER(10) DEFAULT 0 NOT NULL');
  });

  it('a CHECK naming other columns becomes a table constraint', () => {
    const t = table('t', [col('lo', 'INT'), col('hi', 'INT', { check: 'hi >= lo' })]);
    const ddl = exportDDL(schemaOf(t), 'oracle');
    expect(ddl).not.toMatch(/"hi" NUMBER\(10\) CHECK/);
    expect(ddl).toContain('  CHECK ("hi" >= "lo")');
  });

  it('drops the MariaDB json_valid CHECK outside MySQL / MariaDB', () => {
    const t = table('t', [col('meta', 'JSON', { check: 'json_valid(`meta`)' })]);
    expect(exportDDL(schemaOf(t), 'postgresql')).not.toContain('json_valid');
    expect(exportDDL(schemaOf(t), 'mariadb')).toContain('json_valid');
  });

  it('writes unbounded text key columns as VARCHAR(255) where keys cannot be unbounded', () => {
    const t = table('t', [col('code', 'TEXT', { primaryKey: true, nullable: false }), col('note', 'TEXT')]);
    expect(exportDDL(schemaOf(t), 'mysql')).toContain('`code` VARCHAR(255) NOT NULL');
    expect(exportDDL(schemaOf(t), 'mysql')).toContain('`note` TEXT');
    expect(exportDDL(schemaOf(t), 'oracle')).toContain('"code" VARCHAR2(255) NOT NULL');
    expect(exportDDL(schemaOf(t), 'postgresql')).toContain('"code" TEXT NOT NULL');
  });

  it('writes an identity DECIMAL(p,0) and the FK columns referencing it as integers', () => {
    const emp = table('emp', [col('id', 'DECIMAL', { length: 6, scale: 0, primaryKey: true, nullable: false, autoIncrement: true })]);
    const dep = table('dep', [col('id', 'INT', { primaryKey: true, nullable: false }), col('manager_id', 'DECIMAL', { length: 6, scale: 0 })]);
    fk(dep, 'manager_id', emp, 'id');
    const my = exportDDL(schemaOf(emp, dep), 'mysql');
    expect(my).toContain('`id` INT NOT NULL AUTO_INCREMENT');
    expect(my).toContain('`manager_id` INT');
    expect(exportDDL(schemaOf(emp, dep), 'postgresql')).toContain('"manager_id" INT,');
    // SQL Server and Oracle number DECIMAL(p,0) themselves
    expect(exportDDL(schemaOf(emp, dep), 'mssql')).toContain('[manager_id] DECIMAL(6,0)');
  });

  it('SQL Server keeps NO ACTION where a cascade would close a cycle or a second path', () => {
    const a = table('a', [col('id', 'INT', { primaryKey: true, nullable: false }), col('parent_id', 'INT')]);
    fk(a, 'parent_id', a, 'id', 'CASCADE');
    const b = table('b', [col('id', 'INT', { primaryKey: true, nullable: false })]);
    const c = table('c', [col('id', 'INT', { primaryKey: true, nullable: false }), col('b_id', 'INT')]);
    const d = table('d', [col('id', 'INT', { primaryKey: true, nullable: false }), col('b_id', 'INT'), col('c_id', 'INT')]);
    fk(c, 'b_id', b, 'id', 'CASCADE');
    fk(d, 'c_id', c, 'id', 'CASCADE');
    fk(d, 'b_id', b, 'id', 'SET NULL');
    const ddl = exportDDL(schemaOf(a, b, c, d), 'mssql');
    expect(ddl).toMatch(/-- ON DELETE CASCADE written as NO ACTION[^\n]*\nALTER TABLE \[a\]/);
    expect(ddl).toMatch(/\[fk_c_b_id\][\s\S]*?ON DELETE CASCADE/);
    expect(ddl).toMatch(/\[fk_d_c_id\][\s\S]*?ON DELETE CASCADE/);
    expect(ddl).toMatch(/-- ON DELETE SET NULL written as NO ACTION[^\n]*\nALTER TABLE \[d\]\n {2}ADD CONSTRAINT \[fk_d_b_id\]/);
    // the other dialects keep the actions
    expect(exportDDL(schemaOf(a, b, c, d), 'postgresql')).not.toContain('written as NO ACTION');
  });

  it('schemas: CREATE SCHEMA for MySQL, GRANT REFERENCES for Oracle, foreign defaults unqualified', () => {
    const p = table('p', [col('id', 'INT', { primaryKey: true, nullable: false })]);
    const c = table('c', [col('id', 'INT', { primaryKey: true, nullable: false }), col('p_id', 'INT')], { schema: 'sales' });
    const pub = table('pub', [col('id', 'INT', { primaryKey: true, nullable: false })], { schema: 'public' });
    fk(c, 'p_id', p, 'id');
    const s = schemaOf(p, c, pub);
    const my = exportDDL(s, 'mysql');
    expect(my).toContain('CREATE SCHEMA IF NOT EXISTS `sales`;');
    expect(my).toContain('-- NOTE: tables in a schema reference tables without one');
    expect(my).toContain('CREATE TABLE `pub`');
    expect(exportDDL(s, 'postgresql')).toContain('CREATE TABLE "public"."pub"');
    expect(exportDDL(s, 'oracle')).toContain('GRANT REFERENCES ON "p" TO "sales";');
    expect(exportDDL(s, 'h2')).toContain('REFERENCES "PUBLIC"."p" ("id")');
  });

  it('every dialect gets TRUE / FALSE / now() / uuid defaults it can run', () => {
    const t = table('t', [
      col('b', 'BOOLEAN', { defaultValue: 'TRUE' }),
      col('ts', 'TIMESTAMP', { defaultValue: 'now()' }),
      col('u', 'UUID', { defaultValue: 'gen_random_uuid()' }),
    ]);
    for (const d of ALL) {
      const ddl = exportDDL(schemaOf(t), d);
      if (d !== 'postgresql') expect(ddl, d).not.toContain('gen_random_uuid');
      if (d === 'mssql') expect(ddl).not.toMatch(/DEFAULT \(TRUE\)|now\(\)/);
    }
  });
});

describe('import normalization', () => {
  it('removes PostgreSQL casts from CHECK expressions', async () => {
    const r = await importDDL('CREATE TABLE t (amount numeric(10,2) CONSTRAINT c CHECK ((amount >= (0)::numeric)));', 'postgresql');
    expect(r.tables[0].columns[0].check).toBe('amount >= (0)');
  });
  it('drops the MariaDB json_valid CHECK of a JSON column', async () => {
    const r = await importDDL('CREATE TABLE t (meta longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(`meta`)));', 'mariadb');
    const meta = r.tables[0].columns[0];
    expect(meta.check).toBeUndefined();
    expect(meta.type).toBe('JSON');
  });
});
