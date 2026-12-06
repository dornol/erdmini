import { protectNativeBinaryTypes } from './ddl-native-types';
import { protectEscapedSqlIdentifiers } from './sql-identifiers';
import {
  applyRawConstraints, createTableBodies, extractRawConstraints, maskStrings, matchParen, splitTopLevel,
  collectNationalTypes, rewriteColumnDefs, statementTableName, stripCreateTableChecks, stripHandledAlters, stripOuterParens, stripPartitionClauses, unquoteIdent,
} from './ddl-import-raw';
import { preprocessPostgres, replaceUnknownColumnTypes } from './ddl-import-postgres';
import { stripUnsupportedClauses } from './ddl-import-compat';
import { isJsonValidCheck, stripPostgresCasts } from './ddl-export-expr';
import type { Column, ColumnLength, ColumnType, Dialect, ForeignKey, ReferentialAction, Table, TableIndex, UniqueKey } from '$lib/types/erd';
import { COLUMN_TYPES, UNSIGNED_TYPES } from '$lib/types/erd';
import { splitSqlStatements, stripSqlComments } from './sql-text';
import { defaultConstraintName } from './ddl-export';
export { splitSqlStatements, stripSqlComments } from './sql-text';
import { generateId } from '$lib/utils/common';
import { DEFAULT_MESSAGES, parseRefAction, type ParsedIndex } from './ddl-import-types';
import type { DDLImportMessages, ImportResult } from './ddl-import-types';
import type { MSSQLAlterFK, MSSQLAlterUQ } from './ddl-import-mssql';
import { preprocessMSSQL, cleanMSSQLStatement } from './ddl-import-mssql';
import { preprocessOracle, preprocessH2, normalizeH2Types } from './ddl-import-oracle';
import { IMPORT_GRID_COLS, IMPORT_GRID_GAP_X, IMPORT_GRID_GAP_Y, IMPORT_GRID_OFFSET } from '$lib/constants/layout';

// Re-export public types for external consumers
export type { DDLImportMessages, ImportResult, ParsedFK, ParsedIndex } from './ddl-import-types';

// ─── Type normalization ──────────────────────────────────────────────

export function normalizeType(raw: string): ColumnType {
  return normalizeTypeInternal(raw).type;
}

function normalizeTypeInternal(raw: string): { type: ColumnType; warning?: { original: string; normalized: string } } {
  const upper = raw.toUpperCase().trim();

  // MSSQL (MAX) types
  if (upper.includes('(MAX)')) {
    if (upper.startsWith('NVARCHAR') || upper.startsWith('NCHAR')) return { type: 'NTEXT' };
    return { type: 'TEXT' };
  }

  const base = upper.replace(/\s*\([^)]*\)/, '').trim();

  // PostgreSQL arrays (text[], integer[][]) have no ERD equivalent: keep the element type
  if (/\[\s*\d*\s*\]$/.test(base)) {
    const element = normalizeTypeInternal(base.replace(/(\[\s*\d*\s*\])+$/, ''));
    return { type: element.type, warning: { original: raw.trim(), normalized: element.type } };
  }

  if (base === 'SERIAL') return { type: 'INT' };
  if (base === 'BIGSERIAL') return { type: 'BIGINT' };
  if (base === 'SMALLSERIAL') return { type: 'SMALLINT' };
  if (base === 'INTEGER') return { type: 'INT' };
  if (base === 'TINYTEXT' || base === 'MEDIUMTEXT' || base === 'LONGTEXT') return { type: 'TEXT' };
  if (base === 'TINYBLOB' || base === 'MEDIUMBLOB' || base === 'LONGBLOB') return { type: 'BLOB' };
  if (base === 'BOOL') return { type: 'BOOLEAN' };
  if (base === 'DATETIME') return { type: 'DATETIME' };
  if (base === 'TIMESTAMP' || base === 'DATETIME2') return { type: 'TIMESTAMP' };
  // PostgreSQL's timestamptz is TIMESTAMP WITH TIME ZONE
  if (base === 'TIMESTAMPTZ') return { type: 'DATETIMEOFFSET' };
  if (base === 'DATETIMEOFFSET') return { type: 'DATETIMEOFFSET' };
  if (base === 'YEAR') return { type: 'YEAR' };
  if (base === 'INTERVAL' || base.startsWith('INTERVAL ')) return { type: 'INTERVAL' };
  if (base === 'MONEY' || base === 'SMALLMONEY') return { type: 'MONEY' };
  if (base === 'DOUBLE PRECISION') return { type: 'DOUBLE' };
  if (base === 'JSONB') return { type: 'JSONB' };
  if (base === 'IMAGE' || base === 'BYTEA') return { type: 'BLOB' };
  if (base === 'CHARACTER VARYING' || base === 'NVARCHAR2') return { type: 'VARCHAR' };
  if (base === 'VARCHAR2') return { type: 'VARCHAR' };
  if (base === 'NVARCHAR') return { type: 'NVARCHAR' };
  if (base === 'NCHAR') return { type: 'NCHAR' };
  if (base === 'NTEXT') return { type: 'NTEXT' };
  if (base === 'CHARACTER') return { type: 'CHAR' };
  if (base === 'UNIQUEIDENTIFIER') return { type: 'UUID' };
  if (base === 'NUMBER') return { type: 'DECIMAL' };
  if (base === 'CLOB' || base === 'NCLOB' || base === 'LONG') return { type: 'TEXT' };
  if (base === 'RAW') return { type: 'VARBINARY' };
  if (base === 'BINARY_DOUBLE') return { type: 'DOUBLE' };
  if (base === 'BINARY_FLOAT') return { type: 'FLOAT' };
  if (base === 'ENUM') return { type: 'ENUM' };

  if ((COLUMN_TYPES as readonly string[]).includes(base)) return { type: base as ColumnType };
  return { type: 'VARCHAR', warning: { original: raw.trim(), normalized: 'VARCHAR' } };
}

// ─── Reserved-word column name quoting ───────────────────────────────

/**
 * Words that node-sql-parser rejects as bare column names.
 * We quote them in CREATE TABLE bodies before parsing.
 */
const PARSER_RESERVED = new Set([
  'explain','show','key','call','read','write','end','insert','update','delete',
  'drop','table','create','alter','into','set','truncate','desc','asc','order',
  'group','by','from','where','join','add','rename','values','limit','between',
  'in','exists','not','null','is','cross','outer','pivot','unpivot','else',
  'case','when','then','session','left','json','select','like','grant','revoke',
  'lock','use','open','close','return','begin','if','replace',
  // MySQL-specific
  'get','right','option','rank','row','rows','range','over','partition',
  'cursor','fetch','function','procedure','trigger','database','schema',
  'default','references','signal','condition','loop','repeat','leave',
  'iterate','declare','continue',
  // PostgreSQL-specific
  'offset',
  // shared — also constraint keywords (skip-list prevents false quoting)
  'primary','unique','foreign','constraint','check',
]);

/**
 * Quote reserved-word column names inside CREATE TABLE bodies so the parser
 * can handle them.  Works by finding each CREATE TABLE (...) body, splitting
 * by top-level commas, and quoting the first identifier of each column def
 * if it is a reserved word and not already quoted.
 */
