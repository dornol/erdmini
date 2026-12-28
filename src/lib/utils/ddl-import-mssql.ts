import { splitSqlStatements, stripSqlComments } from './sql-text';
import type { ColumnLength, ColumnType, ReferentialAction } from '#lib/types/erd.ts';
import { parseRefAction } from './ddl-import-types';

export interface MSSQLAlterFK {
  tableName: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
  onDelete?: ReferentialAction;
  onUpdate?: ReferentialAction;
}

export interface MSSQLAlterUQ {
  tableName: string;
  columns: string[];
  name?: string;
}

export interface MSSQLPreprocessResult {
  statements: string[];
  tableComments: Map<string, string>;
  colComments: Map<string, Map<string, string>>;
  alterFKs: MSSQLAlterFK[];
  alterUQs: MSSQLAlterUQ[];
  /** datetime2(N) precision: Map<tableName, Map<columnName, precision>> */
  dt2Precisions: Map<string, Map<string, number>>;
  /** Columns originally declared as DATETIMEOFFSET, with optional precision */
  datetimeoffsetCols: Map<string, Map<string, number | undefined>>;
  /** Columns originally declared as MONEY or SMALLMONEY */
  moneyCols: Map<string, Set<string>>;
  /** Types the cleanup rewrites for the parser, restored afterwards: uniqueidentifier, (max) lengths */
  restoredTypes: Map<string, Map<string, { type: ColumnType; length?: ColumnLength }>>;
  /** Types imported as something else (xml → TEXT …) */
  typeWarnings: string[];
}

/** Unwrap MSSQL default parens: DEFAULT ((0)) → DEFAULT 0, DEFAULT (getdate()) → DEFAULT getdate() */
export function unwrapDefaultParens(sql: string): string {
  const pattern = /\bDEFAULT\s+\(/gi;
  let result = '';
  let lastIdx = 0;
  let m: RegExpExecArray | null;

  while ((m = pattern.exec(sql)) !== null) {
    // Find matching closing paren
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < sql.length && depth > 0) {
      if (sql[i] === '(') depth++;
      else if (sql[i] === ')') depth--;
      i++;
    }
    if (depth !== 0) continue;

    let inner = sql.slice(m.index + m[0].length, i - 1).trim();
    // Recursively unwrap nested parens: ((0)) → (0) → 0
    while (inner.startsWith('(') && inner.endsWith(')')) {
      const unwrapped = inner.slice(1, -1).trim();
      let d = 0;
      let balanced = true;
      for (const ch of unwrapped) {
        if (ch === '(') d++;
        else if (ch === ')') d--;
        if (d < 0) { balanced = false; break; }
      }
      if (balanced && d === 0) inner = unwrapped;
      else break;
    }

    result += sql.slice(lastIdx, m.index) + 'DEFAULT ' + inner;
    lastIdx = i;
    pattern.lastIndex = i;
  }

  return result + sql.slice(lastIdx);
}

/** Remove balanced parenthesized block starting at given index. Returns end index. */
function findClosingParen(sql: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < sql.length && depth > 0) {
    if (sql[i] === '(') depth++;
    else if (sql[i] === ')') depth--;
    i++;
  }
  return depth === 0 ? i : -1;
}

/** Strip all balanced (...) blocks following a keyword (e.g. CHECK, WITH, INCLUDE) */
function stripKeywordWithParens(sql: string, keyword: RegExp): string {
  let result = '';
  let lastIdx = 0;
  const pattern = new RegExp(`(?:,\\s*)?\\b${keyword.source}\\s*\\(`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(sql)) !== null) {
    // The match already includes the opening '(' at the end
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findClosingParen(sql, openIdx);
    if (closeIdx === -1) continue;
    result += sql.slice(lastIdx, m.index);
    lastIdx = closeIdx;
    pattern.lastIndex = closeIdx;
  }
  return result + sql.slice(lastIdx);
}

