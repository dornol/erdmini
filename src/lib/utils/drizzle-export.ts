/**
 * Drizzle ORM schema export.
 *
 * Supports the 3 dialects Drizzle supports natively:
 * - PostgreSQL (drizzle-orm/pg-core)
 * - MySQL (drizzle-orm/mysql-core)
 * - SQLite (drizzle-orm/sqlite-core)
 *
 * Generates TypeScript code defining tables with types, defaults, keys,
 * indexes and foreign keys (what drizzle-kit turns into DDL), and a
 * `relations` block per table for the query API. Checked against the real
 * drizzle-orm types by scripts/verify-ddl.sh orm.
 */
import type { Column, Dialect, ERDSchema, ForeignKey, ReferentialAction, Table } from '#lib/types/erd.ts';
import { UNSIGNED_TYPES } from '#lib/types/erd.ts';
import { isMaxLength, withoutMaxLength } from './column-length';
import { defaultConstraintName, IDENTIFIER_LIMIT, writtenColumn } from './ddl-export';
import { defaultValueSql } from './ddl-export-expr';

export type DrizzleDialect = 'postgresql' | 'mysql' | 'sqlite';

export interface DrizzleExportOptions {
  dialect: DrizzleDialect;
  includeRelations: boolean;
}

const DEFAULT_OPTIONS: DrizzleExportOptions = {
  dialect: 'postgresql',
  includeRelations: true,
};

// ─── Naming helpers ──────────────────────────────────────────────────

function toPascalCase(name: string): string {
  return name
    .replace(/[_-]+(.)/g, (_, c) => c.toUpperCase())
    .replace(/^(.)/, (_, c) => c.toUpperCase());
}

