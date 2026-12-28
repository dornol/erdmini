import { protectNativeBinaryTypes } from './ddl-native-types';
import { protectEscapedSqlIdentifiers } from './sql-identifiers';
import { applyRawConstraints, extractRawConstraints, collectNationalTypes, stripCreateTableChecks, stripHandledAlters, stripOuterParens, stripPartitionClauses } from './ddl-import-raw';
import { decodeUnicodeStrings, preprocessPostgres, replaceUnknownColumnTypes } from './ddl-import-postgres';
import { rewriteComputedColumns, stripUnsupportedClauses } from './ddl-import-compat';
import { isJsonValidCheck, stripPostgresCasts } from './ddl-export-expr';
import type { Column, ColumnType, Dialect, Table } from '#lib/types/erd.ts';
import { generateId } from '#lib/utils/common.ts';
import { DEFAULT_MESSAGES, type DDLImportMessages, type ImportResult } from './ddl-import-types';
import { hoistH2Comments, normalizeH2Types } from './ddl-import-oracle';
import { buildTableFromCreateStmt, collectAlterConstraints, resolveParsedForeignKeys } from './ddl-import-ast';
import { type PreprocessedData, extractCheckConstraints, extractIndexStatements, parseSqlToAst } from './ddl-import-parse';
import { applyIndexStatements, applyMssqlAlterFKs, applyMssqlAlterUQs, applyPreprocessedComments, extractFkConstraintNames, nameForeignKeys } from './ddl-import-apply';
import { normalizeMysqlColumn, qualifyByUseDatabase, unquoteNumericDefault } from './ddl-import-mysql';
import { normalizeSqliteColumnTypes, normalizeSqliteTypes } from './ddl-import-sqlite';

export { splitSqlStatements, stripSqlComments } from './sql-text';
export { normalizeType } from './ddl-import-ast';
export { extractFkConstraintNames } from './ddl-import-apply';
export { decodeUnicodeStrings } from './ddl-import-postgres';
export { hoistH2Comments } from './ddl-import-oracle';
export { qualifyByUseDatabase } from './ddl-import-mysql';

// Re-export public types for external consumers
export type { DDLImportMessages, ImportResult, ParsedFK, ParsedIndex } from './ddl-import-types';

type Prepared = ReturnType<typeof prepareSql>;

export async function importDDL(sql: string, dialect: Dialect = 'mysql', messages?: DDLImportMessages): Promise<ImportResult> {
  const msg = messages ?? DEFAULT_MESSAGES;
  const errors: string[] = [];
  const warnings: string[] = [];
  const tables: Table[] = [];
  const existingNames: string[] = [];

  const prep = prepareSql(sql, dialect, warnings);
  const { identifiers } = prep;
  const result = () => ({ tables, errors: errors.map(identifiers.restoreName), warnings: warnings.map(identifiers.restoreName) });

  // Step 1: Parse SQL to AST
  const parseResult = await parseSqlToAst(prep.sql, dialect, errors);
  if (!parseResult) return result();
  const { stmts, preprocessed } = parseResult;
  if (stmts.length === 0 && errors.length === 0) {
    errors.push(msg.noCreateTable());
    return result();
  }

  // Step 2: Collect ALTER TABLE FK/UQ and COMMENT ON
  const alterConstraints = collectAlterConstraints(stmts);
  resolveTypeAliases(stmts, prep.nativeBinary);

  // Step 3: Process CREATE TABLE statements
  for (const stmt of stmts) {
    if (stmt.type !== 'create' || stmt.keyword !== 'table') continue;
    try {
      tables.push(buildTableFromCreateStmt(stmt, dialect, tables.length, existingNames, alterConstraints, prep.checkConstraints, warnings));
    } catch (e) {
      errors.push(msg.tableParseError({ error: e instanceof Error ? e.message : String(e) }));
    }
  }
  if (tables.length === 0) {
    errors.push(msg.noCreateTable());
    return result();
  }

  // Step 4: Resolve foreign keys (second pass)
  resolveParsedForeignKeys(tables, errors, msg);

  // Step 5: Apply external constraints
  applyMssqlAlterFKs(tables, preprocessed.mssqlAlterFKs);
  applyMssqlAlterUQs(tables, preprocessed.mssqlAlterUQs);
  applyIndexStatements(tables, prep.parsedIndexes, warnings);
  applyRawConstraints(tables, prep.rawConstraints, warnings);
  applyNationalTypes(tables, prep.nationalTypes);
  applyInherits(tables, prep.inherits);
  applyMssqlTypes(tables, preprocessed, warnings);
  // MSSQL sp_addextendedproperty comments; Oracle/H2 comments and identity columns
  applyPreprocessedComments(tables, preprocessed.mssqlComments, null);
  applyPreprocessedComments(tables, preprocessed.preprocessedComments, preprocessed.preprocessedIdentity);

  for (const table of tables) finishTable(table, tables, dialect, prep);
  return result();
}

