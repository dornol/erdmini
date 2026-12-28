import type { Column, ColumnDomain, Dialect, ERDSchema, ForeignKey, ReferentialAction, Table } from '#lib/types/erd.ts';
import { UNSIGNED_TYPES } from '#lib/types/erd.ts';
import { isMaxLength, withoutMaxLength } from './column-length';
import { checkSql, defaultValueSql, isJsonValidCheck } from './ddl-export-expr';

export interface DDLExportOptions {
  indent: '2spaces' | '4spaces' | 'tab';
  quoteStyle: 'none' | 'backtick' | 'double' | 'bracket';
  includeComments: boolean;
  includeIndexes: boolean;
  includeForeignKeys: boolean;
  includeDomains: boolean;
  upperCaseKeywords: boolean;
  dbObjectIds?: string[];
}

export function getDefaultQuoteStyle(dialect: Dialect): DDLExportOptions['quoteStyle'] {
  if (dialect === 'mysql' || dialect === 'mariadb') return 'backtick';
  if (dialect === 'mssql') return 'bracket';
  return 'double';
}

export const DEFAULT_DDL_OPTIONS: DDLExportOptions = {
  indent: '2spaces',
  quoteStyle: 'backtick',
  includeComments: true,
  includeIndexes: true,
  includeForeignKeys: true,
  includeDomains: true,
  upperCaseKeywords: true,
};

export function getIndent(indent: DDLExportOptions['indent']): string {
  if (indent === '4spaces') return '    ';
  if (indent === 'tab') return '\t';
  return '  ';
}

export function q(name: string, style: DDLExportOptions['quoteStyle']): string {
  if (style === 'none') return name;
  if (style === 'backtick') return `\`${name.replace(/`/g, '``')}\``;
  if (style === 'bracket') return `[${name.replace(/\]/g, ']]')}]`;
  return `"${name.replace(/"/g, '""')}"`; // double
}

/**
 * ` ON DELETE … ON UPDATE …` for a foreign key, in what the dialect accepts:
 * SQL Server has no RESTRICT (NO ACTION is its equivalent), and Oracle only
 * knows ON DELETE CASCADE / SET NULL, with no ON UPDATE at all — leaving the
 * clause out there means NO ACTION.
 */
export function referentialActionsSql(fk: Pick<ForeignKey, 'onDelete' | 'onUpdate'>, dialect: Dialect, upper: boolean): string {
  const action = (a: ReferentialAction) => (dialect === 'mssql' && a === 'RESTRICT' ? 'NO ACTION' : a);
  if (dialect === 'oracle') {
    return fk.onDelete === 'CASCADE' || fk.onDelete === 'SET NULL' ? ` ${kw('ON DELETE', upper)} ${kw(fk.onDelete, upper)}` : '';
  }
  return ` ${kw('ON DELETE', upper)} ${kw(action(fk.onDelete), upper)} ${kw('ON UPDATE', upper)} ${kw(action(fk.onUpdate), upper)}`;
}

/** `DEFAULT …` for a column, translated for the dialect (SQL Server keeps its parentheses). */
export function defaultSql(col: Column, dialect: Dialect, upper: boolean): string | undefined {
  const value = defaultValueSql(col, dialect);
  if (value === undefined) return undefined;
  return dialect === 'mssql' && !value.startsWith('(') ? `${kw('DEFAULT', upper)} (${value})` : `${kw('DEFAULT', upper)} ${value}`;
}

/**
 * Unbounded text and binary columns (TEXT, CLOB, NVARCHAR(MAX), BLOB) cannot be
 * key columns in MySQL / MariaDB / SQL Server / Oracle / H2; a PK, UNIQUE,
 * index or FK column of that kind is written as a 255-wide string instead.
 */
function keyableColumn(col: Column, dialect: Dialect): Column {
  if (dialect === 'postgresql' || dialect === 'sqlite') return col;
  if (col.type === 'TEXT') return { ...col, type: 'VARCHAR', length: 255 };
  if (col.type === 'NTEXT') return { ...col, type: 'NVARCHAR', length: 255 };
  if (col.type === 'BLOB') return { ...col, type: 'VARBINARY', length: 255 };
  if (isMaxLength(col)) return { ...col, length: 255 };
  return col;
}

interface ExportPlan {
  /** Identity columns on DECIMAL(p,0) (Oracle NUMBER), and the FK columns referencing them, written as integers. */
  integerColumns: Map<string, 'INT' | 'BIGINT'>;
  /** SQL Server: referential actions dropped to NO ACTION, by FK id. */
  downgraded: Map<string, { onDelete?: ReferentialAction; onUpdate?: ReferentialAction }>;
}
const plans = new WeakMap<Table[], Map<Dialect, ExportPlan>>();

/** Decisions that span tables, computed once per export. */
function exportPlan(allTables: Table[], dialect: Dialect): ExportPlan {
  let byDialect = plans.get(allTables);
  if (!byDialect) plans.set(allTables, (byDialect = new Map()));
  let plan = byDialect.get(dialect);
  if (!plan) byDialect.set(dialect, (plan = { integerColumns: integerColumns(allTables, dialect), downgraded: cascadeConflicts(allTables, dialect) }));
  return plan;
}

/**
 * Only SQL Server and Oracle number a DECIMAL(p,0) column themselves: MySQL's
 * AUTO_INCREMENT, PostgreSQL's SERIAL and SQLite's AUTOINCREMENT want an
 * integer, and a PostgreSQL FK between NUMERIC and INTEGER cannot be built.
 */