function toCamelCase(name: string): string {
  const pascal = toPascalCase(name);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

/** Valid TS identifier, falls back to `_name` if name is unusable */
function safeIdent(name: string): string {
  // If already a valid camelCase identifier, leave it alone
  if (/^[a-z][a-zA-Z0-9_]*$/.test(name)) return name;
  // an upper-case SQL name (Oracle, H2): DEPARTMENT_ID → departmentId
  if (/^[A-Z][A-Z0-9_]*$/.test(name)) name = name.toLowerCase();
  // Otherwise camelCase it
  const camel = toCamelCase(name.replace(/[^A-Za-z0-9_-]+/g, '_'));
  if (/^[a-z_][a-zA-Z0-9_]*$/.test(camel)) return camel;
  return '_' + camel.replace(/[^a-zA-Z0-9_]/g, '');
}

/** A camelCase variable name for a SQL name (EMPLOYEES → employees, user_accounts → userAccounts). */
function varName(name: string): string {
  return toCamelCase(safeIdent(name).replace(/^_+/, ''));
}

const JS_RESERVED = new Set(('break case catch class const continue debugger default delete do else enum export extends false finally for function if import '
  + 'in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private '
  + 'protected public await arguments eval undefined NaN Infinity').split(' '));

/** The first of base, base2 … not taken (taken is updated). */
function unique(base: string, taken: Set<string>): string {
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}${i}`;
  taken.add(name);
  return name;
}

const str = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
/** Text for a sql`…` template. */
const sqlTemplate = (s: string) => `sql\`${s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')}\``;

// ─── Column types ────────────────────────────────────────────────────

/** What a helper's values are in TypeScript: decides how a default is written. */
type DataKind = 'number' | 'string' | 'boolean' | 'date' | 'json' | 'bytes';

interface DrizzleFnInfo {
  /** Drizzle column helper function name (e.g. "integer", "varchar") */
  fn: string;
  /** Arguments passed to the helper after the column name: e.g. `{ length: 100 }` */
  args?: string;
  kind: DataKind;
  /** A customType the file defines (bytea, longblob, money …): its declaration */
  custom?: string;
}

const custom = (name: string, sqlType: string, data: string): string =>
  `const ${name} = customType<{ data: ${data} }>({ dataType: () => ${str(sqlType)} });`;

const fsp = (col: Column, key: string) => (typeof col.length === 'number' ? `, ${key}: ${Math.min(col.length, 6)}` : '');

function mapColumnType(col: Column, dialect: DrizzleDialect, enumVar?: string): DrizzleFnInfo {
  // MySQL: int('n', { unsigned: true }) and the like
  if (dialect === 'mysql' && col.unsigned && UNSIGNED_TYPES.has(col.type)) {
    const info = mapColumnType({ ...col, unsigned: false }, dialect, enumVar);
    return { ...info, args: info.args?.endsWith(' }') ? `${info.args.slice(0, -2)}, unsigned: true }` : '{ unsigned: true }' };
  }
  // VARCHAR(MAX) & co. are SQL Server only: use the unbounded type of the same kind
  if (isMaxLength(col)) {
    if (dialect === 'mysql' && col.type !== 'VARBINARY') return { fn: 'longtext', kind: 'string' };
    if (dialect === 'mysql') return { fn: 'longblob', kind: 'bytes', custom: custom('longblob', 'longblob', 'Uint8Array') };
    col = withoutMaxLength(col);
  }
  const t = col.type;
  const len = typeof col.length === 'number' ? col.length : undefined;

  if (dialect === 'postgresql') {
    switch (t) {
      case 'INT': case 'MEDIUMINT': return { fn: 'integer', kind: 'number' };
      case 'BIGINT': return { fn: 'bigint', args: `{ mode: 'number' }`, kind: 'number' };
      case 'SMALLINT': case 'TINYINT': case 'YEAR': return { fn: 'smallint', kind: 'number' };
      case 'BOOLEAN': case 'BIT': return { fn: 'boolean', kind: 'boolean' };
      case 'VARCHAR': case 'NVARCHAR':
        return { fn: 'varchar', args: len ? `{ length: ${len} }` : undefined, kind: 'string' };
      case 'CHAR': case 'NCHAR':
        return { fn: 'char', args: len ? `{ length: ${len} }` : undefined, kind: 'string' };
      case 'TEXT': case 'NTEXT': return { fn: 'text', kind: 'string' };
      case 'DATE': return { fn: 'date', args: `{ mode: 'date' }`, kind: 'date' };
      case 'TIME': return { fn: 'time', args: len !== undefined ? `{ precision: ${Math.min(len, 6)} }` : undefined, kind: 'string' };
      case 'DATETIME': case 'TIMESTAMP':
        return { fn: 'timestamp', args: `{ mode: 'date'${fsp(col, 'precision')} }`, kind: 'date' };
      case 'DATETIMEOFFSET':
        return { fn: 'timestamp', args: `{ mode: 'date'${fsp(col, 'precision')}, withTimezone: true }`, kind: 'date' };
      case 'INTERVAL': return { fn: 'interval', kind: 'string' };
      case 'DECIMAL': case 'NUMERIC':
        return { fn: 'numeric', args: len !== undefined ? `{ precision: ${len}, scale: ${col.scale ?? 0} }` : undefined, kind: 'string' };
      case 'MONEY': return { fn: 'numeric', args: `{ precision: 19, scale: 4 }`, kind: 'string' };
      case 'FLOAT': case 'DOUBLE': return { fn: 'doublePrecision', kind: 'number' };
      case 'REAL': return { fn: 'real', kind: 'number' };
      case 'JSON': return { fn: 'json', kind: 'json' };
      case 'JSONB': return { fn: 'jsonb', kind: 'json' };
      case 'UUID': return { fn: 'uuid', kind: 'string' };
      case 'ENUM': return enumVar ? { fn: enumVar, kind: 'string' } : { fn: 'varchar', args: `{ length: 255 }`, kind: 'string' };
      case 'BINARY': case 'VARBINARY': case 'BLOB':
        return { fn: 'bytea', kind: 'bytes', custom: custom('bytea', 'bytea', 'Uint8Array') };
      default: return { fn: 'text', kind: 'string' };
    }
  }

  if (dialect === 'mysql') {
    switch (t) {
      case 'INT': return { fn: 'int', kind: 'number' };
      case 'MEDIUMINT': return { fn: 'mediumint', kind: 'number' };
      case 'BIGINT': return { fn: 'bigint', args: `{ mode: 'number' }`, kind: 'number' };
      case 'SMALLINT': return { fn: 'smallint', kind: 'number' };
      case 'TINYINT': return { fn: 'tinyint', kind: 'number' };
      case 'YEAR': return { fn: 'year', kind: 'number' };
      case 'BOOLEAN': return { fn: 'boolean', kind: 'boolean' };
      case 'BIT': return { fn: 'boolean', kind: 'boolean' };
      case 'VARCHAR': case 'NVARCHAR':
        return { fn: 'varchar', args: `{ length: ${len ?? 255} }`, kind: 'string' };
      case 'CHAR': case 'NCHAR':
        return { fn: 'char', args: `{ length: ${len ?? 255} }`, kind: 'string' };
      case 'TEXT': case 'NTEXT': return { fn: 'text', kind: 'string' };
      case 'DATE': return { fn: 'date', args: `{ mode: 'date' }`, kind: 'date' };
      case 'TIME': return { fn: 'time', args: len !== undefined ? `{ fsp: ${Math.min(len, 6)} }` : undefined, kind: 'string' };
      case 'DATETIME': return { fn: 'datetime', args: `{ mode: 'date'${fsp(col, 'fsp')} }`, kind: 'date' };
      case 'TIMESTAMP': case 'DATETIMEOFFSET': return { fn: 'timestamp', args: `{ mode: 'date'${fsp(col, 'fsp')} }`, kind: 'date' };
      case 'INTERVAL': return { fn: 'varchar', args: `{ length: 64 }`, kind: 'string' };
      case 'DECIMAL': case 'NUMERIC':
        return { fn: 'decimal', args: len !== undefined ? `{ precision: ${len}, scale: ${col.scale ?? 0} }` : undefined, kind: 'string' };
      case 'MONEY': return { fn: 'decimal', args: `{ precision: 19, scale: 4 }`, kind: 'string' };
      case 'FLOAT': return { fn: 'float', kind: 'number' };
      case 'DOUBLE': return { fn: 'double', kind: 'number' };
      case 'REAL': return { fn: 'float', kind: 'number' };
      case 'JSON': case 'JSONB': return { fn: 'json', kind: 'json' };
      case 'UUID': return { fn: 'varchar', args: `{ length: 36 }`, kind: 'string' };
      case 'ENUM':
        if (col.enumValues?.length) return { fn: 'mysqlEnum', args: `[${[...new Set(col.enumValues)].map(str).join(', ')}]`, kind: 'string' };
        return { fn: 'varchar', args: `{ length: 255 }`, kind: 'string' };
      case 'BINARY':
        return { fn: 'binary', args: `{ length: ${len ?? 255} }`, kind: 'bytes' };
      case 'VARBINARY':
        return { fn: 'varbinary', args: `{ length: ${len ?? 255} }`, kind: 'bytes' };
      case 'BLOB': return { fn: 'longblob', kind: 'bytes', custom: custom('longblob', 'longblob', 'Uint8Array') };
      default: return { fn: 'text', kind: 'string' };
    }
  }

  // sqlite
  switch (t) {
    case 'INT': case 'BIGINT': case 'SMALLINT': case 'TINYINT': case 'MEDIUMINT': case 'YEAR':
      return { fn: 'integer', kind: 'number' };
    case 'BOOLEAN': case 'BIT':
      return { fn: 'integer', args: `{ mode: 'boolean' }`, kind: 'boolean' };
    case 'VARCHAR': case 'NVARCHAR': case 'CHAR': case 'NCHAR': case 'TEXT': case 'NTEXT':
    case 'UUID': case 'INTERVAL': case 'ENUM':
      return { fn: 'text', kind: 'string' };
    case 'JSON': case 'JSONB':
      return { fn: 'text', args: `{ mode: 'json' }`, kind: 'json' };
    case 'DATE': case 'TIME': case 'DATETIME': case 'TIMESTAMP': case 'DATETIMEOFFSET':
      return { fn: 'integer', args: `{ mode: 'timestamp' }`, kind: 'date' };
    case 'DECIMAL': case 'NUMERIC': case 'FLOAT': case 'DOUBLE': case 'REAL': case 'MONEY':
      return { fn: 'real', kind: 'number' };
    case 'BINARY': case 'VARBINARY': case 'BLOB':
      return { fn: 'blob', kind: 'bytes' };
    default: return { fn: 'text', kind: 'string' };
  }
}

// ─── Default values ──────────────────────────────────────────────────

const NOW = /^(?:now\(\)|current_timestamp(?:\(\s*\d*\s*\))?|localtimestamp|getdate\(\)|sysdatetime\(\)|systimestamp)$/i;
const UUID_FN = /^(?:uuid\(\)|gen_random_uuid\(\)|uuid_generate_v4\(\)|newid\(\))$/i;

/** The `.default…()` call for a column, or undefined; `sql` is set when it needs drizzle-orm's sql. */
function buildDefaultCall(col: Column, info: DrizzleFnInfo, dialect: DrizzleDialect, use: (name: string) => void): string | undefined {
  if (col.defaultValue == null || col.defaultValue.trim() === '') return undefined;
  let dv = col.defaultValue.trim();
  // MySQL expression defaults come in parentheses: (UUID()), ('{}')
  while (/^\((.*)\)$/s.test(dv) && !/^\(.*\)\s*.+\(.*\)$/s.test(dv)) dv = dv.slice(1, -1).trim();
  if (/^null$/i.test(dv)) return undefined;
  const literal = /^'(?:[^']|'')*'$/.test(dv) ? dv.slice(1, -1).replace(/''/g, "'") : undefined;
  const expr = (text: string) => { use('sql'); return `.default(${sqlTemplate(text)})`; };

  if (NOW.test(dv) && info.kind === 'date') {
    if (dialect === 'postgresql') return '.defaultNow()';
    // SQLite keeps timestamp-mode dates as Unix seconds
    return expr(dialect === 'sqlite' ? '(unixepoch())' : defaultValueSql(col, DIALECT[dialect]) ?? dv);
  }
  if (UUID_FN.test(dv)) {
    if (dialect === 'postgresql' && info.fn === 'uuid') return '.defaultRandom()';
    if (dialect === 'mysql') return expr('(uuid())');
    return undefined;
  }
  if (info.kind === 'boolean') {
    if (/^(?:true|1|'1'|b'1')$/i.test(dv)) return '.default(true)';
    if (/^(?:false|0|'0'|b'0')$/i.test(dv)) return '.default(false)';
  }
  const num = literal ?? dv;
  if (info.kind === 'number' && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(num)) return `.default(${Number(num)})`;
  // numeric / decimal values are strings in drizzle
  if (info.kind === 'string' && /^-?\d+(?:\.\d+)?$/.test(num) && /^(?:numeric|decimal)$/.test(info.fn)) return `.default(${str(num)})`;
  if (info.kind === 'string' && literal !== undefined) return `.default(${str(literal)})`;
  // a bare word on a text column is the text itself (the model's loose form)
  if (info.kind === 'string' && /^[\w-]+$/.test(dv) && !/^(?:current_\w+|localtime\w*|sysdate)$/i.test(dv)) return `.default(${str(dv)})`;
  // anything else — dates, JSON, expressions — is SQL the database evaluates, as the DDL export writes it
  return expr(defaultValueSql(col, DIALECT[dialect]) ?? dv);
}