/** Clean MSSQL-specific syntax that node-sql-parser can't handle */
export function cleanMSSQLSyntax(sql: string): string {
  // Strip comments (they contain keywords that confuse cleanup regexes), not '--' in strings
  sql = stripSqlComments(sql);

  // Strip [bracket] identifiers → bare names (preserve reserved words as double-quoted)
  // Excludes SQL structural keywords (PRIMARY, UNIQUE, etc.) that appear in constraint/filegroup contexts
  const mssqlReserved = /^(explain|show|key|call|read|write|end|insert|update|delete|drop|table|create|alter|into|set|truncate|desc|asc|order|group|by|from|where|join|add|rename|values|limit|between|in|exists|not|null|is|cross|outer|pivot|unpivot|else|case|when|then|session|left|json|select|like|grant|revoke|lock|use|open|close|return|begin|if|replace|get|right|option|rank|row|rows|range|over|partition|cursor|fetch|function|procedure|trigger|signal|condition|loop|repeat|leave|iterate|declare|continue|offset)$/i;
  sql = sql.replace(/\[([^\]]+)\]/g, (_m, name) => mssqlReserved.test(name) || !/^\w+$/.test(name) ? `"${name.replace(/"/g, '""')}"` : name);

  // Strip schema prefixes: dbo. / schema.
  sql = sql.replace(/\bdbo\./gi, '');

  // Strip N'...' Unicode string prefix → regular '...'
  sql = sql.replace(/\bN'/gi, "'");

  // Strip named constraint prefixes: "constraint PK_NAME primary key" → "primary key"
  sql = sql.replace(/\bconstraint\s+\S+\s+/gi, '');

  // Strip bare "references <table>" without column list (\b prevents backtracking inside table name)
  sql = sql.replace(/\breferences\s+\w+\b(?!\s*\()/gi, '');

  // IDENTITY(1,1) or IDENTITY (1, 1) → identity
  sql = sql.replace(/\bidentity\s*\(\s*\d+\s*,\s*\d+\s*\)/gi, 'identity');

  // NOT FOR REPLICATION (used with identity/FK)
  sql = sql.replace(/\bNOT\s+FOR\s+REPLICATION\b/gi, '');

  // MSSQL (max) types: nvarchar(max) → nvarchar(4000), varchar(max) → varchar(8000), varbinary(max) → varbinary(8000)
  sql = sql.replace(/\bnvarchar\s*\(\s*max\s*\)/gi, 'nvarchar(4000)');
  sql = sql.replace(/\bvarchar\s*\(\s*max\s*\)/gi, 'varchar(8000)');
  sql = sql.replace(/\bvarbinary\s*\(\s*max\s*\)/gi, 'varbinary(8000)');

  // MSSQL-specific types the parser doesn't understand → standard equivalents
  sql = sql.replace(/\bdatetime2\s*\(\s*\d+\s*\)/gi, 'datetime');
  sql = sql.replace(/\bdatetimeoffset\s*\(\s*\d+\s*\)/gi, 'datetime');
  // TIME(N) is supported by the parser; retain explicit fractional precision.
  sql = sql.replace(/\bdatetime2\b/gi, 'datetime');
  sql = sql.replace(/\bdatetimeoffset\b/gi, 'datetime');
  sql = sql.replace(/\bsmalldatetime\b/gi, 'datetime');
  sql = sql.replace(/\bhierarchyid\b/gi, 'varchar(900)');
  sql = sql.replace(/\bsql_variant\b/gi, 'varchar(8000)');
  sql = sql.replace(/\bsysname\b/gi, 'nvarchar(128)');
  sql = sql.replace(/\browversion\b/gi, 'binary(8)');
  sql = sql.replace(/\btimestamp\b/gi, 'binary(8)');
  sql = sql.replace(/\bntext\b/gi, 'text');
  sql = sql.replace(/\bimage\b/gi, 'varbinary(8000)');
  sql = sql.replace(/\bxml\b/gi, 'text');
  sql = sql.replace(/\bgeography\b/gi, 'text');
  sql = sql.replace(/\bgeometry\b/gi, 'text');
  sql = sql.replace(/\buniqueidentifier\b/gi, 'char(36)');
  sql = sql.replace(/\bsmallmoney\b/gi, 'decimal(10,4)');
  sql = sql.replace(/\bmoney\b/gi, 'decimal(19,4)');

  // Strip CHECK constraints (balanced paren matching for nested expressions)
  sql = stripKeywordWithParens(sql, /check/);

  // Strip computed columns with parens: <name> AS (...)
  sql = stripKeywordWithParens(sql, /\w+\s+as/);

  // Strip computed columns without parens: "col_name as expr" (up to comma/closing paren/newline)
  sql = sql.replace(/,?\s*\b\w+\s+as\s+(?!\s*\()[^,)\n]+/gi, '');

  // Unwrap DEFAULT (expr) → DEFAULT expr
  sql = unwrapDefaultParens(sql);

  // Strip NONCLUSTERED / CLUSTERED keywords
  sql = sql.replace(/\b(NON)?CLUSTERED\b/gi, '');

  // Strip INCLUDE (...) clause (MSSQL index included columns)
  sql = stripKeywordWithParens(sql, /include/);

  // Strip WITH (...) options (balanced)
  sql = stripKeywordWithParens(sql, /with/);

  // Strip WHERE (...) filter predicates on indexes
  sql = stripKeywordWithParens(sql, /where/);

  // Strip ON [filegroup] clauses
  sql = sql.replace(/\bON\s+\[?\w+\]?(?=\s*$|\s*,|\s*\))/gim, '');

  // Strip ASC/DESC only when following a column ref (PK/index defs)
  // e.g. "([ColName] ASC)" but not "Desc NVARCHAR(500)" as column definition
  // Matches: word + ASC/DESC + followed by comma, closing paren, or end-of-string
  sql = sql.replace(/(\w)\s+(ASC|DESC)\b(?=\s*[,)]|\s*$)/gim, '$1');

  // Strip TEXTIMAGE_ON [filegroup]
  sql = sql.replace(/\bTEXTIMAGE_ON\s+\[?\w+\]?/gi, '');

  // Strip MSSQL-specific column/constraint keywords
  sql = sql.replace(/\bROWGUIDCOL\b/gi, '');
  sql = sql.replace(/\bSPARSE\b/gi, '');
  sql = sql.replace(/\bPERSISTED\b/gi, '');
  sql = sql.replace(/\bFILESTREAM\b/gi, '');
  sql = sql.replace(/\bMASKED\b/gi, '');

  // Strip MASKED WITH (FUNCTION = '...') — Dynamic Data Masking
  sql = sql.replace(/\bMASKED\s+WITH\s*\([^)]*\)/gi, '');

  // Fix trailing comma before closing paren (from removed lines)
  sql = sql.replace(/,(\s*\n?\s*\))/g, '$1');
  // Fix double/triple commas
  sql = sql.replace(/,(\s*,)+/g, ',');
  // Fix leading comma after opening paren
  sql = sql.replace(/\(\s*,/g, '(');
  // Remove empty lines
  sql = sql.replace(/^\s*\n/gm, '');

  return sql;
}