function integerColumns(allTables: Table[], dialect: Dialect): Map<string, 'INT' | 'BIGINT'> {
  const result = new Map<string, 'INT' | 'BIGINT'>();
  if (dialect === 'mssql' || dialect === 'oracle') return result;
  for (const t of allTables) {
    for (const c of t.columns) {
      if (c.autoIncrement && (c.type === 'DECIMAL' || c.type === 'NUMERIC') && !c.scale) {
        result.set(c.id, typeof c.length === 'number' && c.length <= 9 ? 'INT' : 'BIGINT');
      }
    }
  }
  if (result.size === 0) return result;
  for (let changed = true; changed;) {
    changed = false;
    for (const t of allTables) {
      for (const fk of t.foreignKeys) {
        fk.referencedColumnIds.forEach((refId, i) => {
          const type = result.get(refId);
          const own = fk.columnIds[i];
          if (type && own && result.get(own) !== type && !result.has(own)) { result.set(own, type); changed = true; }
        });
      }
    }
  }
  return result;
}

/**
 * SQL Server refuses a cascading action (CASCADE, SET NULL) that would close a
 * cycle — a self-reference included — or give a table two cascade paths from
 * the same ancestor. Those keep NO ACTION, with a note in the script.
 */
function cascadeConflicts(allTables: Table[], dialect: Dialect): ExportPlan['downgraded'] {
  const result: ExportPlan['downgraded'] = new Map();
  if (dialect !== 'mssql') return result;
  for (const kind of ['onDelete', 'onUpdate'] as const) {
    const down = new Map<string, Set<string>>();
    const up = new Map<string, Set<string>>();
    const walk = (graph: Map<string, Set<string>>, from: string) => {
      const seen = new Set<string>([from]);
      const stack = [from];
      while (stack.length) for (const n of graph.get(stack.pop()!) ?? []) if (!seen.has(n)) { seen.add(n); stack.push(n); }
      return seen;
    };
    for (const t of allTables) {
      for (const fk of t.foreignKeys) {
        const action = fk[kind];
        if (action !== 'CASCADE' && action !== 'SET NULL') continue;
        const parent = fk.referencedTableId, child = t.id;
        const ancestors = walk(up, parent);
        const descendants = walk(down, child);
        const conflict = ancestors.has(child) || [...ancestors].some((a) => [...walk(down, a)].some((d) => descendants.has(d)));
        if (conflict) {
          result.set(fk.id, { ...result.get(fk.id), [kind]: action });
          continue;
        }
        if (!down.has(parent)) down.set(parent, new Set());
        down.get(parent)!.add(child);
        if (!up.has(child)) up.set(child, new Set());
        up.get(child)!.add(parent);
      }
    }
  }
  return result;
}

/**
 * The column as the export writes it: identity DECIMAL(p,0) as an integer,
 * unbounded key columns as bounded strings. Migration SQL compares and writes
 * these, so that it ends where a fresh export starts.
 */
export function writtenColumn(col: Column, table: Table, allTables: Table[], dialect: Dialect): Column {
  const intType = exportPlan(allTables, dialect).integerColumns.get(col.id);
  if (intType) return { ...col, type: intType, length: undefined, scale: undefined };
  return keyColumnIds(table, allTables).has(col.id) ? keyableColumn(col, dialect) : col;
}

/** The ON DELETE / ON UPDATE actions a foreign key is written with: SQL Server's cascade conflicts become NO ACTION. */
export function writtenReferentialActions(fk: ForeignKey, allTables: Table[], dialect: Dialect): { onDelete: ReferentialAction; onUpdate: ReferentialAction } {
  const dropped = exportPlan(allTables, dialect).downgraded.get(fk.id);
  return { onDelete: dropped?.onDelete ? 'NO ACTION' : fk.onDelete, onUpdate: dropped?.onUpdate ? 'NO ACTION' : fk.onUpdate };
}

/** The longest identifier each database takes, in bytes: MySQL / MariaDB refuse a longer one, PostgreSQL cuts it. */
export const IDENTIFIER_LIMIT: Record<Dialect, number> = { mysql: 64, mariadb: 64, postgresql: 63, mssql: 128, oracle: 128, h2: 256, sqlite: 256 };

const utf8Length = (s: string) => new TextEncoder().encode(s).length;

/**
 * A generated name made to fit the dialect: too long, it keeps its start and ends in
 * _ + 8 hex digits of a hash of the whole name, so two long names stay apart and an
 * export gives the same name every time. No dialect: the name as it is.
 */
export function fitIdentifier(name: string, dialect?: Dialect): string {
  if (!dialect || utf8Length(name) <= IDENTIFIER_LIMIT[dialect]) return name;
  let h = 0x811c9dc5; // FNV-1a
  for (const ch of name) h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
  const suffix = `_${h.toString(16).padStart(8, '0')}`;
  const chars = Array.from(name);
  while (chars.length && utf8Length(chars.join('')) + suffix.length > IDENTIFIER_LIMIT[dialect]) chars.pop();
  return chars.join('').replace(/_+$/, '') + suffix;
}

/** Names of constraints and indexes the model does not name (fitted to the dialect when given). */
export const defaultConstraintName = (prefix: 'fk' | 'uq' | 'idx' | 'ck', tableName: string, columnNames: string[], dialect?: Dialect) =>
  fitIdentifier(`${prefix}_${tableName}_${columnNames.join('_')}`, dialect);
export const uniqueConstraintName = (tableName: string, columnNames: string[], dialect?: Dialect) => defaultConstraintName('uq', tableName, columnNames, dialect);
export const checkConstraintName = (tableName: string, columnName: string, dialect?: Dialect) => defaultConstraintName('ck', tableName, [columnName], dialect);

/**
 * H2 cannot drop a constraint it named itself from a script (it has no
 * dynamic SQL), so UNIQUE and CHECK constraints are named there; the other
 * databases find them by their columns and keep their own names.
 */
function constraintPrefix(dialect: Dialect, name: string, opts: DDLExportOptions): string {
  return dialect === 'h2' ? `${kw('CONSTRAINT', opts.upperCaseKeywords)} ${q(name, opts.quoteStyle)} ` : '';
}