function actionSql(a: ReferentialAction): string {
  return a.toLowerCase();
}

// ─── Main export ─────────────────────────────────────────────────────

function tableFn(dialect: DrizzleDialect): string {
  if (dialect === 'postgresql') return 'pgTable';
  if (dialect === 'mysql') return 'mysqlTable';
  return 'sqliteTable';
}

function modulePath(dialect: DrizzleDialect): string {
  if (dialect === 'postgresql') return 'drizzle-orm/pg-core';
  if (dialect === 'mysql') return 'drizzle-orm/mysql-core';
  return 'drizzle-orm/sqlite-core';
}

const ANY_COLUMN: Record<DrizzleDialect, string> = { postgresql: 'AnyPgColumn', mysql: 'AnyMySqlColumn', sqlite: 'AnySQLiteColumn' };
/** The extras callback's element type: written out where a foreignKey() names another table, or TypeScript cannot type the cycle. */
const EXTRA_CONFIG: Record<DrizzleDialect, string> = { postgresql: 'PgTableExtraConfigValue', mysql: 'MySqlTableExtraConfigValue', sqlite: 'SQLiteTableExtraConfigValue' };
const DIALECT: Record<DrizzleDialect, Dialect> = { postgresql: 'postgresql', mysql: 'mysql', sqlite: 'sqlite' };
/** public / dbo / main of any database is the default schema: tables there need no schema object. */
const isDefaultSchema = (schema?: string) => !schema || /^(?:public|dbo|main)$/i.test(schema);