const EXT_PROP_ARGS = ['name', 'value', 'level0type', 'level0name', 'level1type', 'level1name', 'level2type', 'level2name'] as const;
type ExtendedProperty = { name: string; value: string } & Partial<Record<(typeof EXT_PROP_ARGS)[number], string>>;

/** Arguments of `EXEC [sys.]sp_addextendedproperty …`, positional or `@name = value`. */
function parseExtendedProperty(stmt: string): ExtendedProperty | null {
  const head = stmt.match(/^\s*(?:exec(?:ute)?\s+)?(?:\[?sys\]?\.)?\[?sp_addextendedproperty\]?\s+/i);
  if (!head) return null;
  const args: Record<string, string> = {};
  const argRe = /\s*(?:@(\w+)\s*=\s*)?(?:N?'((?:[^']|'')*)'|(\w+))\s*(?:,|$)/gy;
  argRe.lastIndex = head[0].length;
  let position = 0;
  let m: RegExpExecArray | null;
  while (argRe.lastIndex < stmt.length && (m = argRe.exec(stmt)) !== null) {
    const key = m[1]?.toLowerCase() ?? EXT_PROP_ARGS[position];
    position++;
    const value = m[2] !== undefined ? m[2].replace(/''/g, "'") : m[3];
    if (key && value !== undefined && !/^null$/i.test(value)) args[key] = value;
    if (m[0] === '') break;
  }
  return args.name !== undefined && args.value !== undefined ? (args as ExtendedProperty) : null;
}