function keyColumnIds(table: Table, allTables: Table[]): Set<string> {
  const ids = new Set<string>();
  for (const c of table.columns) if (c.primaryKey || c.unique) ids.add(c.id);
  for (const uk of table.uniqueKeys ?? []) uk.columnIds.forEach((id) => ids.add(id));
  for (const ix of table.indexes ?? []) ix.columnIds.forEach((id) => ids.add(id));
  for (const fk of table.foreignKeys) fk.columnIds.forEach((id) => ids.add(id));
  for (const other of allTables) for (const fk of other.foreignKeys) if (fk.referencedTableId === table.id) fk.referencedColumnIds.forEach((id) => ids.add(id));
  return ids;
}

/** `ON UPDATE …` for a column: only MySQL and MariaDB have it (elsewhere it takes a trigger). */
export function onUpdateSql(col: Pick<Column, 'onUpdate'>, dialect: Dialect, upper: boolean): string | undefined {
  if (!col.onUpdate?.trim() || (dialect !== 'mysql' && dialect !== 'mariadb')) return undefined;
  return `${kw('ON UPDATE', upper)} ${col.onUpdate.trim()}`;
}

export function kw(keyword: string, upper: boolean): string {
  return upper ? keyword.toUpperCase() : keyword.toLowerCase();
}