/** Names, imports and lookups shared by every part of the Drizzle file. */
interface DrizzleContext {
  opts: DrizzleExportOptions;
  dialect: DrizzleDialect;
  tables: Table[];
  /** imports from the dialect's core module, from drizzle-orm, and type imports */
  core: Set<string>;
  orm: Set<string>;
  types: Set<string>;
  /** customType declarations, by function name */
  customs: Map<string, string>;
  /** top-level names taken so far */
  taken: Set<string>;
  varOf: Map<string, string>;
  schemaVar: Map<string, string>;
  enumVar: Map<string, { name: string; decl: string }>;
  keyOf: Map<string, string>;
  tableById: Map<string, Table>;
  ref: (t: Table, colId: string) => string;
  fkName: (t: Table, fk: ForeignKey) => string | undefined;
  validFk: (t: Table, fk: ForeignKey) => boolean;
}

export function exportDrizzle(schema: ERDSchema, options?: Partial<DrizzleExportOptions>): string {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const { dialect } = opts;
  if (schema.tables.length === 0) {
    return `// Empty schema\nimport { ${tableFn(dialect)} } from '${modulePath(dialect)}';\n`;
  }
  const ctx = drizzleContext(schema.tables, opts);
  const blocks = ctx.tables.map((table) => tableBlock(ctx, table));
  const relationBlocks = opts.includeRelations ? drizzleRelations(ctx) : [];

  const { core, orm, types, customs, schemaVar, enumVar } = ctx;
  if (schemaVar.size) core.add('pgSchema');
  const lines: string[] = [];
  const coreImports = [...core].sort();
  const typeImports = [...types].sort().map((n) => `type ${n}`);
  lines.push(`import { ${[...coreImports, ...typeImports].join(', ')} } from '${modulePath(dialect)}';`);
  if (orm.size) lines.push(`import { ${[...orm].sort().join(', ')} } from 'drizzle-orm';`);
  lines.push('');
  for (const decl of customs.values()) lines.push(decl);
  for (const [name, v] of schemaVar) lines.push(`export const ${v} = pgSchema(${str(name)});`);
  for (const { decl } of enumVar.values()) lines.push(decl);
  if (customs.size || schemaVar.size || enumVar.size) lines.push('');
  for (const b of blocks) lines.push(b, '');
  for (const b of relationBlocks) lines.push(b, '');
  return lines.join('\n').trimEnd() + '\n';
}