export function preprocessMSSQL(sql: string): MSSQLPreprocessResult {
  const r: MSSQLPreprocessResult = {
    statements: [], tableComments: new Map(), colComments: new Map(), alterFKs: [], alterUQs: [],
    dt2Precisions: new Map(), datetimeoffsetCols: new Map(), moneyCols: new Map(), restoredTypes: new Map(), typeWarnings: [],
  };
  scanColumnTypes(sql, r);

  // Split by 'go' batch separator (case-insensitive, standalone line), then by semicolons
  const batches = sql.split(/^\s*go\s*$/gim).flatMap((goBatch) => splitSqlStatements(goBatch));
  const seenStmts = new Set<string>();
  for (const batch of batches) {
    const trimmed = batch.trim();
    if (!trimmed) continue;

    // Comments from exec sp_addextendedproperty (positional or @name= arguments)
    const extProp = parseExtendedProperty(trimmed);
    if (extProp) {
      addExtendedPropertyComment(extProp, r);
      continue;
    }
    // Skip other exec statements, and create / alter index
    if (/^\s*exec\b/i.test(trimmed)) continue;
    if (/^\s*(create|alter)\s+(unique\s+)?(nonclustered\s+)?index\b/i.test(trimmed)) continue;

    // ALTER TABLE … FOREIGN KEY / UNIQUE by regex (the parser struggles with SQL Server's ALTER TABLE)
    const alterFK = alterTableForeignKey(trimmed);
    if (alterFK) {
      r.alterFKs.push(alterFK);
      continue;
    }
    const alterUQ = alterTableUnique(trimmed);
    if (alterUQ) {
      if (alterUQ.columns.length >= 2) r.alterUQs.push(alterUQ);
      continue;
    }

    // Inline FK references, from the raw DDL before the cleanup strips them
    r.alterFKs.push(...inlineReferences(trimmed));

    // Keep CREATE TABLE statements only (ALTER TABLE FKs handled above)
    const cleaned = cleanMSSQLSyntax(trimmed);
    if (!/^\s*create\s+table\b/i.test(cleaned)) continue;
    const stmt = stripTableConstraints(cleaned, r);
    // Deduplicate identical statements
    const normalized = stmt.replace(/\s+/g, ' ').trim();
    if (!seenStmts.has(normalized)) {
      seenStmts.add(normalized);
      r.statements.push(stmt);
    }
  }
  return r;
}

const REF_ACTION = '(CASCADE|SET\\s+NULL|SET\\s+DEFAULT|RESTRICT|NO\\s+ACTION)';
/** ON DELETE / ON UPDATE action written in a clause. */
function actionIn(text: string, on: 'DELETE' | 'UPDATE', word = true): ReferentialAction | undefined {
  const m = text.match(new RegExp(`${word ? '\\b' : ''}ON\\s+${on}\\s+${REF_ACTION}`, 'i'));
  return m ? parseRefAction(m[1]) : undefined;
}

