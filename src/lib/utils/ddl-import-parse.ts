// DDL text → node-sql-parser AST, with what the parser cannot read taken out first.
import { createTableBodies, maskStrings, matchParen, splitTopLevel, statementTableName, stripOuterParens, unquoteIdent } from './ddl-import-raw';
import type { ColumnLength, ColumnType, Dialect } from '#lib/types/erd.ts';
import { splitSqlStatements, stripSqlComments } from './sql-text';
import type { ParsedIndex } from './ddl-import-types';
import type { MSSQLAlterFK, MSSQLAlterUQ } from './ddl-import-mssql';
import { preprocessMSSQL, cleanMSSQLStatement } from './ddl-import-mssql';
import { preprocessOracle, preprocessH2 } from './ddl-import-oracle';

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
export function extractCheckConstraints(sql: string): Map<string, Map<string, string>> {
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
export function extractIndexStatements(sql: string): ParsedIndex[] {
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

export interface PreprocessedData {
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
export async function parseSqlToAst(sql: string, dialect: Dialect, errors: string[]): Promise<{ stmts: any[]; preprocessed: PreprocessedData } | null> {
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