function drizzleContext(tables: Table[], opts: DrizzleExportOptions): DrizzleContext {
  const { dialect } = opts;
  const core = new Set<string>([tableFn(dialect)]);

  // Top-level names: tables, enums, schemas, customTypes — none may shadow an import or a reserved word
  const taken = new Set<string>([...JS_RESERVED, 'sql', 'relations', tableFn(dialect), 'index', 'uniqueIndex', 'unique', 'primaryKey', 'foreignKey', 'customType', 'pgEnum', 'pgSchema', ANY_COLUMN[dialect], EXTRA_CONFIG[dialect]]);
  const varOf = new Map<string, string>();
  for (const t of tables) {
    const base = varName(t.name) || 'table';
    varOf.set(t.id, unique(taken.has(base) ? `${base}Table` : base, taken));
  }
  // Named schemas (PostgreSQL, MySQL databases)
  const schemaVar = new Map<string, string>();
  for (const t of tables) {
    const name = t.schema;
    // drizzle-kit leaves MySQL tables in another database (mysqlSchema) out: PostgreSQL only
    if (dialect !== 'postgresql' || !name || isDefaultSchema(name) || schemaVar.has(name)) continue;
    schemaVar.set(name, unique(`${varName(name) || 'schema'}Schema`, taken));
  }
  // PostgreSQL enums: one per ENUM column, the type name the DDL export gives it
  const enumVar = new Map<string, { name: string; decl: string }>();
  if (dialect === 'postgresql') {
    for (const t of tables) {
      for (const c of t.columns) {
        if (c.type !== 'ENUM' || !c.enumValues?.length) continue;
        const name = unique(`${varName(`${t.name}_${c.name}`)}Enum`, taken);
        const owner = t.schema ? schemaVar.get(t.schema) : undefined;
        if (!owner) core.add('pgEnum');
        const values = `[${[...new Set(c.enumValues)].map(str).join(', ')}]`;
        enumVar.set(c.id, { name, decl: `export const ${name} = ${owner ? `${owner}.enum` : 'pgEnum'}(${str(`${t.name}_${c.name}_enum`)}, ${values});` });
      }
    }
  }

  // Column keys per table: valid, unique identifiers
  const keyOf = new Map<string, string>();
  for (const t of tables) {
    const keys = new Set<string>();
    for (const c of t.columns) keyOf.set(c.id, unique(safeIdent(c.name), keys));
  }
  const tableById = new Map(tables.map((t) => [t.id, t]));
  // the FK name to write: the model's, or, when Drizzle's own <table>_<columns>_<parent>_<columns>_fk
  // would pass the database's limit, the shortened name the DDL export gives
  const fkName = (t: Table, fk: ForeignKey): string | undefined => {
    if (fk.name) return fk.name;
    if (dialect === 'sqlite') return undefined;
    const parent = tableById.get(fk.referencedTableId);
    const colName = (tb: Table | undefined, id: string) => tb?.columns.find((c) => c.id === id)?.name ?? '';
    const cols = fk.columnIds.map((id) => colName(t, id));
    const drizzleDefault = `${t.name}_${cols.join('_')}_${parent?.name ?? ''}_${fk.referencedColumnIds.map((id) => colName(parent, id)).join('_')}_fk`;
    return new TextEncoder().encode(drizzleDefault).length > IDENTIFIER_LIMIT[dialect] ? defaultConstraintName('fk', t.name, cols, dialect) : undefined;
  };
  const validFk = (t: Table, fk: ForeignKey) => {
    const parent = tableById.get(fk.referencedTableId);
    return !!parent && fk.columnIds.length > 0 && fk.columnIds.length === fk.referencedColumnIds.length
      && fk.columnIds.every((id) => t.columns.some((c) => c.id === id))
      && fk.referencedColumnIds.every((id) => parent.columns.some((c) => c.id === id));
  };

  return {
    opts, dialect, tables, core, orm: new Set(), types: new Set(), customs: new Map(), taken,
    varOf, schemaVar, enumVar, keyOf, tableById,
    ref: (t, colId) => `${varOf.get(t.id)}.${keyOf.get(colId)}`,
    fkName, validFk,
  };
}