/** datetime2(N), DATETIMEOFFSET, MONEY and types the cleanup rewrites, read from each CREATE TABLE before it does. */
function scanColumnTypes(sql: string, r: MSSQLPreprocessResult): void {
  const createTableRegex = /\bcreate\s+table\s+(?:(?:\[?\w+\]?\.)*)\[?(\w+)\]?\s*\(/gi;
  let ctMatch;
  while ((ctMatch = createTableRegex.exec(sql)) !== null) {
    const tableName = ctMatch[1];
    // the body between the opening ( and its closing )
    const startIdx = ctMatch.index + ctMatch[0].length;
    let depth = 1;
    let endIdx = startIdx;
    for (let i = startIdx; i < sql.length && depth > 0; i++) {
      if (sql[i] === '(') depth++;
      else if (sql[i] === ')') depth--;
      endIdx = i;
    }
    const body = sql.slice(startIdx, endIdx);

    for (const colMatch of body.matchAll(/\[?(\w+)\]?\s+\[?datetime2\]?\s*\(\s*(\d+)\s*\)/gi)) {
      if (!r.dt2Precisions.has(tableName)) r.dt2Precisions.set(tableName, new Map());
      r.dt2Precisions.get(tableName)!.set(colMatch[1].toLowerCase(), Number(colMatch[2]));
    }
    for (const colMatch of body.matchAll(/\[?(\w+)\]?\s+\[?datetimeoffset\b\]?(?:\s*\(\s*(\d+)\s*\))?/gi)) {
      if (!r.datetimeoffsetCols.has(tableName)) r.datetimeoffsetCols.set(tableName, new Map());
      r.datetimeoffsetCols.get(tableName)!.set(colMatch[1].toLowerCase(), colMatch[2] ? Number(colMatch[2]) : undefined);
    }

    // uniqueidentifier and (max) lengths: the cleanup turns them into char(36) / (4000|8000) for the parser
    const restore = (col: string, value: { type: ColumnType; length?: ColumnLength }) => {
      if (!r.restoredTypes.has(tableName)) r.restoredTypes.set(tableName, new Map());
      r.restoredTypes.get(tableName)!.set(col.toLowerCase(), value);
    };
    for (const colMatch of body.matchAll(/\[?(\w+)\]?\s+\[?uniqueidentifier\b/gi)) restore(colMatch[1], { type: 'UUID' });
    for (const colMatch of body.matchAll(/\[?(\w+)\]?\s+\[?(nvarchar|varchar|varbinary)\]?\s*\(\s*max\s*\)/gi)) {
      restore(colMatch[1], { type: colMatch[2].toUpperCase() as ColumnType, length: 'MAX' });
    }
    // deprecated ntext / image: the same kind of type the ERD has
    for (const colMatch of body.matchAll(/\[?(\w+)\]?\s+\[?ntext\b/gi)) restore(colMatch[1], { type: 'NTEXT' });
    for (const colMatch of body.matchAll(/\[?(\w+)\]?\s+\[?image\b/gi)) restore(colMatch[1], { type: 'VARBINARY', length: 'MAX' });
    // types with no ERD counterpart
    const substitutes: Record<string, string> = { xml: 'TEXT', geography: 'TEXT', geometry: 'TEXT', hierarchyid: 'VARCHAR(900)', sql_variant: 'VARCHAR(8000)' };
    for (const colMatch of body.matchAll(/\[?(\w+)\]?\s+\[?(xml|geography|geometry|hierarchyid|sql_variant)\b/gi)) {
      r.typeWarnings.push(`Type: ${colMatch[2].toUpperCase()} → ${substitutes[colMatch[2].toLowerCase()]} (${tableName}.${colMatch[1]})`);
    }

    // money / smallmoney (\b: not inside an identifier)
    for (const colMatch of body.matchAll(/\[?(\w+)\]?\s+\[?(?:smallmoney|money)\b/gi)) {
      if (!r.moneyCols.has(tableName)) r.moneyCols.set(tableName, new Set());
      r.moneyCols.get(tableName)!.add(colMatch[1].toLowerCase());
    }
  }
}

/** MS_Description on a table or a column. */
function addExtendedPropertyComment(extProp: ExtendedProperty, r: MSSQLPreprocessResult): void {
  if (!/^ms_description$/i.test(extProp.name) || !/^table$/i.test(extProp.level1type ?? '') || !extProp.level1name) return;
  const tableName = extProp.level1name;
  if (/^column$/i.test(extProp.level2type ?? '') && extProp.level2name) {
    if (!r.colComments.has(tableName)) r.colComments.set(tableName, new Map());
    r.colComments.get(tableName)!.set(extProp.level2name, extProp.value);
  } else if (!extProp.level2type) {
    r.tableComments.set(tableName, extProp.value);
  }
}

const unbracket = (list: string) => list.split(',').map((s: string) => s.replace(/[\[\]]/g, '').trim());

function alterTableForeignKey(stmt: string): MSSQLAlterFK | null {
  const m = stmt.match(
    /alter\s+table\s+(?:(?:\[[^\]]+\]|\w+)\.)*(\[[^\]]+\]|\w+)\s+(?:with\s+(?:no)?check\s+)?add\s+(?:constraint\s+(?:\[[^\]]+\]|\S+)\s+)?foreign\s+key\s*\(([^)]+)\)\s*references\s+(?:(?:\[[^\]]+\]|\w+)\.)*(\[[^\]]+\]|\w+)\s*\(([^)]+)\)/i,
  );
  if (!m) return null;
  return {
    tableName: m[1].replace(/^\[|\]$/g, ''),
    columns: unbracket(m[2]),
    refTable: m[3].replace(/^\[|\]$/g, ''),
    refColumns: unbracket(m[4]),
    onDelete: actionIn(stmt, 'DELETE'),
    onUpdate: actionIn(stmt, 'UPDATE'),
  };
}

