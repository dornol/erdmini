import type { Dialect } from '#lib/types/erd.ts';
import { q, kw, type DDLExportOptions } from '#lib/utils/ddl-export.ts';

/**
 * Statements dropping a constraint or index found by what it is — table,
 * kind, columns (as a set), referenced table — in the database's catalog.
 * A name cannot be relied on: databases name unnamed constraints themselves
 * (users_pkey, PK__users__3213E83F, SYS_C008123), imports keep the source's
 * names, and a rename leaves the old table name in them. Each dialect runs
 * the lookup in its own procedural form; nothing is dropped when nothing
 * matches. H2 has no dynamic SQL: there the name the export gave is used,
 * and SQLite rebuilds tables instead (migration-sql.ts).
 */

export interface DropTarget {
  name: string;
  schema?: string;
  /** The table as the statements name it (qualified and quoted). */
  sql: string;
}

const lit = (s: string) => s.replace(/'/g, "''");
/** Column set as compared in the catalogs: sorted by code point, comma separated. */
const colSet = (cols: string[]) => lit([...cols].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(','));

type Kind = 'pk' | 'unique' | 'check' | 'fk' | 'default';

export function keyDropSql(
  dialect: Dialect, kind: Kind, t: DropTarget, cols: string[], ref: DropTarget | undefined,
  h2Name: string | undefined, qs: DDLExportOptions['quoteStyle'],
): string {
  switch (dialect) {
    case 'postgresql': return pgDrop(kind, t, cols, ref);
    case 'mysql': case 'mariadb': return myDrop(kind, t, cols, ref, dialect === 'mariadb');
    case 'mssql': return msDrop(kind, t, cols, ref);
    case 'oracle': return oraDrop(kind, t, cols, ref);
    default: // h2
      if (kind === 'pk') return `ALTER TABLE ${t.sql} DROP PRIMARY KEY;`;
      if (kind === 'default') return '';
      return `ALTER TABLE ${t.sql} DROP CONSTRAINT ${q(h2Name ?? '', qs)};`;
  }
}

export function indexDropSql(
  dialect: Dialect, t: DropTarget, cols: string[], unique: boolean, name: string,
  qs: DDLExportOptions['quoteStyle'], up: boolean,
): string {
  const set = colSet(cols);
  switch (dialect) {
    case 'postgresql':
      return `DO $$ DECLARE r record; BEGIN FOR r IN SELECT i.indexrelid::regclass AS ix FROM pg_index i WHERE i.indrelid = '${lit(t.sql)}'::regclass`
        + ` AND i.indisunique = ${unique} AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid)`
        + ` AND ${pgCols('i.indrelid', 'i.indkey')} = '${set}' LOOP EXECUTE format('DROP INDEX %s', r.ix); END LOOP; END $$;`;
    case 'mysql': case 'mariadb':
      return myRun(`SELECT CONCAT('ALTER TABLE ${lit(t.sql)} DROP INDEX \`', index_name, '\`') FROM information_schema.statistics`
        + ` WHERE ${mySchema(t)} AND table_name = '${lit(t.name)}' AND non_unique = ${unique ? 0 : 1} AND index_name <> 'PRIMARY'`
        + ` AND index_name NOT IN (SELECT constraint_name FROM information_schema.table_constraints WHERE ${mySchema(t)} AND table_name = '${lit(t.name)}' AND constraint_type = 'UNIQUE')`
        + ` GROUP BY index_name HAVING GROUP_CONCAT(column_name ORDER BY CAST(column_name AS BINARY) SEPARATOR ',') = '${set}'`);
    case 'mssql':
      return msRun(`N'DROP INDEX ' + QUOTENAME(i.name) + N' ON ${lit(t.sql)}' FROM sys.indexes i`
        + ` WHERE i.object_id = OBJECT_ID(N'${lit(t.sql)}') AND i.is_primary_key = 0 AND i.is_unique_constraint = 0 AND i.is_unique = ${unique ? 1 : 0}`
        + ` AND ${msIndexCols('i.object_id', 'i.index_id')} = N'${set}'`);
    case 'oracle':
      return oraRun(`SELECT 'DROP INDEX "' || i.owner || '"."' || i.index_name || '"' AS s FROM all_indexes i`
        + ` WHERE i.owner = ${oraOwner(t)} AND i.table_name = '${lit(t.name)}' AND i.uniqueness = '${unique ? 'UNIQUE' : 'NONUNIQUE'}'`
        + ` AND NOT EXISTS (SELECT 1 FROM all_constraints c WHERE c.owner = i.owner AND c.index_name = i.index_name)`
        + ` AND (SELECT LISTAGG(ic.column_name, ',') WITHIN GROUP (ORDER BY ic.column_name) FROM all_ind_columns ic WHERE ic.index_owner = i.owner AND ic.index_name = i.index_name) = '${set}'`);
    case 'h2': {
      const schema = t.schema ? `${q(t.schema, qs)}.` : '';
      return `${kw('DROP INDEX', up)} ${schema}${q(name, qs)};`;
    }
    default: // sqlite: index names are per database
      return `${kw('DROP INDEX', up)} ${q(name, qs)};`;
  }
}

// ── PostgreSQL: a DO block over pg_constraint ──

const pgCols = (rel: string, attnums: string) =>
  `(SELECT string_agg(a.attname::text, ',' ORDER BY a.attname::text COLLATE "C") FROM pg_attribute a WHERE a.attrelid = ${rel} AND a.attnum = ANY (${attnums}))`;

function pgDrop(kind: Kind, t: DropTarget, cols: string[], ref?: DropTarget): string {
  if (kind === 'default') return '';
  const where = {
    pk: `c.contype = 'p'`,
    unique: `c.contype = 'u' AND ${pgCols('c.conrelid', 'c.conkey')} = '${colSet(cols)}'`,
    check: `c.contype = 'c' AND ${pgCols('c.conrelid', 'c.conkey')} = '${colSet(cols)}'`,
    fk: `c.contype = 'f' AND c.confrelid = '${lit(ref?.sql ?? '')}'::regclass AND ${pgCols('c.conrelid', 'c.conkey')} = '${colSet(cols)}'`,
  }[kind];
  return `DO $$ DECLARE r record; BEGIN FOR r IN SELECT c.conname FROM pg_constraint c WHERE c.conrelid = '${lit(t.sql)}'::regclass AND ${where}`
    + ` LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', '${lit(t.sql)}', r.conname); END LOOP; END $$;`;
}

// ── MySQL / MariaDB: a statement built from information_schema, run by PREPARE ──

const mySchema = (t: DropTarget, col = 'table_schema') => `${col} = ${t.schema ? `'${lit(t.schema)}'` : 'DATABASE()'}`;
// MySQL's PREPARE takes a literal or a variable only
const myRun = (select: string) =>
  `SET @ddl = IFNULL((${select} LIMIT 1), 'DO 0');\nPREPARE ddl FROM @ddl;\nEXECUTE ddl;\nDEALLOCATE PREPARE ddl;`;

function myDrop(kind: Kind, t: DropTarget, cols: string[], ref?: DropTarget, mariadb = false): string {
  const set = colSet(cols);
  const table = `table_name = '${lit(t.name)}'`;
  switch (kind) {
    case 'pk': return `ALTER TABLE ${t.sql} DROP PRIMARY KEY;`;
    case 'default': return '';
    case 'unique':
      return myRun(`SELECT CONCAT('ALTER TABLE ${lit(t.sql)} DROP INDEX \`', index_name, '\`') FROM information_schema.statistics`
        + ` WHERE ${mySchema(t)} AND ${table} AND non_unique = 0 AND index_name <> 'PRIMARY'`
        + ` GROUP BY index_name HAVING GROUP_CONCAT(column_name ORDER BY CAST(column_name AS BINARY) SEPARATOR ',') = '${set}'`);
    case 'check':
      return myRun(`SELECT CONCAT('ALTER TABLE ${lit(t.sql)} DROP CONSTRAINT \`', tc.constraint_name, '\`')`
        + ` FROM information_schema.table_constraints tc JOIN information_schema.check_constraints cc`
        + ` ON cc.constraint_schema = tc.constraint_schema AND cc.constraint_name = tc.constraint_name`
        + ` WHERE ${mySchema(t, 'tc.table_schema')} AND tc.${table} AND tc.constraint_type = 'CHECK' AND cc.check_clause LIKE '%\`${lit(cols[0])}\`%'`
        // MariaDB: a column-level CHECK goes with MODIFY COLUMN (migration-sql.ts), not DROP CONSTRAINT
        + (mariadb ? ` AND cc.table_name = tc.table_name AND cc.level = 'Table'` : ''));
    case 'fk': {
      // the index MySQL made for the FK goes with it (a fresh build has none once the FK is gone)
      const find = `SELECT constraint_name FROM information_schema.key_column_usage`
        + ` WHERE ${mySchema(t)} AND ${table} AND referenced_table_name = '${lit(ref?.name ?? '')}'`
        + ` GROUP BY constraint_name HAVING GROUP_CONCAT(column_name ORDER BY CAST(column_name AS BINARY) SEPARATOR ',') = '${set}' LIMIT 1`;
      return `SET @fk = (${find});\n`
        + myRun(`SELECT CONCAT('ALTER TABLE ${lit(t.sql)} DROP FOREIGN KEY \`', @fk, '\`') FROM DUAL WHERE @fk IS NOT NULL`) + '\n'
        + myRun(`SELECT CONCAT('ALTER TABLE ${lit(t.sql)} DROP INDEX \`', index_name, '\`') FROM information_schema.statistics`
          + ` WHERE ${mySchema(t)} AND ${table} AND index_name = @fk`);
    }
  }
}

// ── SQL Server: a statement selected into @ddl (declared once per script), run by sp_executesql ──

const msRun = (select: string) => `SET @ddl = NULL;\nSELECT TOP 1 @ddl = ${select};\nIF @ddl IS NOT NULL EXEC sp_executesql @ddl;`;
const msIndexCols = (obj: string, idx: string) =>
  `(SELECT STRING_AGG(c.name, ',') WITHIN GROUP (ORDER BY c.name COLLATE Latin1_General_BIN2) FROM sys.index_columns ic`
  + ` JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id WHERE ic.object_id = ${obj} AND ic.index_id = ${idx} AND ic.is_included_column = 0)`;

function msDrop(kind: Kind, t: DropTarget, cols: string[], ref?: DropTarget): string {
  const obj = `OBJECT_ID(N'${lit(t.sql)}')`;
  const dropIt = (name: string) => `N'ALTER TABLE ${lit(t.sql)} DROP CONSTRAINT ' + QUOTENAME(${name})`;
  const colId = (c: string) => `COLUMNPROPERTY(${obj}, N'${lit(c)}', 'ColumnId')`;
  switch (kind) {
    case 'pk':
      return msRun(`${dropIt('kc.name')} FROM sys.key_constraints kc WHERE kc.parent_object_id = ${obj} AND kc.type = 'PK'`);
    case 'unique':
      return msRun(`${dropIt('kc.name')} FROM sys.key_constraints kc WHERE kc.parent_object_id = ${obj} AND kc.type = 'UQ'`
        + ` AND ${msIndexCols('kc.parent_object_id', 'kc.unique_index_id')} = N'${colSet(cols)}'`);
    case 'check':
      return msRun(`${dropIt('ck.name')} FROM sys.check_constraints ck WHERE ck.parent_object_id = ${obj}`
        + ` AND (ck.parent_column_id = ${colId(cols[0])} OR (ck.parent_column_id = 0 AND CHARINDEX(N'${lit(`[${cols[0]}]`)}', ck.definition) > 0))`);
    case 'default':
      return msRun(`${dropIt('dc.name')} FROM sys.default_constraints dc WHERE dc.parent_object_id = ${obj} AND dc.parent_column_id = ${colId(cols[0])}`);
    case 'fk':
      return msRun(`${dropIt('f.name')} FROM sys.foreign_keys f WHERE f.parent_object_id = ${obj} AND f.referenced_object_id = OBJECT_ID(N'${lit(ref?.sql ?? '')}')`
        + ` AND (SELECT STRING_AGG(COL_NAME(fc.parent_object_id, fc.parent_column_id), ',') WITHIN GROUP (ORDER BY COL_NAME(fc.parent_object_id, fc.parent_column_id) COLLATE Latin1_General_BIN2)`
        + ` FROM sys.foreign_key_columns fc WHERE fc.constraint_object_id = f.object_id) = N'${colSet(cols)}'`);
  }
}

// ── Oracle: a PL/SQL loop over all_constraints ──

const oraOwner = (t: DropTarget) => (t.schema ? `'${lit(t.schema)}'` : 'USER');
const oraRun = (select: string) => `BEGIN\n  FOR r IN (${select}) LOOP EXECUTE IMMEDIATE r.s; END LOOP;\nEND;\n/`;

function oraDrop(kind: Kind, t: DropTarget, cols: string[], ref?: DropTarget): string {
  if (kind === 'pk') return `ALTER TABLE ${t.sql} DROP PRIMARY KEY;`;
  if (kind === 'default') return '';
  const consCols = `(SELECT LISTAGG(cc.column_name, ',') WITHIN GROUP (ORDER BY cc.column_name) FROM all_cons_columns cc WHERE cc.owner = c.owner AND cc.constraint_name = c.constraint_name)`;
  const where = {
    unique: `c.constraint_type = 'U'`,
    check: `c.constraint_type = 'C' AND c.search_condition_vc NOT LIKE '% IS NOT NULL'`,
    fk: `c.constraint_type = 'R' AND (SELECT r.table_name FROM all_constraints r WHERE r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name) = '${lit(ref?.name ?? '')}'`,
  }[kind];
  return oraRun(`SELECT 'ALTER TABLE ${lit(t.sql)} DROP CONSTRAINT "' || c.constraint_name || '"' AS s FROM all_constraints c`
    + ` WHERE c.owner = ${oraOwner(t)} AND c.table_name = '${lit(t.name)}' AND ${where} AND ${consCols} = '${colSet(cols)}'`);
}