export function columnTypeSql(col: Column, dialect: Dialect, upper: boolean, tableName?: string): string {
  if (col.unsigned && (dialect === 'mysql' || dialect === 'mariadb') && UNSIGNED_TYPES.has(col.type)) {
    return `${columnTypeSql({ ...col, unsigned: false }, dialect, upper, tableName)} ${kw('UNSIGNED', upper)}`;
  }
  // VARCHAR(MAX) & co. exist only in SQL Server; elsewhere use the unbounded type of the same kind
  if (isMaxLength(col) && dialect !== 'mssql') {
    if ((dialect === 'mysql' || dialect === 'mariadb') && col.type !== 'VARBINARY') return kw('LONGTEXT', upper);
    return columnTypeSql(withoutMaxLength(col), dialect, upper, tableName);
  }
  const len = col.length ? `(${col.length})` : '';
  // fractional-second precision for MySQL / MariaDB / PostgreSQL (0–6; SQL Server's datetime2(7) is clamped)
  const fsp = typeof col.length === 'number' ? `(${Math.min(col.length, 6)})` : '';
  const decimalLen = col.length
    ? `(${col.length}${col.scale != null ? `,${col.scale}` : ''})`
    : '';

  const enumList = col.enumValues?.length ? `(${col.enumValues.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ')})` : '';

  if (dialect === 'mysql' || dialect === 'mariadb') {
    if (col.autoIncrement && (col.type === 'BIGINT' || col.type === 'INT')) return kw(col.type, upper);
    if (col.type === 'ENUM') return `${kw('ENUM', upper)}${enumList || "('value')"}`;
    if (col.type === 'NVARCHAR') return `${kw('VARCHAR', upper)}${len || '(255)'}`;
    if (col.type === 'NCHAR') return `${kw('CHAR', upper)}${len || '(255)'}`;
    if (col.type === 'NTEXT') return kw('TEXT', upper);
    if (col.type === 'VARCHAR' || col.type === 'CHAR') return `${kw(col.type, upper)}${len || '(255)'}`;
    if (col.type === 'DECIMAL' || col.type === 'NUMERIC') return `${kw('DECIMAL', upper)}${decimalLen || '(10,2)'}`;
    if (col.type === 'UUID') return `${kw('CHAR', upper)}(36)`;
    if (col.type === 'REAL') return kw('FLOAT', upper);
    if (col.type === 'BIT') return kw('BIT', upper);
    if (col.type === 'TIME') return col.length != null ? `${kw('TIME', upper)}(${col.length})` : kw('TIME', upper);
    if (col.type === 'YEAR') return kw('YEAR', upper);
    // a DEFAULT / ON UPDATE CURRENT_TIMESTAMP(n) must match the column's precision
    if (col.type === 'DATETIME' || col.type === 'TIMESTAMP') return `${kw(col.type, upper)}${fsp}`;
    if (col.type === 'DATETIMEOFFSET') return `${kw('TIMESTAMP', upper)}${fsp}`;
    if (col.type === 'INTERVAL') return `${kw('VARCHAR', upper)}(64)`;
    if (col.type === 'MONEY') return `${kw('DECIMAL', upper)}(19,4)`;
    if (col.type === 'JSONB') return kw('JSON', upper);
    if (col.type === 'BINARY') return `${kw('BINARY', upper)}${len || '(255)'}`;
    if (col.type === 'VARBINARY') return `${kw('VARBINARY', upper)}${len || '(255)'}`;
    if (col.type === 'BLOB') return kw('LONGBLOB', upper);
    return kw(col.type, upper);
  }

  if (dialect === 'postgresql') {
    if (col.autoIncrement) return kw(col.type === 'BIGINT' ? 'BIGSERIAL' : col.type === 'SMALLINT' ? 'SMALLSERIAL' : 'SERIAL', upper);
    if (col.type === 'ENUM') return col.enumValues?.length && tableName ? `${tableName}_${col.name}_enum` : `${kw('VARCHAR', upper)}(255)`;
    if (col.type === 'NVARCHAR') return `${kw('VARCHAR', upper)}${len || '(255)'}`;
    if (col.type === 'NCHAR') return `${kw('CHAR', upper)}${len || '(255)'}`;
    if (col.type === 'NTEXT') return kw('TEXT', upper);
    if (col.type === 'VARCHAR' || col.type === 'CHAR') return `${kw(col.type, upper)}${len || '(255)'}`;
    if (col.type === 'DATETIME' || col.type === 'TIMESTAMP') return `${kw('TIMESTAMP', upper)}${fsp}`;
    if (col.type === 'DATETIMEOFFSET') return `${kw('TIMESTAMP', upper)}${fsp} ${kw('WITH TIME ZONE', upper)}`;
    if (col.type === 'YEAR') return kw('SMALLINT', upper);
    if (col.type === 'INTERVAL') return kw('INTERVAL', upper);
    if (col.type === 'MONEY') return kw('MONEY', upper);
    if (col.type === 'JSONB') return kw('JSONB', upper);
    if (col.type === 'DECIMAL' || col.type === 'NUMERIC') return `${kw('NUMERIC', upper)}${decimalLen || '(10,2)'}`;
    if (col.type === 'REAL') return kw('REAL', upper);
    if (col.type === 'DOUBLE') return kw('DOUBLE PRECISION', upper);
    if (col.type === 'TINYINT' || col.type === 'MEDIUMINT') return kw('INTEGER', upper);
    if (col.type === 'BIT') return kw('BOOLEAN', upper);
    if (col.type === 'TIME') return col.length != null ? `${kw('TIME', upper)}(${col.length})` : kw('TIME', upper);
    if (col.type === 'BINARY' || col.type === 'VARBINARY') return kw('BYTEA', upper);
    if (col.type === 'BLOB') return kw('BYTEA', upper);
    return kw(col.type, upper);
  }

  if (dialect === 'sqlite') {
    if (col.type === 'INT' || col.type === 'BIGINT' || col.type === 'SMALLINT' || col.type === 'TINYINT' || col.type === 'MEDIUMINT' || col.type === 'BOOLEAN' || col.type === 'BIT' || col.type === 'YEAR') return kw('INTEGER', upper);
    if (col.type === 'DECIMAL' || col.type === 'NUMERIC' || col.type === 'FLOAT' || col.type === 'DOUBLE' || col.type === 'REAL' || col.type === 'MONEY') return kw('REAL', upper);
    if (col.type === 'BINARY' || col.type === 'VARBINARY' || col.type === 'BLOB') return kw('BLOB', upper);
    return kw('TEXT', upper);
  }

  if (dialect === 'oracle') {
    if (col.type === 'INT' || col.type === 'MEDIUMINT') return `${kw('NUMBER', upper)}(10)`;
    if (col.type === 'BIGINT') return `${kw('NUMBER', upper)}(19)`;
    if (col.type === 'SMALLINT' || col.type === 'YEAR') return `${kw('NUMBER', upper)}(5)`;
    if (col.type === 'TINYINT') return `${kw('NUMBER', upper)}(3)`;
    if (col.type === 'BOOLEAN' || col.type === 'BIT') return `${kw('NUMBER', upper)}(1)`;
    // past Oracle's limits (VARCHAR2 4000 bytes, NVARCHAR2 2000 / NCHAR 1000 characters) only a LOB holds the value
    const over = (limit: number) => typeof col.length === 'number' && col.length > limit;
    if (col.type === 'VARCHAR') return over(4000) ? kw('CLOB', upper) : `${kw('VARCHAR2', upper)}${len || '(255)'}`;
    if (col.type === 'NVARCHAR') return over(2000) ? kw('NCLOB', upper) : `${kw('NVARCHAR2', upper)}${len || '(255)'}`;
    if (col.type === 'CHAR') return `${kw('CHAR', upper)}${len || '(255)'}`;
    if (col.type === 'NCHAR') return over(1000) ? kw('NCLOB', upper) : `${kw('NCHAR', upper)}${len || '(255)'}`;
    if (col.type === 'NTEXT') return kw('NCLOB', upper);
    if (col.type === 'TEXT' || col.type === 'JSON' || col.type === 'JSONB') return kw('CLOB', upper);
    if (col.type === 'DATE') return kw('DATE', upper);
    if (col.type === 'TIME') return `${kw('TIMESTAMP', upper)}${col.length != null ? `(${col.length})` : ''}`;
    if (col.type === 'DATETIME' || col.type === 'TIMESTAMP') return kw('TIMESTAMP', upper);
    if (col.type === 'DATETIMEOFFSET') return `${kw('TIMESTAMP', upper)}${col.length != null ? `(${col.length})` : ''} ${kw('WITH TIME ZONE', upper)}`;
    if (col.type === 'INTERVAL') return `${kw('INTERVAL DAY TO SECOND', upper)}`;
    if (col.type === 'MONEY') return `${kw('NUMBER', upper)}(19,4)`;
    if (col.type === 'DECIMAL' || col.type === 'NUMERIC') return `${kw('NUMBER', upper)}${decimalLen || '(10,2)'}`;
    if (col.type === 'FLOAT' || col.type === 'REAL') return kw('FLOAT', upper);
    if (col.type === 'DOUBLE') return kw('BINARY_DOUBLE', upper);
    if (col.type === 'UUID') return `${kw('VARCHAR2', upper)}(36)`;
    if (col.type === 'ENUM') return `${kw('VARCHAR2', upper)}(255)`;
    if (col.type === 'BINARY' || col.type === 'VARBINARY') return `${kw('RAW', upper)}${len || '(255)'}`;
    if (col.type === 'BLOB') return kw('BLOB', upper);
    return kw(col.type, upper);
  }

  if (dialect === 'h2') {
    if (col.type === 'TIME') return `${kw('TIME', upper)}${col.length != null ? `(${col.length})` : ''}`;
    if (col.type === 'TEXT' || col.type === 'NTEXT') return kw('CLOB', upper);
    if (col.type === 'NVARCHAR') return `${kw('VARCHAR', upper)}${len || '(255)'}`;
    if (col.type === 'NCHAR') return `${kw('CHAR', upper)}${len || '(255)'}`;
    if (col.type === 'VARCHAR' || col.type === 'CHAR') return `${kw(col.type, upper)}${len || '(255)'}`;
    if (col.type === 'DECIMAL' || col.type === 'NUMERIC') return `${kw('DECIMAL', upper)}${decimalLen || '(10,2)'}`;
    if (col.type === 'ENUM') return `${kw('ENUM', upper)}${enumList || "('value')"}`;
    if (col.type === 'DATETIME') return kw('TIMESTAMP', upper);
    if (col.type === 'DATETIMEOFFSET') return `${kw('TIMESTAMP', upper)}${col.length != null ? `(${col.length})` : ''} ${kw('WITH TIME ZONE', upper)}`;
    if (col.type === 'YEAR') return kw('SMALLINT', upper);
    if (col.type === 'INTERVAL') return kw('INTERVAL DAY TO SECOND', upper);
    if (col.type === 'MONEY') return `${kw('DECIMAL', upper)}(19,4)`;
    if (col.type === 'JSON' || col.type === 'JSONB') return kw('JSON', upper);
    if (col.type === 'BLOB') return kw('BLOB', upper);
    if (col.type === 'BINARY' || col.type === 'VARBINARY') return `${kw(col.type, upper)}${len || '(255)'}`;
    return kw(col.type, upper);
  }

  // MSSQL
  if (col.type === 'ENUM') return `${kw('NVARCHAR', upper)}(255)`;
  if (col.type === 'BOOLEAN') return kw('BIT', upper);
  if (col.type === 'BIT') return kw('BIT', upper);
  if (col.type === 'TEXT') return `${kw('NVARCHAR', upper)}(MAX)`;
  if (col.type === 'NTEXT') return `${kw('NVARCHAR', upper)}(MAX)`;
  if (col.type === 'VARCHAR') return `${kw('NVARCHAR', upper)}${len || '(255)'}`;
  if (col.type === 'NVARCHAR') return `${kw('NVARCHAR', upper)}${len || '(255)'}`;
  if (col.type === 'CHAR') return `${kw('NCHAR', upper)}${len || '(255)'}`;
  if (col.type === 'NCHAR') return `${kw('NCHAR', upper)}${len || '(255)'}`;
  if (col.type === 'TIME') return col.length != null ? `${kw('TIME', upper)}(${col.length})` : kw('TIME', upper);
  if (col.type === 'DATETIME' || col.type === 'TIMESTAMP') return col.length ? `${kw('DATETIME2', upper)}(${col.length})` : kw('DATETIME2', upper);
  if (col.type === 'DATETIMEOFFSET') return col.length != null ? `${kw('DATETIMEOFFSET', upper)}(${col.length})` : kw('DATETIMEOFFSET', upper);
  if (col.type === 'YEAR') return kw('SMALLINT', upper);
  if (col.type === 'INTERVAL') return `${kw('NVARCHAR', upper)}(64)`;
  if (col.type === 'MONEY') return kw('MONEY', upper);
  if (col.type === 'DECIMAL' || col.type === 'NUMERIC') return `${kw('DECIMAL', upper)}${decimalLen || '(10,2)'}`;
  if (col.type === 'DOUBLE' || col.type === 'REAL') return kw('FLOAT', upper);
  if (col.type === 'TINYINT') return kw('TINYINT', upper);
  if (col.type === 'MEDIUMINT') return kw('INT', upper);
  if (col.type === 'JSON') return `${kw('NVARCHAR', upper)}(MAX)`;
  if (col.type === 'JSONB') return `${kw('NVARCHAR', upper)}(MAX)`;
  if (col.type === 'UUID') return kw('UNIQUEIDENTIFIER', upper);
  if (col.type === 'BINARY') return `${kw('BINARY', upper)}${len || '(255)'}`;
  if (col.type === 'VARBINARY') return `${kw('VARBINARY', upper)}${len || '(255)'}`;
  if (col.type === 'BLOB') return `${kw('VARBINARY', upper)}(MAX)`;
  return kw(col.type, upper);
}