function tableBlock(ctx: DrizzleContext, table: Table): string {
  const { dialect } = ctx;
  const v = ctx.varOf.get(table.id)!;
  const owner = table.schema ? ctx.schemaVar.get(table.schema) : undefined;
  const lines: string[] = [];
  if (table.comment) for (const line of table.comment.split('\n')) lines.push(`/** ${line.replace(/\*\//g, '* /')} */`);
  lines.push(`export const ${v} = ${owner ? `${owner}.table` : tableFn(dialect)}(${str(table.name)}, {`);

  const pkCols = table.columns.filter((c) => c.primaryKey);
  // an unnamed single-column FK is written as .references() on its column
  const singleFks = new Map<string, ForeignKey>();
  for (const fk of table.foreignKeys ?? []) if (ctx.validFk(table, fk) && fk.columnIds.length === 1 && !ctx.fkName(table, fk) && !singleFks.has(fk.columnIds[0])) singleFks.set(fk.columnIds[0], fk);

  for (const modelCol of table.columns) {
    if (modelCol.comment) lines.push(`  /** ${modelCol.comment.replace(/\*\//g, '* /').replace(/\n/g, ' ')} */`);
    lines.push(`  ${columnLine(ctx, table, modelCol, pkCols.length, singleFks.get(modelCol.id))},`);
  }

  const extras = tableExtras(ctx, table, pkCols);
  if (extras.length) {
    const cyclic = (table.foreignKeys ?? []).some((fk) => ctx.validFk(table, fk) && (fk.columnIds.length > 1 || fk.name) && fk.referencedTableId !== table.id);
    if (cyclic) ctx.types.add(EXTRA_CONFIG[dialect]);
    lines.push(cyclic ? `}, (t): ${EXTRA_CONFIG[dialect]}[] => [` : '}, (t) => [');
    for (const e of extras) lines.push(`  ${e},`);
    lines.push(']);');
  } else {
    lines.push('});');
  }
  return lines.join('\n');
}