function quoteReservedColumnNames(sql: string, dialect: Dialect): string {
  const q = (dialect === 'mysql' || dialect === 'mariadb') ? '`' : '"';
  // Match CREATE TABLE ... ( with paren depth
  const headerRe = /create\s+table\s+(?:(?:if\s+not\s+exists)\s+)?(?:[\w."'`[\]]+\.)?[\w"'`[\]]+\s*\(/gi;
  let result = '';
  let lastEnd = 0;
  let hm: RegExpExecArray | null;

  while ((hm = headerRe.exec(sql)) !== null) {
    const bodyStart = hm.index + hm[0].length;
    // Find matching closing paren
    let depth = 1, i = bodyStart;
    while (i < sql.length && depth > 0) {
      if (sql[i] === '(') depth++;
      else if (sql[i] === ')') depth--;
      if (depth > 0) i++;
    }
    if (depth !== 0) continue;
    const bodyEnd = i; // index of closing ')'

    // Append everything before the body
    result += sql.slice(lastEnd, bodyStart);

    // Process body: split by top-level commas
    const body = sql.slice(bodyStart, bodyEnd);
    const parts: string[] = [];
    let d = 0, s = 0;
    for (let j = 0; j < body.length; j++) {
      if (body[j] === '(') d++;
      else if (body[j] === ')') d--;
      else if (body[j] === ',' && d === 0) {
        parts.push(body.slice(s, j));
        s = j + 1;
      }
    }
    parts.push(body.slice(s));

    const quotedParts = parts.map(part => {
      // Match leading whitespace + first bare identifier
      const m = part.match(/^(\s*)([\w]+)(.*)/s);
      if (!m) return part;
      const [, ws, word, rest] = m;
      // Skip table-level constraints
      if (/^(constraint|primary|foreign|unique|check|index|key)$/i.test(word)) return part;
      // Quote if reserved
      if (PARSER_RESERVED.has(word.toLowerCase())) {
        return `${ws}${q}${word}${q}${rest}`;
      }
      return part;
    });

    result += quotedParts.join(',');
    lastEnd = bodyEnd;
    headerRe.lastIndex = bodyEnd;
  }

  result += sql.slice(lastEnd);
  return result;
}

/**
 * Some parsers reject named column constraints even when the underlying
 * constraint is supported, e.g. `email VARCHAR(255) CONSTRAINT uq UNIQUE`.
 * Keep table-level constraint names intact and strip only names embedded in
 * column definitions.
 */
function stripNamedColumnConstraintPrefixes(sql: string): string {
  const headerRe = /create\s+table\s+(?:(?:if\s+not\s+exists)\s+)?(?:[\w."'`[\]]+\.)?[\w"'`[\]]+\s*\(/gi;
  let result = '';
  let lastEnd = 0;
  let hm: RegExpExecArray | null;

  while ((hm = headerRe.exec(sql)) !== null) {
    const bodyStart = hm.index + hm[0].length;
    let depth = 1, i = bodyStart;
    while (i < sql.length && depth > 0) {
      if (sql[i] === '(') depth++;
      else if (sql[i] === ')') depth--;
      if (depth > 0) i++;
    }
    if (depth !== 0) continue;
    const bodyEnd = i;

    result += sql.slice(lastEnd, bodyStart);

    const body = sql.slice(bodyStart, bodyEnd);
    const parts: string[] = [];
    let d = 0, s = 0;
    for (let j = 0; j < body.length; j++) {
      if (body[j] === '(') d++;
      else if (body[j] === ')') d--;
      else if (body[j] === ',' && d === 0) {
        parts.push(body.slice(s, j));
        s = j + 1;
      }
    }
    parts.push(body.slice(s));

    const cleanedParts = parts.map((part) => {
      const firstWord = part.match(/^\s*[\[`"]?(\w+)/)?.[1] ?? '';
      if (/^(constraint|primary|foreign|unique|check|index|key)$/i.test(firstWord)) return part;
      return part.replace(
        /\bconstraint\s+(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|\w+)\s+(?=unique\b|primary\s+key\b|not\s+null\b|check\b|references\b)/gi,
        '',
      );
    });

    result += cleanedParts.join(',');
    lastEnd = bodyEnd;
    headerRe.lastIndex = bodyEnd;
  }

  return result + sql.slice(lastEnd);
}

// ─── AST helpers ─────────────────────────────────────────────────────

function extractColumnName(col: any): string {
  if (typeof col === 'string') return col;
  if (col?.expr?.value) return col.expr.value;
  if (col?.value) return col.value;
  return String(col);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractDefaultValue(def: any): string | undefined {
  if (!def) return undefined;
  const val = def.value;
  if (!val) return undefined;
  if (val.type === 'number') return String(val.value);
  if (val.type === 'single_quote_string') return `'${val.value}'`;
  // DEFAULT NULL is what a nullable column has anyway (mysqldump writes it on every one)
  if (val.type === 'null') return undefined;
  if (val.type === 'bool') return val.value ? 'TRUE' : 'FALSE';
  // bare keyword such as Oracle SYSDATE / CURRENT_USER parsed as a column reference
  if (val.type === 'column_ref' && !val.table) {
    const name = val.column?.expr?.value ?? val.column;
    if (typeof name === 'string') return name;
  }
  // PostgreSQL casts: '{}'::jsonb, 'new'::order_status → keep the value
  if (val.type === 'cast' && val.expr) return extractDefaultValue({ value: val.expr });
  if (val.type === 'function') {
    // e.g. getdate(), CURRENT_TIMESTAMP(), NOW()
    const funcName = val.name?.name?.[0]?.value ?? val.name?.value ?? 'UNKNOWN';
    const args = val.args?.value;
    if (args && args.length > 0) {
      return `${funcName}(${args.map((a: any) => extractDefaultValue({ value: a }) ?? a.value ?? a).join(', ')})`;
    }
    // SQL-standard niladic functions are written without parentheses
    // (PostgreSQL and SQLite reject CURRENT_TIMESTAMP())
    if (/^(?:current_timestamp|current_date|current_time|localtimestamp|localtime)$/i.test(funcName)) return funcName.toUpperCase();
    return `${funcName}()`;
  }
  if (typeof val.value === 'string') return val.value;
  if (typeof val.value === 'number') return String(val.value);
  // Fallback: avoid [object Object]
  if (val.value !== undefined && val.value !== null) return String(val.value);
  return undefined;
}

function getUniqueName(name: string, existing: string[]): string {
  if (!existing.includes(name)) return name;
  let i = 1;
  while (existing.includes(`${name}_${i}`)) i++;
  return `${name}_${i}`;
}

interface ParsedFK {
  columnNames: string[];
  refTableName: string;
  refColumnNames: string[];
  onDelete: ReferentialAction;
  onUpdate: ReferentialAction;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractFKFromRefDef(refDef: any, fkColumns: any[]): ParsedFK | null {
  if (!refDef) return null;
  // Skip ON UPDATE CURRENT_TIMESTAMP() — parser puts it in reference_definition
  // but without a table reference, it's not a real FK
  if (!refDef.table?.[0]?.table) return null;
  const refTable = refDef.table[0].table;
  const refCols = refDef.definition ?? [];
  let onDelete: ReferentialAction = 'NO ACTION';
  let onUpdate: ReferentialAction = 'NO ACTION';
  if (refDef.on_action) {
    for (const act of refDef.on_action) {
      const val = act.value?.value ?? '';
      if (act.type === 'on delete') onDelete = parseRefAction(val);
      if (act.type === 'on update') onUpdate = parseRefAction(val);
    }
  }
  const columnNames: string[] = [];
  const refColumnNames: string[] = [];
  for (let i = 0; i < fkColumns.length; i++) {
    columnNames.push(extractColumnName(fkColumns[i]?.column ?? fkColumns[i]));
    refColumnNames.push(extractColumnName(refCols[i]?.column ?? refCols[i]));
  }
  return { columnNames, refTableName: refTable, refColumnNames, onDelete, onUpdate };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function resolveParser(mod: any): any {
  const Parser = mod.Parser ?? mod.default?.Parser;
  if (!Parser) throw new Error('Parser not found in module');
  return new Parser();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getParser(dialect: Dialect): Promise<any> {
  switch (dialect) {
    case 'mysql':
      return resolveParser(await import('node-sql-parser/build/mysql'));
    case 'mariadb':
      return resolveParser(await import('node-sql-parser/build/mariadb'));
    case 'postgresql':
      return resolveParser(await import('node-sql-parser/build/postgresql'));
    case 'mssql':
      return resolveParser(await import('node-sql-parser/build/transactsql'));
    case 'sqlite':
      return resolveParser(await import('node-sql-parser/build/sqlite'));
    case 'oracle':
    case 'h2':
      return resolveParser(await import('node-sql-parser/build/postgresql'));
  }
}

// ─── Raw SQL extraction ──────────────────────────────────────────────

/**
 * Extract inline column-level CHECK constraints from raw SQL.
 * Returns Map<tableName, Map<columnName, checkExpression>>
 */
function extractCheckConstraints(sql: string): Map<string, Map<string, string>> {
  const result = new Map<string, Map<string, string>>();
  for (const ct of createTableBodies(sql)) {
    for (const colDef of splitTopLevel(ct.body)) {
      const trimmed = colDef.trim();
      if (/^(constraint|primary|foreign|unique|check|index|key)\b/i.test(trimmed)) continue;
      const colNameMatch = trimmed.match(/^(\[[^\]]+\]|"[^"]+"|`[^`]+`|[\w$]+)\s+/);
      if (!colNameMatch) continue;
      const colName = unquoteIdent(colNameMatch[1]);
      const checkMatch = maskStrings(trimmed).match(/\bcheck\s*\(/i);
      if (!checkMatch) continue;
      const open = checkMatch.index! + checkMatch[0].length - 1;
      const close = matchParen(trimmed, open);
      if (close === -1) continue;
      if (!result.has(ct.name)) result.set(ct.name, new Map());
      result.get(ct.name)!.set(colName, stripOuterParens(trimmed.slice(open + 1, close)));
    }
  }
  return result;
}

/**
 * Extract CREATE [UNIQUE] INDEX statements from raw SQL via regex.
 */
function extractIndexStatements(sql: string): ParsedIndex[] {
  const results: ParsedIndex[] = [];
  const identifier = String.raw`(?:\[(?:[^\]]|\]\])+\]|"(?:[^"]|"")+"|\x60(?:[^\x60]|\x60\x60)+\x60|[\w$]+)`;
  const pattern = new RegExp(String.raw`create\s+(unique\s+)?(?:nonclustered\s+)?index\s+(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?(?:${identifier}\s*\.\s*)?(${identifier})\s+on\s+(?:only\s+)?(?:${identifier}\s*\.\s*)?(${identifier})\s*(?:using\s+\w+\s*)?\(((?:[^()]|\([^()]*\))+)\)`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(sql)) !== null) {
    const unique = !!m[1];
    const name = unquoteIdent(m[2]);
    const tableName = unquoteIdent(m[3]);
    const parts = splitTopLevel(m[4]).map((s) => s.trim().replace(/\s+(?:ASC|DESC|NULLS\s+(?:FIRST|LAST))\b[\s\S]*$/i, '').replace(/\s+COLLATE\s+\S+/i, '').replace(/\s+\w+_ops\b/i, '').replace(/\s*\(\s*\d+\s*\)$/, '').trim()).filter(Boolean);
    const isColumn = new RegExp(String.raw`^${identifier}$`);
    const expressions = parts.filter((p) => !isColumn.test(p));
    // the rest of the statement: INCLUDE (…), WITH (…), WHERE …
    const masked = maskStrings(sql.slice(pattern.lastIndex));
    const end = masked.search(/;|^\s*go\b|\bcreate\s/im);
    const tail = sql.slice(pattern.lastIndex, pattern.lastIndex + (end === -1 ? masked.length : end));
    const where = maskStrings(tail).match(/\bwhere\b([\s\S]*?)(?=\bwith\s*\(|\bon\s+\[|$)/i);
    results.push({
      tableName, columnNames: parts.filter((p) => isColumn.test(p)).map(unquoteIdent), name, unique,
      ...(expressions.length ? { expressions } : {}),
      ...(where ? { where: stripOuterParens(tail.slice(where.index! + 5, where.index! + where[0].length).trim()) } : {}),
    });
  }
  return results;
}

// ─── Step 1: Preprocess SQL and parse to AST ─────────────────────────

interface PreprocessedData {
  mssqlComments: { tableComments: Map<string, string>; colComments: Map<string, Map<string, string>> } | null;
  mssqlAlterFKs: MSSQLAlterFK[];
  mssqlAlterUQs: MSSQLAlterUQ[];
  mssqlDt2Precisions: Map<string, Map<string, number>>;
  mssqlDatetimeoffsetCols: Map<string, Map<string, number | undefined>>;
  mssqlMoneyCols: Map<string, Set<string>>;
  mssqlRestoredTypes: Map<string, Map<string, { type: ColumnType; length?: ColumnLength }>>;
  mssqlTypeWarnings: string[];
  preprocessedComments: { tableComments: Map<string, string>; colComments: Map<string, Map<string, string>> } | null;
  preprocessedIdentity: Map<string, Set<string>> | null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function parseSqlToAst(sql: string, dialect: Dialect, errors: string[]): Promise<{ stmts: any[]; preprocessed: PreprocessedData } | null> {
  let parser;
  try {
    parser = await getParser(dialect);
  } catch (e) {
    errors.push(`Parser load failed: ${e}`);
    return null;
  }

  const preprocessed: PreprocessedData = {
    mssqlComments: null,
    mssqlAlterFKs: [],
    mssqlAlterUQs: [],
    mssqlDt2Precisions: new Map(),
    mssqlDatetimeoffsetCols: new Map(),
    mssqlMoneyCols: new Map(),
    mssqlRestoredTypes: new Map(),
    mssqlTypeWarnings: [],
    preprocessedComments: null,
    preprocessedIdentity: null,
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let stmts: any[];

  if (dialect === 'mssql') {
    // statements are split on ';': a ';' in a comment must not split one
    const result = preprocessMSSQL(stripSqlComments(sql));
    preprocessed.mssqlComments = { tableComments: result.tableComments, colComments: result.colComments };
    preprocessed.mssqlAlterFKs = result.alterFKs;
    preprocessed.mssqlAlterUQs = result.alterUQs;
    preprocessed.mssqlDt2Precisions = result.dt2Precisions;
    preprocessed.mssqlDatetimeoffsetCols = result.datetimeoffsetCols;
    preprocessed.mssqlMoneyCols = result.moneyCols;
    preprocessed.mssqlRestoredTypes = result.restoredTypes;
    preprocessed.mssqlTypeWarnings = result.typeWarnings;
    stmts = [];
    for (const stmtSql of result.statements) {
      const quoted = quoteReservedColumnNames(stripNamedColumnConstraintPrefixes(stmtSql), dialect);
      try {
        const parsed = parser.astify(quoted);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        stmts.push(...arr);
      } catch {
        try {
          const cleaned = quoteReservedColumnNames(stripNamedColumnConstraintPrefixes(cleanMSSQLStatement(stmtSql)), dialect);
          const parsed = parser.astify(cleaned);
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          stmts.push(...arr);
        } catch (e) {
          errors.push(`Parse failed (${statementTableName(stmtSql) ?? 'unknown'}): ${e instanceof Error ? e.message : e}`);
        }
      }
    }
  } else if (dialect === 'oracle') {
    const result = preprocessOracle(sql);
    preprocessed.preprocessedComments = { tableComments: result.tableComments, colComments: result.colComments };
    preprocessed.preprocessedIdentity = result.identityColumns;
    sql = result.cleanedSql;
    stmts = [];
    const rawStmts = splitSqlStatements(sql);
    for (const rawStmt of rawStmts) {
      const trimmed = rawStmt.trim();
      if (!trimmed) continue;
      if (!/^\s*(create\s+table|alter\s+table)\b/i.test(trimmed)) continue;
      try {
        const quoted = quoteReservedColumnNames(stripNamedColumnConstraintPrefixes(trimmed), dialect);
        const parsed = parser.astify(quoted);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        stmts.push(...arr);
      } catch (e) {
        errors.push(`Parse failed (${statementTableName(trimmed) ?? 'unknown'}): ${e instanceof Error ? e.message : e}`);
      }
    }
  } else if (dialect === 'h2') {
    const result = preprocessH2(stripSqlComments(sql));
    preprocessed.preprocessedComments = { tableComments: result.tableComments, colComments: result.colComments };
    preprocessed.preprocessedIdentity = result.identityColumns;
    sql = result.cleanedSql;
    stmts = [];
    const rawStmts = splitSqlStatements(sql);
    for (const rawStmt of rawStmts) {
      const trimmed = rawStmt.trim();
      if (!trimmed) continue;
      try {
        const quoted = quoteReservedColumnNames(stripNamedColumnConstraintPrefixes(trimmed), dialect);
        const parsed = parser.astify(quoted);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        stmts.push(...arr);
      } catch (e) {
        const tName = statementTableName(trimmed);
        if (tName) {
          errors.push(`Parse failed (${tName}): ${e instanceof Error ? e.message : e}`);
        }
      }
    }
  } else {
    try {
      const quoted = quoteReservedColumnNames(stripNamedColumnConstraintPrefixes(sql), dialect);
      const parsed = parser.astify(quoted);
      stmts = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      stmts = [];
      const rawStmts = splitSqlStatements(sql, dialect === 'mysql' || dialect === 'mariadb', dialect === 'postgresql');
      for (const rawStmt of rawStmts) {
        const trimmed = rawStmt.trim();
        if (!trimmed) continue;
        try {
          const quoted = quoteReservedColumnNames(stripNamedColumnConstraintPrefixes(trimmed), dialect);
          // MariaDB's parser omits ADD CONSTRAINT FOREIGN KEY; its MySQL syntax is compatible.
          const statementParser = dialect === 'mariadb' && /^alter\s+table\b/i.test(trimmed)
            ? await getParser('mysql') : parser;
          const parsed = statementParser.astify(quoted);
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          stmts.push(...arr);
        } catch (e) {
          const tName = statementTableName(trimmed);
          if (tName) {
            errors.push(`Parse failed (${tName}): ${e instanceof Error ? e.message : e}`);
          }
        }
      }
    }
  }

  return { stmts, preprocessed };
}

// ─── Step 2: Collect ALTER TABLE FK/UQ and COMMENT ON ────────────────

interface AlterConstraints {
  alterFKMap: Map<string, ParsedFK[]>;
  alterUQMap: Map<string, { columns: string[]; name?: string }[]>;
  tableComments: Map<string, string>;
  colComments: Map<string, Map<string, string>>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collectAlterConstraints(stmts: any[]): AlterConstraints {
  const alterFKMap = new Map<string, ParsedFK[]>();
  const alterUQMap = new Map<string, { columns: string[]; name?: string }[]>();
  const tableComments = new Map<string, string>();
  const colComments = new Map<string, Map<string, string>>();

  for (const stmt of stmts) {
    // ALTER TABLE ... ADD CONSTRAINT FOREIGN KEY / UNIQUE
    if (stmt.type === 'alter' && (stmt.keyword === 'table' || stmt.table)) {
      const tName = stmt.table?.[0]?.table ?? '';
      if (stmt.expr) {
        for (const expr of stmt.expr) {
          const ct = expr.create_definitions?.constraint_type?.toUpperCase() ?? '';
          if (expr.action === 'add' && ct === 'FOREIGN KEY') {
            const fkDefs = expr.create_definitions.definition ?? [];
            const fk = extractFKFromRefDef(expr.create_definitions.reference_definition, fkDefs);
            if (fk) {
              const existing = alterFKMap.get(tName) ?? [];
              existing.push(fk);
              alterFKMap.set(tName, existing);
            }
          } else if (expr.action === 'add' && ct.includes('UNIQUE')) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const uqCols = (expr.create_definitions.definition ?? []).map((d: any) => extractColumnName(d.column));
            const uqName = expr.create_definitions.constraint?.length > 0 ? expr.create_definitions.constraint : undefined;
            if (uqCols.length >= 2) {
              const existing = alterUQMap.get(tName) ?? [];
              existing.push({ columns: uqCols, name: uqName });
              alterUQMap.set(tName, existing);
            }
          }
        }
      }
    }

    // COMMENT ON TABLE / COMMENT ON COLUMN (PostgreSQL)
    if (stmt.type === 'comment') {
      const target = stmt.target;
      const commentVal = String(stmt.expr?.expr?.value ?? '').replace(/''/g, "'");
      if (target?.type === 'table') {
        const tName = target.name?.table ?? '';
        if (tName) tableComments.set(tName, commentVal);
      } else if (target?.type === 'column') {
        const tName = target.name?.table ?? '';
        const cName = extractColumnName(target.name?.column);
        if (tName && cName) {
          if (!colComments.has(tName)) colComments.set(tName, new Map());
          colComments.get(tName)!.set(cName, commentVal);
        }
      }
    }
  }

  return { alterFKMap, alterUQMap, tableComments, colComments };
}

// ─── Step 3: Build Table from CREATE TABLE AST ──────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildTableFromCreateStmt(
  stmt: any,
  dialect: Dialect,
  tableIdx: number,
  existingNames: string[],
  alterConstraints: AlterConstraints,
  checkConstraints: Map<string, Map<string, string>>,
  warnings: string[],
): Table & { _parsedFKs?: ParsedFK[] } {
  const rawTableName = stmt.table?.[0]?.table ?? 'unknown';
  let rawSchemaName: string | undefined = stmt.table?.[0]?.db || undefined;
  if (dialect === 'sqlite' && rawSchemaName === 'main') rawSchemaName = undefined;
  const tableName = getUniqueName(rawTableName, existingNames);
  existingNames.push(tableName);

  const columns: Column[] = [];
  const primaryKeys: string[] = [];
  const uniqueColumns: string[] = [];
  const compositeUniqueGroups: { columns: string[]; name?: string }[] = [];
  const foreignKeys: ParsedFK[] = [];
  const defs = stmt.create_definitions ?? [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const def of defs) {
    if (def.resource === 'column') {
      const colName = extractColumnName(def.column?.column);
      if (/^(unique|primary|foreign|constraint|check|index|references)$/i.test(colName)) continue;
      // 'key' without a real data type is a MySQL KEY index — skip it
      if (/^key$/i.test(colName) && !def.definition?.dataType) continue;
      const rawType = def.definition?.dataType ?? 'VARCHAR';
      const length = def.definition?.length ?? undefined;
      const scale = def.definition?.scale ?? undefined;
      const normalized = normalizeTypeInternal(rawType);
      const withTimeZone = rawType.toUpperCase() === 'TIMESTAMP' && def.definition?.suffix?.join(' ').toUpperCase() === 'WITH TIME ZONE';
      const { warning } = normalized;
      const type = withTimeZone ? 'DATETIMEOFFSET' : normalized.type;
      if (warning) {
        warnings.push(`Type: ${warning.original} → ${warning.normalized} (${tableName}.${colName})`);
      }
      const nullable = def.nullable?.type !== 'not null';
      const isPK = !!def.primary_key;
      const isUnique = !!def.unique;
      const autoInc = !!def.auto_increment || !!def.identity ||
        rawType.toUpperCase() === 'SERIAL' ||
        rawType.toUpperCase() === 'BIGSERIAL' ||
        rawType.toUpperCase() === 'SMALLSERIAL';
      const defaultValue = extractDefaultValue(def.default_val);

      let comment: string | undefined;
      if (def.comment?.value?.value) {
        comment = String(def.comment.value.value).replace(/''/g, "'");
      }

      if (isPK) primaryKeys.push(colName);

      const col: Column = {
        id: generateId(),
        name: colName,
        type,
        nullable: isPK ? false : nullable,
        primaryKey: isPK,
        unique: isUnique,
        autoIncrement: autoInc,
      };
      if (type === 'ENUM') {
        col.enumValues = def.definition?.expr?.value?.map((entry: { value: string }) => entry.value.replace(/''/g, "'"));
      }
      if (length !== undefined) col.length = length;
      if (scale !== undefined) col.scale = scale;
      // MySQL / MariaDB: INT UNSIGNED [ZEROFILL]
      if (def.definition?.suffix?.some((x: unknown) => String(x).toUpperCase() === 'UNSIGNED') && UNSIGNED_TYPES.has(type)) col.unsigned = true;
      if (defaultValue !== undefined) col.defaultValue = defaultValue;
      if (comment) col.comment = comment;

      columns.push(col);

      // Inline REFERENCES (SQLite)
      if (def.reference_definition) {
        const fk = extractFKFromRefDef(def.reference_definition, [{ column: colName }]);
        if (fk) foreignKeys.push(fk);
      }
    } else if (def.resource === 'constraint') {
      const ct = def.constraint_type?.toUpperCase() ?? '';
      if (ct === 'PRIMARY KEY') {
        for (const d of def.definition ?? []) {
          primaryKeys.push(extractColumnName(d.column));
        }
      } else if (ct.includes('UNIQUE')) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const uqCols = (def.definition ?? []).map((d: any) => extractColumnName(d.column));
        const uqName = def.constraint?.length > 0 ? def.constraint : undefined;
        if (uqCols.length >= 2) {
          compositeUniqueGroups.push({ columns: uqCols, name: uqName });
        } else {
          for (const c of uqCols) {
            uniqueColumns.push(c);
          }
        }
      } else if (ct === 'FOREIGN KEY') {
        const fkCols = def.definition ?? [];
        const fk = extractFKFromRefDef(def.reference_definition, fkCols);
        if (fk) foreignKeys.push(fk);
      }
    }
  }

  // Apply table-level PK/UNIQUE to columns
  for (const col of columns) {
    if (primaryKeys.includes(col.name)) {
      col.primaryKey = true;
      col.nullable = false;
    }
    if (uniqueColumns.includes(col.name)) col.unique = true;
  }

  // Table comment from table_options (MySQL/MariaDB)
  let tableComment: string | undefined;
  if (stmt.table_options) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const opt of stmt.table_options) {
      if (opt.keyword === 'comment' && opt.value) {
        tableComment = opt.value.replace(/^'|'$/g, '').replace(/''/g, "'");
      }
    }
  }

  // PostgreSQL COMMENT ON TABLE override
  if (alterConstraints.tableComments.has(rawTableName)) {
    tableComment = alterConstraints.tableComments.get(rawTableName);
  }

  // PostgreSQL COMMENT ON COLUMN
  const colCmts = alterConstraints.colComments.get(rawTableName);
  if (colCmts) {
    for (const col of columns) {
      const c = colCmts.get(col.name);
      if (c) col.comment = c;
    }
  }

  // Apply CHECK constraints extracted from raw SQL
  const colChecks = checkConstraints.get(rawTableName);
  if (colChecks) {
    for (const col of columns) {
      const check = colChecks.get(col.name);
      if (check) col.check = check;
    }
  }

  // Merge ALTER TABLE FKs
  const alterFKs = alterConstraints.alterFKMap.get(rawTableName) ?? [];
  foreignKeys.push(...alterFKs);

  // Merge ALTER TABLE UQs
  const alterUQs = alterConstraints.alterUQMap.get(rawTableName) ?? [];
  compositeUniqueGroups.push(...alterUQs);

  const gridCol = tableIdx % IMPORT_GRID_COLS;
  const gridRow = Math.floor(tableIdx / IMPORT_GRID_COLS);

  // Resolve composite unique keys (deduplicate by sorted column set)
  const uniqueKeys: UniqueKey[] = [];
  const seenUQColSets = new Set<string>();
  for (const group of compositeUniqueGroups) {
    const colIds = group.columns
      .map((name) => columns.find((c) => c.name === name)?.id)
      .filter((id): id is string => !!id);
    if (colIds.length >= 2) {
      const key = [...colIds].sort().join(',');
      if (seenUQColSets.has(key)) continue;
      seenUQColSets.add(key);
      uniqueKeys.push({
        id: generateId(),
        columnIds: colIds,
        name: group.name,
      });
    }
  }

  return {
    id: generateId(),
    name: tableName,
    columns,
    foreignKeys: [],
    uniqueKeys,
    indexes: [],
    position: { x: IMPORT_GRID_OFFSET + gridCol * IMPORT_GRID_GAP_X, y: IMPORT_GRID_OFFSET + gridRow * IMPORT_GRID_GAP_Y },
    comment: tableComment,
    ...(rawSchemaName ? { schema: rawSchemaName } : {}),
    _parsedFKs: foreignKeys,
  };
}

// ─── Step 4: Resolve foreign keys (second pass) ─────────────────────

function resolveParsedForeignKeys(tables: (Table & { _parsedFKs?: ParsedFK[] })[], errors: string[], msg: DDLImportMessages): void {
  for (const table of tables) {
    const parsedFKs = table._parsedFKs ?? [];
    delete table._parsedFKs;

    for (const fkDef of parsedFKs) {
      const refTable = tables.find((t) => t.name === fkDef.refTableName);
      if (!refTable) {
        errors.push(msg.fkResolveFailed({ detail: `${table.name}.(${fkDef.columnNames.join(', ')}) → ${fkDef.refTableName}` }));
        continue;
      }
      const columnIds: string[] = [];
      const referencedColumnIds: string[] = [];
      let valid = true;
      for (let i = 0; i < fkDef.columnNames.length; i++) {
        const srcCol = table.columns.find((c) => c.name === fkDef.columnNames[i]);
        const refCol = refTable.columns.find((c) => c.name === fkDef.refColumnNames[i]);
        if (!srcCol || !refCol) {
          errors.push(msg.fkResolveFailed({ detail: `${table.name}.${fkDef.columnNames[i]} → ${fkDef.refTableName}.${fkDef.refColumnNames[i]}` }));
          valid = false;
          break;
        }
        columnIds.push(srcCol.id);
        referencedColumnIds.push(refCol.id);
      }
      if (!valid) continue;
      const fk: ForeignKey = {
        id: generateId(),
        columnIds,
        referencedTableId: refTable.id,
        referencedColumnIds,
        onDelete: fkDef.onDelete,
        onUpdate: fkDef.onUpdate,
      };
      table.foreignKeys.push(fk);
    }
  }
}

// ─── Step 5: Apply external constraints (MSSQL FKs/UQs, indexes, comments) ──

function applyMssqlAlterFKs(tables: Table[], mssqlAlterFKs: MSSQLAlterFK[]): void {
  const seenFKs = new Set<string>();
  for (const afk of mssqlAlterFKs) {
    const srcTable = tables.find((t) => t.name === afk.tableName);
    const refTable = tables.find((t) => t.name === afk.refTable);
    if (!srcTable || !refTable) continue;

    if (afk.refColumns.length === 0) {
      const pkCol = refTable.columns.find(c => c.primaryKey);
      if (pkCol) afk.refColumns = [pkCol.name];
      else continue;
    }

    const fkKey = `${afk.tableName}.${afk.columns.join(',')}→${afk.refTable}.${afk.refColumns.join(',')}`;
    if (seenFKs.has(fkKey)) continue;
    seenFKs.add(fkKey);

    const columnIds: string[] = [];
    const referencedColumnIds: string[] = [];
    let valid = true;
    for (let i = 0; i < afk.columns.length; i++) {
      const srcCol = srcTable.columns.find((c) => c.name === afk.columns[i]);
      const refCol = refTable.columns.find((c) => c.name === afk.refColumns[i]);
      if (!srcCol || !refCol) { valid = false; break; }
      columnIds.push(srcCol.id);
      referencedColumnIds.push(refCol.id);
    }
    if (!valid) continue;
    srcTable.foreignKeys.push({
      id: generateId(),
      columnIds,
      referencedTableId: refTable.id,
      referencedColumnIds,
      onDelete: afk.onDelete ?? 'NO ACTION',
      onUpdate: afk.onUpdate ?? 'NO ACTION',
    });
  }
}

function applyMssqlAlterUQs(tables: Table[], mssqlAlterUQs: MSSQLAlterUQ[]): void {
  for (const auq of mssqlAlterUQs) {
    const srcTable = tables.find((t) => t.name === auq.tableName);
    if (!srcTable) continue;
    const colIds = auq.columns
      .map((name) => srcTable.columns.find((c) => c.name === name)?.id)
      .filter((id): id is string => !!id);
    if (colIds.length >= 2) {
      const key = [...colIds].sort().join(',');
      const alreadyExists = srcTable.uniqueKeys.some(
        (uk) => [...uk.columnIds].sort().join(',') === key,
      );
      if (!alreadyExists) {
        srcTable.uniqueKeys.push({
          id: generateId(),
          columnIds: colIds,
          name: auq.name,
        });
      }
    } else if (colIds.length === 1) {
      const col = srcTable.columns.find((c) => c.id === colIds[0]);
      if (col && !col.unique) col.unique = true;
    }
  }
}

function applyIndexStatements(tables: Table[], parsedIndexes: ParsedIndex[], warnings: string[]): void {
  for (const parsed of parsedIndexes) {
    const srcTable = tables.find((t) => t.name === parsed.tableName);
    if (!srcTable) continue;
    // The ERD index holds columns only: an expression index has no columns to
    // keep, and a partial one keeps its columns but loses the WHERE clause —
    // and with it the right to be unique (it would be stricter than the source)
    if (parsed.expressions) {
      warnings.push(`Index ${parsed.name} on ${srcTable.name} skipped: expression index (${parsed.expressions.join(', ')})`);
      continue;
    }
    const pidx = parsed.where ? { ...parsed, unique: false } : parsed;
    if (parsed.where) {
      warnings.push(`Index ${parsed.name} on ${srcTable.name}: WHERE ${parsed.where} dropped${parsed.unique ? ', imported as a non-unique index' : ''}`);
    }
    const colIds = pidx.columnNames
      .map((name) => srcTable.columns.find((c) => c.name === name)?.id)
      .filter((id): id is string => !!id);
    if (colIds.length === 0) continue;
    if (pidx.unique && colIds.length === 1) {
      const col = srcTable.columns.find((c) => c.id === colIds[0]);
      if (col && !col.unique) col.unique = true;
    }
    const idx: TableIndex = {
      id: generateId(),
      columnIds: colIds,
      unique: pidx.unique,
      name: pidx.name,
    };
    srcTable.indexes.push(idx);
  }
}

function applyPreprocessedComments(
  tables: Table[],
  comments: { tableComments: Map<string, string>; colComments: Map<string, Map<string, string>> } | null,
  identity: Map<string, Set<string>> | null,
): void {
  if (comments) {
    for (const table of tables) {
      const tComment = comments.tableComments.get(table.name);
      if (tComment) table.comment = tComment;
      const colCmts = comments.colComments.get(table.name);
      if (colCmts) {
        for (const col of table.columns) {
          const c = colCmts.get(col.name);
          if (c) col.comment = c;
        }
      }
    }
  }
  if (identity) {
    for (const table of tables) {
      const identityCols = identity.get(table.name);
      if (identityCols) {
        for (const col of table.columns) {
          if (identityCols.has(col.name)) col.autoIncrement = true;
        }
      }
    }
  }
}

// ─── SQLite type normalization ───────────────────────────────────────

const SQLITE_KNOWN_TYPES = new Set([
  'integer','int','bigint','smallint','tinyint','mediumint','text','real','blob',
  'numeric','decimal','float','double','boolean','date','datetime','timestamp',
  'varchar','char','character','mediumtext','longtext',
  'bit','binary','varbinary','json',
]);

const SQLITE_TYPE_SPELLINGS: [RegExp, string][] = [
  [/^unsigned\s+big\s+int\b/i, 'BIGINT'],
  [/^big\s+int\b/i, 'BIGINT'],
  [/^(?:varying|native)\s+character\b/i, 'VARCHAR'],
  [/^double\s+precision\b/i, 'DOUBLE'],
  [/^int2\b/i, 'SMALLINT'],
  [/^int8\b/i, 'BIGINT'],
];
const COLUMN_CONSTRAINT_START = /^(?:primary|not|null|unique|check|default|references|collate|constraint|generated|as)\b/i;

/**
 * SQLite column types are free-form: give typeless columns a type and spell
 * multi-word types (UNSIGNED BIG INT, VARYING CHARACTER) as one word the
 * grammar accepts.
 */
function normalizeSqliteColumnTypes(sql: string): string {
  return rewriteColumnDefs(sql, (def) => {
    const m = def.match(/^(\s*)("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[\p{L}_][\p{L}\p{N}_$]*)(\s*)([\s\S]*)$/u);
    if (!m) return def;
    const [, ws, name, gap, rest] = m;
    if (/^(constraint|primary|unique|check|foreign)$/i.test(name.replace(/["`[\]]/g, ''))) return def;
    if (!rest.trim() || COLUMN_CONSTRAINT_START.test(rest)) return `${ws}${name} TEXT${rest ? ' ' + rest : ''}`;
    for (const [re, type] of SQLITE_TYPE_SPELLINGS) if (re.test(rest)) return ws + name + gap + rest.replace(re, type);
    return def;
  });
}

/**
 * Computed columns: SQL Server's `col AS (expr) [PERSISTED]` has no declared
 * type and fails the table, so it becomes a TEXT column; MySQL and PostgreSQL
 * keep their declared type. The expression has no place in the ERD model, so
 * each one is reported.
 */
function rewriteComputedColumns(sql: string, dialect: Dialect, warnings: string[]): string {
  return rewriteColumnDefs(sql, (def, table) => {
    const name = def.match(/^\s*(\[[^\]]+\]|"[^"]+"|`[^`]+`|[\w$]+)/)?.[1];
    if (!name || /^(constraint|primary|foreign|unique|check|key|index)$/i.test(name)) return def;
    const masked = maskStrings(def);
    const gen = masked.match(/\s(?:generated\s+always\s+)?as\s*\(/i);
    if (!gen || /\bas\s+identity\b/i.test(masked)) return def;
    warnings.push(`Generated column ${table}.${unquoteIdent(name)} imported without its expression`);
    // a column with no declared type (`c AS (expr)`) becomes TEXT; the MySQL,
    // PostgreSQL and SQLite grammars accept the expression after a type
    const typeless = /^\s*(?:"[^"]*"|\S+)\s+as\s*\(/i.test(masked);
    if (!typeless && dialect !== 'oracle' && dialect !== 'h2') return def;
    const open = gen.index! + gen[0].length - 1;
    const close = matchParen(masked, open);
    if (close === -1) return def;
    const after = def.slice(close + 1).replace(/^\s*(?:persisted|virtual|stored)\b/i, '');
    return def.slice(0, gen.index!) + (typeless ? ' text' : '') + after;
  });
}

function normalizeSqliteTypes(sql: string): string {
  // Replace unknown column types inside CREATE TABLE definitions.
  // Match column defs that start after '(' or ',' at the beginning of a logical column line.
  return sql.replace(
    /([,(]\s*)("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[(?:[^\]]|\]\])*\]|[\p{L}_][\p{L}\p{N}_$]*)\s+([A-Za-z]\w*)/gu,
    (m, prefix: string, colName: string, type: string) => {
      const name = colName.replace(/[\[`"]/g, '').toLowerCase();
      // Skip table-level constraints
      if (/^(constraint|primary|unique|check|foreign|key|index|references)$/i.test(name)) return m;
      // N-types carry no meaning in SQLite and its grammar rejects them
      if (/^n(?:var)?char$/i.test(type)) return prefix + colName + ' ' + type.slice(1);
      if (SQLITE_KNOWN_TYPES.has(type.toLowerCase())) return m;
      return prefix + colName + ' TEXT /* ' + type + ' */';
    },
  );
}

// ─── Main entry point ────────────────────────────────────────────────

interface FkConstraintName { table: string; columns: string[]; refTable: string; name: string }

const SQL_IDENT = String.raw`(?:"(?:[^"]|"")+"|\`(?:[^\`]|\`\`)+\`|\[[^\]]+\]|[\w$#]+)`;
const SQL_QUALIFIED = String.raw`(?:${SQL_IDENT}\s*\.\s*)*(${SQL_IDENT})`;
const unquoteSqlIdent = (s: string) => s.trim().replace(/^["`[]|["`\]]$/g, '');
const identList = (s: string) => s.split(',').map((x) => unquoteSqlIdent(x.trim().split(/\s+/)[0]));

/**
 * CONSTRAINT <name> FOREIGN KEY (<cols>) REFERENCES <table> in CREATE TABLE
 * bodies and ALTER TABLE statements: the names the parsers drop, found in the text.
 */
export function extractFkConstraintNames(sql: string): FkConstraintName[] {
  const out: FkConstraintName[] = [];
  // H2 SCRIPT qualifies the name with its schema: "PUBLIC"."fk_x"
  const fk = new RegExp(String.raw`\bCONSTRAINT\s+${SQL_QUALIFIED}\s+FOREIGN\s+KEY\s*\(([^)]*)\)\s*REFERENCES\s+${SQL_QUALIFIED}`, 'gi');
  const owner = new RegExp(String.raw`\b(?:CREATE\s+(?:(?:GLOBAL\s+|LOCAL\s+)?(?:TEMPORARY\s+|TEMP\s+)?|CACHED\s+|MEMORY\s+)?TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE(?:\s+ONLY)?(?:\s+IF\s+EXISTS)?)\s+${SQL_QUALIFIED}`, 'gi');
  const owners = [...sql.matchAll(owner)].map((m) => ({ at: m.index!, table: unquoteSqlIdent(m[1]) }));
  for (const m of sql.matchAll(fk)) {
    let table: string | undefined;
    for (const o of owners) { if (o.at < m.index!) table = o.table; else break; }
    if (table) out.push({ table, columns: identList(m[2]), refTable: unquoteSqlIdent(m[3]), name: unquoteSqlIdent(m[1]) });
  }
  return out;
}

/** A name the database made up, or the one the exports give anyway: not kept. */
function isGeneratedFkName(name: string, table: string, columns: string[], dialect: Dialect): boolean {
  return /^SYS_C\d+$/i.test(name) // Oracle
    || /^CONSTRAINT_[0-9A-F]+$/i.test(name) // H2
    || /^FK__.+__[0-9A-F]{8,16}$/i.test(name) // SQL Server
    || /_ibfk_\d+$/i.test(name) // MySQL / MariaDB
    || name.toLowerCase() === `${table}_${columns.join('_')}_fkey`.toLowerCase() // PostgreSQL
    || name.toLowerCase() === defaultConstraintName('fk', table, columns, dialect).toLowerCase(); // erdmini
}

function nameForeignKeys(table: Table, tables: Table[], names: FkConstraintName[], dialect: Dialect) {
  if (!names.length) return;
  const lc = (s: string) => s.toLowerCase();
  for (const fk of table.foreignKeys) {
    const cols = fk.columnIds.map((id) => table.columns.find((c) => c.id === id)?.name ?? '');
    const ref = tables.find((t) => t.id === fk.referencedTableId)?.name ?? '';
    const found = names.find((n) => lc(n.table) === lc(table.name) && lc(n.refTable) === lc(ref) && n.columns.map(lc).join() === cols.map(lc).join());
    if (found && !isGeneratedFkName(found.name, table.name, cols, dialect)) fk.name = found.name;
  }
}

/** U&'\bd80\c11c' (H2 SCRIPT, PostgreSQL) → '부서': the plain string literal it stands for. */
export function decodeUnicodeStrings(sql: string): string {
  return sql.replace(/\bU&'((?:[^']|'')*)'/gi, (_, body: string) => `'${body.replace(/\\(\\|\+[0-9a-f]{6}|[0-9a-f]{4})/gi, (e: string, code: string) =>
    code === '\\' ? '\\' : String.fromCodePoint(parseInt(code.replace('+', ''), 16)))}'`);
}

/**
 * H2 SCRIPT writes comments inside CREATE TABLE — `CREATE CACHED TABLE t COMMENT 'x'(`
 * and `col INT COMMENT 'y' NOT NULL` — which no grammar here reads: move them
 * out as the COMMENT ON statements H2 also accepts.
 */
export function hoistH2Comments(sql: string): string {
  const NAME = String.raw`(?:"(?:[^"]|"")+"|\w+)`;
  const head = new RegExp(String.raw`\bCREATE\s+(?:CACHED\s+|MEMORY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(${NAME}(?:\s*\.\s*${NAME})?)\s*(?:COMMENT\s+'((?:[^']|'')*)'\s*)?\(`, 'gi');
  let out = '', last = 0;
  for (let m: RegExpExecArray | null; (m = head.exec(sql)) !== null;) {
    // the column list, to its closing parenthesis; split at top-level commas
    const parts: [number, number][] = [];
    let depth = 1, i = m.index + m[0].length, start = i;
    for (; i < sql.length && depth > 0; i++) {
      const ch = sql[i];
      if (ch === "'" || ch === '"') { const end = sql.indexOf(ch, i + 1); i = end < 0 ? sql.length : end; continue; }
      if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) parts.push([start, i]);
      else if (ch === ',' && depth === 1) { parts.push([start, i]); start = i + 1; }
    }
    if (depth !== 0) break;
    const table = m[1];
    const comments: string[] = m[2] !== undefined ? [`COMMENT ON TABLE ${table} IS '${m[2]}';\n`] : [];
    let body = sql.slice(last, m.index) + m[0].replace(/\s*COMMENT\s+'(?:[^']|'')*'\s*\($/i, '(');
    let pos = m.index + m[0].length;
    for (const [a, b] of parts) {
      const part = sql.slice(a, b);
      const col = new RegExp(String.raw`^\s*(${NAME})\s`).exec(part);
      const c = /\sCOMMENT\s+'((?:[^']|'')*)'/i.exec(part);
      body += sql.slice(pos, a);
      if (col && c && !/^(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK)$/i.test(col[1])) {
        comments.push(`COMMENT ON COLUMN ${table}.${col[1]} IS '${c[1]}';\n`);
        body += part.slice(0, c.index) + part.slice(c.index + c[0].length);
      } else body += part;
      pos = b;
    }
    out += comments.join('') + body;
    last = pos;
    head.lastIndex = pos;
  }
  return out + sql.slice(last);
}

/**
 * mysqldump --databases a b writes `USE \`a\`;` and then unqualified names: when
 * the dump spans more than one database, each name gets the database its
 * section is in, so tables keep their schema and cross-database FKs resolve.
 * A single-database dump stays unqualified.
 */
export function qualifyByUseDatabase(sql: string): string {
  const USE = /^[ \t]*USE\s+(`(?:[^`]|``)+`|\w+)\s*;/gim;
  const uses = [...sql.matchAll(USE)];
  if (new Set(uses.map((u) => u[1].replace(/`/g, '').toLowerCase())).size < 2) return sql;
  const NAME = '(`(?:[^`]|``)+`|\\w+)';
  const unqualified = new RegExp(String.raw`(\b(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE|REFERENCES)\s+)${NAME}(?!\s*\.)`, 'gi');
  let out = sql.slice(0, uses[0].index);
  uses.forEach((u, i) => {
    const db = u[1].startsWith('`') ? u[1] : `\`${u[1]}\``;
    const section = sql.slice(u.index!, i + 1 < uses.length ? uses[i + 1].index : sql.length);
    out += section.replace(unqualified, (_, kw: string, name: string) => `${kw}${db}.${name}`);
  });
  return out;
}

const MYSQL_INTEGER = new Set(['TINYINT', 'SMALLINT', 'MEDIUMINT', 'INT', 'BIGINT']);
const NUMERIC_TYPES = new Set([...MYSQL_INTEGER, 'DECIMAL', 'NUMERIC', 'FLOAT', 'DOUBLE', 'REAL']);

/** A number default written as a string — mysqldump '0', pg_dump '-1'::integer — is the number. */
function unquoteNumericDefault(column: Column) {
  const quoted = column.defaultValue && NUMERIC_TYPES.has(column.type) ? /^'(-?\d+(?:\.\d+)?)'$/.exec(column.defaultValue) : null;
  if (quoted) column.defaultValue = quoted[1];
}

/**
 * What mysqldump / mariadb-dump write that says no more than the plain form:
 * integer display widths (INT(11)), TINYINT(1) for BOOLEAN, BIT(1) for BIT,
 * numeric defaults in quotes ('0') and MariaDB's curdate() for CURRENT_DATE.
 */
function normalizeMysqlColumn(column: Column) {
  const d = column.defaultValue;
  if (column.type === 'TINYINT' && column.length === 1) {
    column.type = 'BOOLEAN';
    column.length = undefined;
    delete column.unsigned;
    if (d && /^(?:'1'|1|b'1')$/i.test(d)) column.defaultValue = 'TRUE';
    else if (d && /^(?:'0'|0|b'0')$/i.test(d)) column.defaultValue = 'FALSE';
  }
  if (MYSQL_INTEGER.has(column.type) || (column.type === 'BIT' && column.length === 1) || (column.type === 'YEAR' && column.length === 4)) column.length = undefined;
  unquoteNumericDefault(column);
  if (d && /^curdate\(\s*\)$/i.test(d)) column.defaultValue = 'CURRENT_DATE';
  if (d && /^curtime\(\s*\)$/i.test(d)) column.defaultValue = 'CURRENT_TIME';
}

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