/**
 * The CHECK of a column as the dialect accepts it, or undefined when there is
 * none to write. `inline` is false when it names other columns too, which
 * Oracle refuses in a column constraint: it then goes at table level.
 */
export function columnCheck(col: Column, table: Table | undefined, dialect: Dialect, qs: DDLExportOptions['quoteStyle']): { sql: string; inline: boolean } | undefined {
  if (!col.check?.trim()) return undefined;
  if (isJsonValidCheck(col.check) && dialect !== 'mysql' && dialect !== 'mariadb') return undefined;
  if (!table) return { sql: col.check, inline: true };
  const { sql, columns } = checkSql(col.check, table, dialect, qs === 'none' ? null : (n) => q(n, qs));
  return { sql, inline: columns.every((c) => c.id === col.id) };
}

export function columnSql(col: Column, dialect: Dialect, opts: DDLExportOptions, domains?: ColumnDomain[], tableName?: string, table?: Table): string {
  const ind = getIndent(opts.indent);
  const qs = opts.quoteStyle;
  const up = opts.upperCaseKeywords;
  const parts: string[] = [];
  parts.push(`${ind}${q(col.name, qs)} ${columnTypeSql(col, dialect, up, tableName)}`);

  // MSSQL: IDENTITY instead of AUTO_INCREMENT
  if (col.autoIncrement && dialect === 'mssql') {
    parts.push('IDENTITY(1,1)');
  }

  // Oracle: GENERATED ALWAYS AS IDENTITY
  if (col.autoIncrement && dialect === 'oracle') {
    parts.push(kw('GENERATED ALWAYS AS IDENTITY', up));
  }

  const defaultClause = defaultSql(col, dialect, up);
  // Oracle wants DEFAULT before the NOT NULL constraint
  if (dialect === 'oracle' && defaultClause) parts.push(defaultClause);

  if (!col.nullable) parts.push(kw('NOT NULL', up));

  if (col.autoIncrement && (dialect === 'mysql' || dialect === 'mariadb' || dialect === 'h2')) {
    parts.push(kw('AUTO_INCREMENT', up));
  }

  // SQLite: PRIMARY KEY AUTOINCREMENT inline — only valid for integer types
  if (col.autoIncrement && dialect === 'sqlite' && col.primaryKey
    && (col.type === 'INT' || col.type === 'BIGINT' || col.type === 'SMALLINT')) {
    parts.push(kw('PRIMARY KEY AUTOINCREMENT', up));
  }

  if (dialect !== 'oracle' && defaultClause) parts.push(defaultClause);
  const onUpdate = onUpdateSql(col, dialect, up);
  if (onUpdate) parts.push(onUpdate);

  const check = columnCheck(col, table, dialect, qs);
  if (check?.inline) {
    parts.push(`${constraintPrefix(dialect, checkConstraintName(table?.name ?? tableName ?? '', col.name, dialect), opts)}${kw('CHECK', up)} (${check.sql})`);
  }

  if (opts.includeComments && col.comment && (dialect === 'mysql' || dialect === 'mariadb')) {
    parts.push(`${kw('COMMENT', up)} '${col.comment.replace(/'/g, "''")}'`);
  }

  // Domain comment
  if (opts.includeDomains && col.domainId && domains) {
    const domain = domains.find(d => d.id === col.domainId);
    if (domain) {
      parts.push(`-- domain: ${domain.name}`);
    }
  }

  return parts.join(' ');
}