function alterTableUnique(stmt: string): MSSQLAlterUQ | null {
  const m = stmt.match(
    /alter\s+table\s+(?:(?:\[[^\]]+\]|\w+)\.)*\[?(\w+)\]?\s+(?:with\s+(?:no)?check\s+)?add\s+(?:constraint\s+(\S+)\s+)?unique\s*(?:(?:non)?clustered\s*)?\(([^)]+)\)/i,
  );
  if (!m) return null;
  return { tableName: m[1], columns: unbracket(m[3]), name: m[2]?.replace(/[\[\]]/g, '') };
}

/** REFERENCES in a CREATE TABLE's column or table constraints. */
function inlineReferences(stmt: string): MSSQLAlterFK[] {
  const tblNameRaw = stmt.match(/create\s+table\s+(?:(?:\[[^\]]+\]|\w+)\.)*\[?(\w+)\]?/i)?.[1];
  if (!tblNameRaw || !/^\s*create\s+table\b/i.test(stmt)) return [];
  const bodyStart = stmt.indexOf('(');
  const bodyEnd = stmt.lastIndexOf(')');
  if (bodyStart === -1 || bodyEnd === -1) return [];
  const body = stmt.slice(bodyStart + 1, bodyEnd);
  // Split by top-level commas (tracking paren depth)
  const colDefs: string[] = [];
  let depth = 0, start = 0;
  for (let ci = 0; ci < body.length; ci++) {
    if (body[ci] === '(') depth++;
    else if (body[ci] === ')') depth--;
    else if (body[ci] === ',' && depth === 0) {
      colDefs.push(body.slice(start, ci));
      start = ci + 1;
    }
  }
  colDefs.push(body.slice(start));

  const out: MSSQLAlterFK[] = [];
  for (const colDef of colDefs) {
    const clean = colDef.replace(/\[([^\]]+)\]/g, '$1').replace(/\bdbo\./gi, '').trim();
    if (!clean) continue;
    const refMatch = clean.match(/\breferences\s+(\w+)\s*(?:\(\s*(\w+)\s*\))?/i);
    if (!refMatch) continue;

    // The source column: "foreign key (COL) references …" at table level; at column level the first word
    const fkColMatch = clean.match(/\bforeign\s+key\s*\(\s*(\w+)\s*\)/i);
    const firstWord = clean.match(/^(\w+)/)?.[1] ?? '';
    const isTableLevel = /^(constraint|foreign|primary|unique|check)\b/i.test(firstWord);
    const srcCol = fkColMatch ? fkColMatch[1] : !isTableLevel ? firstWord : undefined;
    if (srcCol === undefined) continue;

    out.push({
      tableName: tblNameRaw,
      columns: [srcCol],
      refTable: refMatch[1],
      refColumns: refMatch[2] ? [refMatch[2]] : [],
      onDelete: actionIn(clean, 'DELETE'),
      onUpdate: actionIn(clean, 'UPDATE'),
    });
  }
  return out;
}