/**
 * The DDL as the parser can read it, with what the rewrites would lose read beforehand:
 * constraints, CHECKs, index statements, national types, INHERITS, escaped names.
 */
function prepareSql(sql: string, dialect: Dialect, warnings: string[]) {
  // client meta-commands are no SQL: psql's \restrict / \unrestrict (pg_dump 16.10+), \connect, \set …
  sql = sql.replace(/^[ \t]*\\[a-z!?][^\n]*$/gim, '');
  if (dialect === 'postgresql' || dialect === 'h2') sql = decodeUnicodeStrings(sql);
  // UNIQUE NULLS [NOT] DISTINCT (PostgreSQL 15+, H2 SCRIPT): a unique key all the same
  sql = sql.replace(/\bUNIQUE\s+NULLS\s+(?:NOT\s+)?DISTINCT\b/gi, 'UNIQUE');
  if (dialect === 'h2') sql = hoistH2Comments(sql);
  const fkNames = extractFkConstraintNames(sql);
  let fkIndexNames = new Set<string>();
  if (dialect === 'mysql' || dialect === 'mariadb') {
    sql = qualifyByUseDatabase(sql);
    // charset introducers in expression defaults: DEFAULT (_utf8mb4'{}')
    sql = sql.replace(/(?<![\w'])_(?:utf8mb4|utf8mb3|utf8|latin1|binary|ascii|ucs2|utf16|utf32)\s*(?=')/gi, '');
    // InnoDB makes an index for each FK, named after the constraint; SHOW CREATE TABLE lists it
    fkIndexNames = new Set([...sql.matchAll(/\bCONSTRAINT\s+(`(?:[^`]|``)+`|\w+)\s+FOREIGN\s+KEY\b/gi)].map((m) => m[1].replace(/`/g, '').toLowerCase()));
  }
  if (dialect === 'oracle') {
    // DBMS_METADATA: an index on TIMESTAMP WITH TIME ZONE is on SYS_EXTRACT_UTC(col)
    sql = sql.replace(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b[^;]*;/gi, (stmt) => stmt.replace(/\bSYS_EXTRACT_UTC\s*\(\s*("[^"]+"|\w+)\s*\)/gi, '$1'));
  }
  const identifiers = protectEscapedSqlIdentifiers(sql, dialect);
  sql = identifiers.sql;
  // Read from the raw text before any dialect rewrite below can damage it,
  // then drop what the parsers choke on but is already captured here
  const rawConstraints = extractRawConstraints(sql);
  const checkConstraints = extractCheckConstraints(sql);
  const parsedIndexes = extractIndexStatements(sql);
  sql = stripCreateTableChecks(sql);
  if (dialect !== 'mssql') sql = stripHandledAlters(sql);
  const nationalTypes = dialect === 'oracle' || dialect === 'h2' ? collectNationalTypes(sql) : new Map<string, Map<string, ColumnType>>();
  let inherits = new Map<string, string[]>();
  if (dialect === 'postgresql') {
    const pg = preprocessPostgres(sql);
    sql = pg.sql;
    warnings.push(...pg.warnings);
    inherits = pg.inherits;
  }
  if (dialect === 'mysql' || dialect === 'mariadb') sql = stripPartitionClauses(sql);
  sql = stripUnsupportedClauses(sql, dialect, rawConstraints, warnings);
  sql = rewriteComputedColumns(sql, dialect, warnings);
  if (dialect === 'oracle') sql = replaceUnknownColumnTypes(sql, warnings, ['long', 'rowversion']);
  if (dialect === 'h2') sql = replaceUnknownColumnTypes(normalizeH2Types(sql), warnings, ['varchar_ignorecase', 'identity', 'binary', 'tinyint', 'character', 'bool']);

  // Strip bracket identifiers (MSSQL preprocessor handles this separately)
  if (dialect !== 'mssql') sql = sql.replace(/\[([^\]]+)\]/g, '$1');
  // MySQL/MariaDB: convert `charset` shorthand to `CHARACTER SET` (parser only accepts full form)
  if (dialect === 'mysql' || dialect === 'mariadb') sql = sql.replace(/\bcharset\s+/gi, 'CHARACTER SET ');
  if (dialect === 'sqlite') sql = prepareSqlite(sql);
  // The PostgreSQL parser reads fixed-length `character(n)` as CHARACTER VARYING
  sql = sql.replace(/\bcharacter(?!\s+varying)(\s*\()/gi, 'char$1');

  const nativeBinary = protectNativeBinaryTypes(dialect === 'oracle' || dialect === 'h2' ? sql : '');
  if (dialect === 'oracle' || dialect === 'h2') sql = nativeBinary.sql;

  return { sql, identifiers, fkNames, fkIndexNames, rawConstraints, checkConstraints, parsedIndexes, nationalTypes, inherits, nativeBinary };
}

/** SQLite: no system tables, no "main." prefix, REFERENCES with a column list, type names the parser knows. */
function prepareSqlite(sql: string): string {
  sql = sql.replace(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:main\.)?["`]?sqlite_\w+["`]?\s*\([^)]*\)\s*;/gi, '');
  sql = sql.replace(/\bmain\./gi, '');
  sql = normalizeSqliteColumnTypes(sql);
  sql = sql.replace(/\breferences\s+(\w+)\b(?!\s*\()/gi, 'references $1(id)');
  // DB Browser for SQLite writes PRIMARY KEY("id" AUTOINCREMENT); identity is read by extractRawConstraints
  sql = sql.replace(/(\bprimary\s+key\s*\([^)]*?)\s+autoincrement\b/gi, '$1');
  // SQLite allows any type name — normalize ones the parser doesn't recognize
  return normalizeSqliteTypes(sql);
}

/** Columns of a CREATE TYPE … AS ENUM type, and native binary types protected from the parser. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function resolveTypeAliases(stmts: any[], nativeBinary: Prepared['nativeBinary']): void {
  const enumTypes = new Map(stmts.filter(stmt => stmt.type === 'create' && stmt.keyword === 'type' && stmt.resource === 'enum').map(stmt => [stmt.name.name, stmt.create_definitions]));
  for (const stmt of stmts) {
    if (stmt.type !== 'create' || stmt.keyword !== 'table') continue;
    for (const def of stmt.create_definitions ?? []) {
      const enumValues = enumTypes.get(def.definition?.dataType);
      if (enumValues) def.definition = { dataType: 'ENUM', expr: enumValues };
      const native = nativeBinary.types.get(def.definition?.length);
      if (native) def.definition = { ...def.definition, dataType: native.type, length: native.length };
    }
  }
}

/** Oracle / H2 national character types the parser reads as plain ones. */
function applyNationalTypes(tables: Table[], nationalTypes: Prepared['nationalTypes']): void {
  for (const [tableName, cols] of nationalTypes) {
    const table = tables.find((t) => t.name === tableName);
    for (const col of table?.columns ?? []) {
      const type = cols.get(col.name.toLowerCase());
      if (!type) continue;
      col.type = type;
      if (type === 'NTEXT') col.length = undefined;
    }
  }
}

/** PostgreSQL INHERITS: the child also has the parent's columns (keys are not inherited). */
function applyInherits(tables: Table[], inherits: Prepared['inherits']): void {
  for (const [childName, parents] of inherits) {
    const child = tables.find((t) => t.name === childName);
    if (!child) continue;
    const inherited = parents.flatMap((name) => tables.find((t) => t.name === name)?.columns ?? [])
      .filter((c) => !child.columns.some((own) => own.name === c.name))
      .map((c) => ({ ...c, id: generateId(), primaryKey: false, unique: false, autoIncrement: false }));
    child.columns.unshift(...inherited);
  }
}

/** SQL Server types the preprocessor rewrote for the parser, restored on the columns. */
function applyMssqlTypes(tables: Table[], preprocessed: PreprocessedData, warnings: string[]): void {
  const columnsOf = function* <V>(byTable: Map<string, Map<string, V> | Set<string>>) {
    for (const [tableName, cols] of byTable) {
      const table = tables.find((t) => t.name === tableName);
      if (!table) continue;
      for (const entry of cols) {
        const [colName, value] = (typeof entry === 'string' ? [entry, undefined] : entry) as [string, V];
        const col = table.columns.find((c) => c.name.toLowerCase() === colName);
        if (col) yield [col, value] as const;
      }
    }
  };
  // datetime2(N): the precision as the column's length
  for (const [col, precision] of columnsOf(preprocessed.mssqlDt2Precisions)) {
    if (col.type === 'DATETIME' || col.type === 'TIMESTAMP') col.length = precision;
  }
  // DATETIMEOFFSET (mapped to DATETIME)
  for (const [col, precision] of columnsOf(preprocessed.mssqlDatetimeoffsetCols)) {
    col.type = 'DATETIMEOFFSET';
    col.length = precision;
  }
  // MONEY / SMALLMONEY (mapped to DECIMAL)
  for (const [col] of columnsOf(preprocessed.mssqlMoneyCols)) {
    col.type = 'MONEY';
    col.length = undefined;
    col.scale = undefined;
  }
  warnings.push(...preprocessed.mssqlTypeWarnings);
  // uniqueidentifier / (max)
  for (const [col, restored] of columnsOf(preprocessed.mssqlRestoredTypes)) {
    col.type = restored.type;
    col.length = restored.length;
  }
}

/** Names restored, dialect quirks undone, FKs named, InnoDB's FK indexes dropped. */
function finishTable(table: Table, tables: Table[], dialect: Dialect, prep: Prepared): void {
  const { identifiers, fkIndexNames } = prep;
  table.name = identifiers.restoreName(table.name);
  if (table.schema) table.schema = identifiers.restoreName(table.schema);
  for (const column of table.columns) finishColumn(column, dialect, identifiers);
  for (const key of [...table.uniqueKeys, ...table.indexes]) {
    if (key.name) key.name = identifiers.restoreName(key.name);
  }
  nameForeignKeys(table, tables, prep.fkNames, dialect);
  // the index InnoDB made for an FK says nothing the FK does not
  if (fkIndexNames.size) {
    table.indexes = table.indexes.filter((ix) => ix.unique || !ix.name || !fkIndexNames.has(ix.name.toLowerCase())
      || !table.foreignKeys.some((fk) => fk.columnIds.join() === ix.columnIds.join()));
  }
}

function finishColumn(column: Column, dialect: Dialect, identifiers: Prepared['identifiers']): void {
  column.name = identifiers.restoreName(column.name);
  if (column.check) column.check = identifiers.restoreSql(column.check);
  // PostgreSQL casts in a CHECK ((amount >= (0)::numeric)) only PostgreSQL reads
  if (column.check && dialect === 'postgresql') column.check = stripOuterParens(stripPostgresCasts(column.check));
  if (dialect === 'postgresql') unquoteNumericDefault(column);
  // MariaDB's JSON alias adds CHECK (json_valid(col)): the type already says it
  if (column.check && (dialect === 'mysql' || dialect === 'mariadb') && isJsonValidCheck(column.check)) {
    delete column.check;
    if (column.type === 'TEXT') column.type = 'JSON';
  }
  if (column.defaultValue) column.defaultValue = identifiers.restoreSql(column.defaultValue);
  if (dialect === 'mysql' || dialect === 'mariadb') normalizeMysqlColumn(column);
  // Oracle FLOAT is FLOAT(126)
  if (dialect === 'oracle' && column.type === 'FLOAT' && column.length === 126) column.length = undefined;
  // H2 SCRIPT writes literals in a CHECK as CAST(0 AS NUMERIC(1))
  if (column.check && dialect === 'h2') column.check = column.check.replace(/\bCAST\s*\(\s*(-?\d+(?:\.\d+)?)\s+AS\s+\w+(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?\s*\)/gi, '$1');
}