/**
 * Another database's default schema (PostgreSQL public, H2 PUBLIC, SQL Server
 * dbo, SQLite main), which the target dialect does not have: `public.t`
 * exported to MySQL or Oracle would name a database or user that does not
 * exist, so it is written unqualified. The target's own default stays.
 */
export function isForeignDefaultSchema(schema: string | undefined, dialect: Dialect): boolean {
  if (!schema || !/^(?:public|dbo|main)$/i.test(schema)) return false;
  const own = ({ postgresql: 'public', mssql: 'dbo', h2: 'PUBLIC' } as Partial<Record<Dialect, string>>)[dialect];
  return schema !== own;
}

export function qualifiedTableName(table: Table, dialect: Dialect, qs: DDLExportOptions['quoteStyle']): string {
  if (table.schema && dialect !== 'sqlite' && !isForeignDefaultSchema(table.schema, dialect)) {
    return `${q(table.schema, qs)}.${q(table.name, qs)}`;
  }
  return q(table.name, qs);
}

export function createTableSql(table: Table, dialect: Dialect, opts: DDLExportOptions, domains?: ColumnDomain[], allTables: Table[] = [table]): string {
  const ind = getIndent(opts.indent);
  const qs = opts.quoteStyle;
  const up = opts.upperCaseKeywords;
  const lines: string[] = [];
  const tq = qualifiedTableName(table, dialect, qs);

  for (const col of table.columns) {
    lines.push(columnSql(writtenColumn(col, table, allTables, dialect), dialect, opts, domains, table.name, table));
  }

  // SQLite: auto-increment PK is inline, skip from table-level PK clause
  const pkCols = table.columns.filter((c) => c.primaryKey);
  const tableLevelPKCols = dialect === 'sqlite'
    ? pkCols.filter((c) => !c.autoIncrement)
    : pkCols;
  if (tableLevelPKCols.length > 0) {
    lines.push(`${ind}${kw('PRIMARY KEY', up)} (${tableLevelPKCols.map((c) => q(c.name, qs)).join(', ')})`);
  }

  const uqCols = table.columns.filter((c) => c.unique && !c.primaryKey);
  for (const col of uqCols) {
    lines.push(`${ind}${constraintPrefix(dialect, uniqueConstraintName(table.name, [col.name], dialect), opts)}${kw('UNIQUE', up)} (${q(col.name, qs)})`);
  }

  // Composite unique keys
  if (table.uniqueKeys) {
    for (const uk of table.uniqueKeys) {
      const ukColNames = uk.columnIds
        .map((id) => table.columns.find((c) => c.id === id))
        .filter((c) => c != null)
        .map((c) => q(c.name, qs));
      if (ukColNames.length < 2) continue;
      if (uk.name) {
        lines.push(`${ind}${kw('CONSTRAINT', up)} ${q(uk.name, qs)} ${kw('UNIQUE', up)} (${ukColNames.join(', ')})`);
      } else {
        const names = uk.columnIds.map((id) => table.columns.find((c) => c.id === id)?.name ?? '');
        lines.push(`${ind}${constraintPrefix(dialect, uniqueConstraintName(table.name, names, dialect), opts)}${kw('UNIQUE', up)} (${ukColNames.join(', ')})`);
      }
    }
  }

  // CHECKs that name other columns than their own are table constraints
  for (const col of table.columns) {
    const check = columnCheck(col, table, dialect, qs);
    if (check && !check.inline) lines.push(`${ind}${constraintPrefix(dialect, checkConstraintName(table.name, col.name, dialect), opts)}${kw('CHECK', up)} (${check.sql})`);
  }

  // SQLite has no ALTER TABLE … ADD CONSTRAINT: foreign keys go inside CREATE TABLE
  if (dialect === 'sqlite' && opts.includeForeignKeys) {
    for (const fk of table.foreignKeys) {
      const fkSql = foreignKeyClause(table, fk, dialect, allTables, opts);
      if (fkSql) lines.push(`${ind}${kw('CONSTRAINT', up)} ${q(fkSql.name, qs)} ${fkSql.body}`);
    }
  }

  let trailer: string;
  if (dialect === 'mysql' || dialect === 'mariadb') {
    const comment = (opts.includeComments && table.comment)
      ? ` COMMENT='${table.comment.replace(/'/g, "''")}'`
      : '';
    trailer = `) ENGINE=InnoDB${comment};`;
  } else {
    trailer = ');';
  }

  // SQLite: skip schema prefix (not supported)
  // Oracle/H2: schema prefix handled by qualifiedTableName

  return `${kw('CREATE TABLE', up)} ${tq} (\n${lines.join(',\n')}\n${trailer}`;
}