function columnLine(ctx: DrizzleContext, table: Table, modelCol: Column, pkCount: number, fk: ForeignKey | undefined): string {
  const { dialect } = ctx;
  // the column as the DDL export writes it: keys on TEXT become VARCHAR(255) in MySQL,
  // an identity NUMBER(p) (and FK columns referencing it) an integer
  const col = writtenColumn(modelCol, table, ctx.tables, DIALECT[dialect]);
  const info = mapColumnType(col, dialect, ctx.enumVar.get(col.id)?.name);
  if (info.custom) { ctx.core.add('customType'); ctx.customs.set(info.fn, info.custom); }
  else if (!ctx.enumVar.has(col.id)) ctx.core.add(info.fn);
  let line = `${ctx.keyOf.get(col.id)}: ${info.fn}(${str(col.name)}${info.args ? `, ${info.args}` : ''})`;

  const intType = info.kind === 'number' && /^(?:integer|int|bigint|smallint|tinyint|mediumint)$/.test(info.fn);
  if (col.primaryKey && pkCount === 1) {
    line += col.autoIncrement && dialect === 'sqlite' && info.fn === 'integer' ? '.primaryKey({ autoIncrement: true })' : '.primaryKey()';
  }
  if (col.autoIncrement && intType) {
    if (dialect === 'postgresql') line += '.generatedByDefaultAsIdentity()';
    else if (dialect === 'mysql') line += '.autoincrement()';
  }
  if (!col.nullable && !(col.primaryKey && pkCount === 1)) line += '.notNull()';
  if (col.unique && !col.primaryKey) line += '.unique()';

  const def = col.autoIncrement ? undefined : buildDefaultCall(col, info, dialect, (n) => ctx.orm.add(n));
  if (def) line += def;
  // ON UPDATE CURRENT_TIMESTAMP: MySQL's timestamp has it; elsewhere Drizzle sets the value on update
  if (col.onUpdate && /^current_timestamp\b/i.test(col.onUpdate.trim()) && info.kind === 'date') {
    if (dialect === 'mysql' && info.fn === 'timestamp') line += '.onUpdateNow()';
    else line += '.$onUpdate(() => new Date())';
  }

  if (fk) {
    const parent = ctx.tableById.get(fk.referencedTableId)!;
    ctx.types.add(ANY_COLUMN[dialect]);
    const actions = [fk.onDelete !== 'NO ACTION' && `onDelete: ${str(actionSql(fk.onDelete))}`, fk.onUpdate !== 'NO ACTION' && `onUpdate: ${str(actionSql(fk.onUpdate))}`].filter(Boolean);
    line += `.references((): ${ANY_COLUMN[dialect]} => ${ctx.ref(parent, fk.referencedColumnIds[0])}${actions.length ? `, { ${actions.join(', ')} }` : ''})`;
  }
  return line;
}

/** Table-level: composite PK, unique keys, indexes, named and composite FKs. */
function tableExtras(ctx: DrizzleContext, table: Table, pkCols: Column[]): string[] {
  const { dialect, core } = ctx;
  const extras: string[] = [];
  const tcol = (id: string) => `t.${ctx.keyOf.get(id)}`;
  const cols = (ids: string[]) => ids.filter((id) => table.columns.some((c) => c.id === id));
  const names = (ids: string[]) => ids.map((id) => table.columns.find((c) => c.id === id)!.name);
  if (pkCols.length > 1) {
    core.add('primaryKey');
    extras.push(`primaryKey({ columns: [${pkCols.map((c) => tcol(c.id)).join(', ')}] })`);
  }
  for (const uk of table.uniqueKeys ?? []) {
    const ids = cols(uk.columnIds);
    if (!ids.length) continue;
    core.add('unique');
    extras.push(`unique(${str(uk.name || defaultConstraintName('uq', table.name, names(ids), dialect))}).on(${ids.map(tcol).join(', ')})`);
  }
  for (const idx of table.indexes ?? []) {
    const ids = cols(idx.columnIds);
    if (!ids.length) continue;
    const fn = idx.unique ? 'uniqueIndex' : 'index';
    core.add(fn);
    extras.push(`${fn}(${str(idx.name || defaultConstraintName(idx.unique ? 'uq' : 'idx', table.name, names(ids), dialect))}).on(${ids.map(tcol).join(', ')})`);
  }
  for (const fk of table.foreignKeys ?? []) {
    // .references() takes no name: named and composite FKs are written here
    if (!ctx.validFk(table, fk) || (fk.columnIds.length < 2 && !ctx.fkName(table, fk))) continue;
    const name = ctx.fkName(table, fk);
    const parent = ctx.tableById.get(fk.referencedTableId)!;
    core.add('foreignKey');
    let call = `foreignKey({ ${name ? `name: ${str(name)}, ` : ''}columns: [${fk.columnIds.map(tcol).join(', ')}], foreignColumns: [${fk.referencedColumnIds.map((id) => (parent.id === table.id ? tcol(id) : ctx.ref(parent, id))).join(', ')}] })`;
    if (fk.onDelete !== 'NO ACTION') call += `.onDelete(${str(actionSql(fk.onDelete))})`;
    if (fk.onUpdate !== 'NO ACTION') call += `.onUpdate(${str(actionSql(fk.onUpdate))})`;
    extras.push(call);
  }
  return extras;
}