/**
 * A cleaned CREATE TABLE without the table-level FOREIGN KEY and UNIQUE constraints the parser
 * cannot read (they go to r.alterFKs / r.alterUQs) and without leftover REFERENCES.
 */
function stripTableConstraints(stmt: string, r: MSSQLPreprocessResult): string {
  const tblName = stmt.match(/create\s+table\s+(?:\w+\.)*(\w+)/i)?.[1] ?? '';
  let cleaned = stmt;

  // with their ON DELETE / UPDATE actions, so no orphaned clause is left
  const fkPattern = /,?\s*\bforeign\s+key\s*\(([^)]+)\)\s*references\s+(\w+)\s*\(([^)]+)\)((?:\s+ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION))*)/gi;
  let fkMatch: RegExpExecArray | null;
  while ((fkMatch = fkPattern.exec(cleaned)) !== null) {
    if (!tblName) continue;
    const actionStr = fkMatch[4] || '';
    r.alterFKs.push({
      tableName: tblName,
      columns: fkMatch[1].split(',').map(s => s.trim()),
      refTable: fkMatch[2],
      refColumns: fkMatch[3].split(',').map(s => s.trim()),
      onDelete: actionIn(actionStr, 'DELETE', false),
      onUpdate: actionIn(actionStr, 'UPDATE', false),
    });
  }
  cleaned = cleaned.replace(fkPattern, '');

  // UNIQUE (col), UNIQUE name (col), UNIQUE INDEX name (col) … (the parser reads them as columns)
  const uqPattern = /,?\s*\bunique\b[^(,)]*\(([^)]+)\)/gi;
  let uqMatch: RegExpExecArray | null;
  while ((uqMatch = uqPattern.exec(cleaned)) !== null) {
    if (!tblName) continue;
    const cols = uqMatch[1].split(',').map(s => s.trim()).filter(Boolean);
    if (cols.length > 0) r.alterUQs.push({ tableName: tblName, columns: cols });
  }
  cleaned = cleaned.replace(uqPattern, '');

  // any remaining inline references (the FKs are extracted), then a trailing comma before ')'
  cleaned = cleaned.replace(/\breferences\s+\w+\s*(\([^)]*\))?\s*/gi, '');
  return cleaned.replace(/,(\s*\n?\s*\))/g, '$1');
}

export function cleanMSSQLStatement(sql: string): string {
  // Apply the full MSSQL syntax cleanup again (in case preprocessing missed something)
  sql = cleanMSSQLSyntax(sql);

  // More aggressive: strip ALL inline references (with or without column list)
  sql = sql.replace(/\breferences\s+\w+\s*(\([^)]*\))?\s*/gi, '');

  // Strip all DEFAULT clauses entirely (nuclear option for stubborn expressions)
  sql = sql.replace(/\bDEFAULT\s+(?:'[^']*'|\w+\([^)]*\)|[\w.]+)/gi, '');

  // Remove table-level UNIQUE constraints (with or without content, parser misidentifies them)
  sql = sql.replace(/,?\s*\bunique\s*\([^)]*\)/gi, '');

  // Fix trailing comma before closing paren
  sql = sql.replace(/,(\s*\n?\s*\))/g, '$1');
  // Fix double commas
  sql = sql.replace(/,\s*,/g, ',');
  // Fix leading comma
  sql = sql.replace(/\(\s*,/g, '(');

  return sql;
}