function commentOnStatements(table: Table, dialect: Dialect, opts: DDLExportOptions): string[] {
  const stmts: string[] = [];
  const qs = opts.quoteStyle;
  const up = opts.upperCaseKeywords;
  const tq = qualifiedTableName(table, dialect, qs);
  if (table.comment) {
    stmts.push(`${kw('COMMENT ON TABLE', up)} ${tq} ${kw('IS', up)} '${table.comment.replace(/'/g, "''")}';`);
  }
  for (const col of table.columns) {
    if (col.comment) {
      stmts.push(
        `${kw('COMMENT ON COLUMN', up)} ${tq}.${q(col.name, qs)} ${kw('IS', up)} '${col.comment.replace(/'/g, "''")}';`,
      );
    }
  }
  return stmts;
}

function mssqlComments(table: Table): string[] {
  const stmts: string[] = [];
  const schemaName = table.schema ?? 'dbo';
  if (table.comment) {
    stmts.push(
      `EXEC sp_addextendedproperty @name=N'MS_Description', @value=N'${table.comment.replace(/'/g, "''")}', @level0type=N'SCHEMA', @level0name=N'${schemaName}', @level1type=N'TABLE', @level1name=N'${table.name}';`,
    );
  }
  for (const col of table.columns) {
    if (col.comment) {
      stmts.push(
        `EXEC sp_addextendedproperty @name=N'MS_Description', @value=N'${col.comment.replace(/'/g, "''")}', @level0type=N'SCHEMA', @level0name=N'${schemaName}', @level1type=N'TABLE', @level1name=N'${table.name}', @level2type=N'COLUMN', @level2name=N'${col.name}';`,
      );
    }
  }
  return stmts;
}

/**
 * Name and `FOREIGN KEY (…) REFERENCES … ON …` text of a foreign key. A table
 * in a named schema referencing one in the default schema names that schema
 * where an unqualified name would be looked up beside the child (H2: PUBLIC).
 */
export function foreignKeyClause(table: Table, fk: ForeignKey, dialect: Dialect, allTables: Table[], opts: DDLExportOptions): { name: string; body: string; note?: string } | undefined {
  const qs = opts.quoteStyle;
  const up = opts.upperCaseKeywords;
  const refTable = allTables.find((t) => t.id === fk.referencedTableId);
  if (!refTable) return undefined;
  const srcCols = fk.columnIds.map((id) => table.columns.find((c) => c.id === id));
  const refCols = fk.referencedColumnIds.map((id) => refTable.columns.find((c) => c.id === id));
  if (srcCols.some((c) => !c) || refCols.some((c) => !c)) return undefined;
  const name = fk.name || defaultConstraintName('fk', table.name, srcCols.map((c) => c!.name), dialect);
  const refName = dialect === 'h2' && table.schema && table.schema !== 'PUBLIC' && !isForeignDefaultSchema(table.schema, dialect) && (!refTable.schema || isForeignDefaultSchema(refTable.schema, dialect))
    ? `${q('PUBLIC', qs)}.${q(refTable.name, qs)}`
    : qualifiedTableName(refTable, dialect, qs);
  const dropped = exportPlan(allTables, dialect).downgraded.get(fk.id);
  const actions = dropped ? { onDelete: dropped.onDelete ? 'NO ACTION' as const : fk.onDelete, onUpdate: dropped.onUpdate ? 'NO ACTION' as const : fk.onUpdate } : fk;
  const body = `${kw('FOREIGN KEY', up)} (${srcCols.map((c) => q(c!.name, qs)).join(', ')}) ${kw('REFERENCES', up)} ${refName} (${refCols.map((c) => q(c!.name, qs)).join(', ')})${referentialActionsSql(actions, dialect, up)}`;
  const note = dropped
    ? `-- ${[dropped.onDelete && `ON DELETE ${dropped.onDelete}`, dropped.onUpdate && `ON UPDATE ${dropped.onUpdate}`].filter(Boolean).join(', ')} written as NO ACTION: SQL Server refuses cycles and multiple cascade paths`
    : undefined;
  return { name, body, note };
}

export function alterTableFkSql(
  table: Table,
  dialect: Dialect,
  allTables: Table[],
  opts: DDLExportOptions,
): string[] {
  // SQLite: foreign keys are written inside CREATE TABLE
  if (dialect === 'sqlite') return [];
  const qs = opts.quoteStyle;
  const up = opts.upperCaseKeywords;
  const ind = getIndent(opts.indent);
  const result: string[] = [];
  for (const fk of table.foreignKeys) {
    const clause = foreignKeyClause(table, fk, dialect, allTables, opts);
    if (!clause) continue;
    const [refs, actions] = clause.body.split(/(?= ON DELETE| on delete)/);
    result.push(
      (clause.note ? `${clause.note}\n` : '') +
      `${kw('ALTER TABLE', up)} ${qualifiedTableName(table, dialect, qs)}\n` +
      `${ind}${kw('ADD CONSTRAINT', up)} ${q(clause.name, qs)}\n` +
      `${ind}${refs}` + (actions ? `\n${ind}${actions.trimStart()};` : ';'),
    );
  }
  return result;
}