/** Relations (query API): one() on the referencing table, many() / one() back on the referenced one. */
function drizzleRelations(ctx: DrizzleContext): string[] {
  const { tables, varOf, keyOf, tableById, ref, validFk } = ctx;
  interface Rel { line: string; kind: 'one' | 'many' }
  const rels = new Map<string, Rel[]>();
  const fieldNames = new Map(tables.map((t) => [t.id, new Set(t.columns.map((c) => keyOf.get(c.id)!))]));
  const pairCount = new Map<string, number>();
  const pair = (a: string, b: string) => [a, b].sort().join('|');
  for (const t of tables) for (const fk of t.foreignKeys ?? []) if (validFk(t, fk)) pairCount.set(pair(t.id, fk.referencedTableId), (pairCount.get(pair(t.id, fk.referencedTableId)) ?? 0) + 1);
  for (const t of tables) {
    for (const fk of t.foreignKeys ?? []) {
      if (!validFk(t, fk)) continue;
      const parent = tableById.get(fk.referencedTableId)!;
      const named = t.id === parent.id || (pairCount.get(pair(t.id, parent.id)) ?? 0) > 1;
      const colNames = fk.columnIds.map((id) => t.columns.find((c) => c.id === id)!.name);
      const relationName = named ? `${t.name}_${colNames.join('_')}` : undefined;
      const fromColumn = colNames.length === 1 ? /^(.+?)_?(?:id|Id|ID)$/.exec(colNames[0])?.[1] : undefined;
      const forward = unique(safeIdent(fromColumn || parent.name.toLowerCase()), fieldNames.get(t.id)!);
      const oneToOne = (fk.columnIds.length === 1 && t.columns.find((c) => c.id === fk.columnIds[0])?.unique)
        || (t.columns.filter((c) => c.primaryKey).length === fk.columnIds.length && fk.columnIds.every((id) => t.columns.find((c) => c.id === id)?.primaryKey));
      const back = unique(safeIdent(`${toCamelCase(t.name)}${oneToOne || /s$/i.test(t.name) ? '' : 's'}${named ? `By${toPascalCase(colNames.join('_'))}` : ''}`), fieldNames.get(parent.id)!);
      const nameArg = relationName ? `, relationName: ${str(relationName)}` : '';
      const list = rels.get(t.id) ?? [];
      list.push({ kind: 'one', line: `  ${forward}: one(${varOf.get(parent.id)}, { fields: [${fk.columnIds.map((id) => ref(t, id)).join(', ')}], references: [${fk.referencedColumnIds.map((id) => ref(parent, id)).join(', ')}]${nameArg} }),` });
      rels.set(t.id, list);
      const backList = rels.get(parent.id) ?? [];
      backList.push(oneToOne
        ? { kind: 'one', line: `  ${back}: one(${varOf.get(t.id)}${relationName ? `, { relationName: ${str(relationName)} }` : ''}),` }
        : { kind: 'many', line: `  ${back}: many(${varOf.get(t.id)}${relationName ? `, { relationName: ${str(relationName)} }` : ''}),` });
      rels.set(parent.id, backList);
    }
  }
  const blocks: string[] = [];
  for (const t of tables) {
    const list = rels.get(t.id);
    if (!list?.length) continue;
    ctx.orm.add('relations');
    const helpers = ['one', 'many'].filter((k) => list.some((r) => r.kind === k)).join(', ');
    const v = varOf.get(t.id)!;
    blocks.push([`export const ${unique(`${v}Relations`, ctx.taken)} = relations(${v}, ({ ${helpers} }) => ({`, ...list.map((r) => r.line), '}));'].join('\n'));
  }
  return blocks;
}