export function exportDDL(schema: ERDSchema, dialect: Dialect, options?: Partial<DDLExportOptions>): string {
  const opts: DDLExportOptions = {
    ...DEFAULT_DDL_OPTIONS,
    quoteStyle: getDefaultQuoteStyle(dialect),
    ...options,
  };
  const sections: string[] = [];
  const qs = opts.quoteStyle;
  const up = opts.upperCaseKeywords;

  const domains = schema.domains ?? [];

  // CREATE SCHEMA statements (not SQLite, which has none, nor Oracle, where a schema is a user)
  if (dialect === 'postgresql' || dialect === 'mssql' || dialect === 'h2' || dialect === 'mysql' || dialect === 'mariadb') {
    const schemaNames = [...new Set(schema.tables.map((t) => t.schema).filter((sn) => sn && !isForeignDefaultSchema(sn, dialect)))] as string[];
    for (const sn of schemaNames) {
      if ((dialect === 'postgresql' && sn === 'public') || (dialect === 'mssql' && sn === 'dbo') || (dialect === 'h2' && sn === 'PUBLIC')) continue;
      if (dialect !== 'mssql') {
        sections.push(`${kw('CREATE SCHEMA IF NOT EXISTS', up)} ${q(sn, qs)};`);
      } else {
        sections.push(`IF NOT EXISTS (SELECT * FROM sys.schemas WHERE name = '${sn}') EXEC('CREATE SCHEMA ${sn}');`);
      }
    }
  }

  // UNSIGNED is MySQL's: elsewhere the column is signed, and the upper half of its range does not fit
  if (dialect !== 'mysql' && dialect !== 'mariadb') {
    const unsigned = schema.tables.flatMap((t) => t.columns.filter((c) => c.unsigned && UNSIGNED_TYPES.has(c.type)).map((c) => `${t.name}.${c.name}`));
    if (unsigned.length) {
      sections.unshift(`-- NOTE: ${dialect} has no UNSIGNED types, written signed: ${unsigned.join(', ')}`);
    }
  }

  // MySQL resolves an unqualified referenced table in the referencing table's schema
  if ((dialect === 'mysql' || dialect === 'mariadb') && opts.includeForeignKeys) {
    const byId = new Map(schema.tables.map((t) => [t.id, t]));
    const named = (t: Table) => !!t.schema && !isForeignDefaultSchema(t.schema, dialect);
    const crossing = schema.tables.some((t) => named(t) && t.foreignKeys.some((fk) => { const r = byId.get(fk.referencedTableId); return r && !named(r); }));
    if (crossing) {
      sections.unshift('-- NOTE: tables in a schema reference tables without one. MySQL looks those up in the referencing\n-- table\'s schema: give the unqualified tables their database name before running this script.');
    }
  }

  // PostgreSQL: CREATE TYPE ... AS ENUM for ENUM columns
  if (dialect === 'postgresql') {
    for (const table of schema.tables) {
      for (const col of table.columns) {
        if (col.type === 'ENUM' && col.enumValues?.length) {
          const enumName = `${table.name}_${col.name}_enum`;
          const values = col.enumValues.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ');
          sections.push(`${kw('CREATE TYPE', up)} ${q(enumName, qs)} ${kw('AS ENUM', up)} (${values});`);
        }
      }
    }
  }

  // CREATE TABLE statements
  for (const table of schema.tables) {
    sections.push(createTableSql(table, dialect, opts, domains, schema.tables));
  }

  // COMMENT ON statements (PostgreSQL, Oracle, H2)
  if (opts.includeComments && (dialect === 'postgresql' || dialect === 'oracle' || dialect === 'h2')) {
    for (const table of schema.tables) {
      sections.push(...commentOnStatements(table, dialect, opts));
    }
  }

  // MSSQL extended properties for comments
  if (opts.includeComments && dialect === 'mssql') {
    for (const table of schema.tables) {
      sections.push(...mssqlComments(table));
    }
  }

  // CREATE INDEX statements
  if (opts.includeIndexes) {
    for (const table of schema.tables) {
      for (const idx of table.indexes ?? []) {
        const colNames = idx.columnIds
          .map((id) => table.columns.find((c) => c.id === id))
          .filter((c) => c != null)
          .map((c) => q(c.name, opts.quoteStyle));
        if (colNames.length === 0) continue;
        const uniqueKw = idx.unique ? `${kw('UNIQUE', opts.upperCaseKeywords)} ` : '';
        const idxName = idx.name || defaultConstraintName('idx', table.name, idx.columnIds.map((id) => table.columns.find((c) => c.id === id)?.name ?? ''), dialect);
        sections.push(
          `${kw('CREATE', opts.upperCaseKeywords)} ${uniqueKw}${kw('INDEX', opts.upperCaseKeywords)} ${q(idxName, opts.quoteStyle)} ${kw('ON', opts.upperCaseKeywords)} ${qualifiedTableName(table, dialect, opts.quoteStyle)} (${colNames.join(', ')});`,
        );
      }
    }
  }

  // ALTER TABLE FK statements
  if (opts.includeForeignKeys) {
    const fkStatements: string[] = [];
    // Oracle: the owner of the child table needs REFERENCES on a parent in another schema
    if (dialect === 'oracle') {
      const grants = new Set<string>();
      for (const table of schema.tables) {
        if (!table.schema) continue;
        for (const fk of table.foreignKeys) {
          const ref = schema.tables.find((t) => t.id === fk.referencedTableId);
          if (ref && ref.schema !== table.schema) {
            grants.add(`${kw('GRANT REFERENCES ON', up)} ${qualifiedTableName(ref, dialect, qs)} ${kw('TO', up)} ${q(table.schema, qs)};`);
          }
        }
      }
      fkStatements.push(...grants);
    }
    for (const table of schema.tables) {
      fkStatements.push(...alterTableFkSql(table, dialect, schema.tables, opts));
    }
    if (fkStatements.length > 0) {
      sections.push(...fkStatements);
    }
  }

  // DB Objects — use explicit IDs if provided, otherwise fall back to includeInDdl flag
  const dbObjectIdSet = opts.dbObjectIds ? new Set(opts.dbObjectIds) : null;
  const dbObjects = (schema.dbObjects ?? []).filter((o) =>
    o.sql.trim() && (dbObjectIdSet ? dbObjectIdSet.has(o.id) : o.includeInDdl)
  );
  if (dbObjects.length > 0) {
    const categories = schema.dbObjectCategories ?? [];
    const sorted = [...dbObjects].sort((a, b) => {
      const ai = categories.indexOf(a.category);
      const bi = categories.indexOf(b.category);
      return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
    });
    let lastCategory = '';
    for (const obj of sorted) {
      if (obj.category !== lastCategory) {
        sections.push(`-- ${obj.category}`);
        lastCategory = obj.category;
      }
      sections.push(obj.sql.trim());
    }
  }

  return sections.join('\n\n');
}
