export interface OraclePreprocessResult {
  cleanedSql: string;
  tableComments: Map<string, string>;
  colComments: Map<string, Map<string, string>>;
  identityColumns: Map<string, Set<string>>;
}

export function preprocessOracle(sql: string): OraclePreprocessResult {
  const tableComments = new Map<string, string>();
  const colComments = new Map<string, Map<string, string>>();
  const identityColumns = new Map<string, Set<string>>();

  // Extract COMMENT ON TABLE
  const tableCommentRe = /COMMENT\s+ON\s+TABLE\s+(?:"\w+"\.)?"?(\w+)"?\s+IS\s+'((?:[^']|'')*)'/gi;
  let m: RegExpExecArray | null;
  while ((m = tableCommentRe.exec(sql)) !== null) {
    tableComments.set(m[1], m[2].replace(/''/g, "'"));
  }

  // Extract COMMENT ON COLUMN
  const colCommentRe = /COMMENT\s+ON\s+COLUMN\s+(?:"\w+"\.)?"?(\w+)"?\."?(\w+)"?\s+IS\s+'((?:[^']|'')*)'/gi;
  while ((m = colCommentRe.exec(sql)) !== null) {
    if (!colComments.has(m[1])) colComments.set(m[1], new Map());
    colComments.get(m[1])!.set(m[2], m[3].replace(/''/g, "'"));
  }

  // Extract IDENTITY columns (GENERATED ... AS IDENTITY)
  const tableHeaderRe = /CREATE\s+(?:GLOBAL\s+TEMPORARY\s+)?TABLE\s+(?:"?\w+"?\.)?"?(\w+)"?\s*\(/gi;
  while ((m = tableHeaderRe.exec(sql)) !== null) {
    const tableName = m[1];
    // Use paren depth tracking to find matching ')'
    let depth = 1, idx = m.index + m[0].length;
    const bodyStart = idx;
    while (idx < sql.length && depth > 0) {
      if (sql[idx] === '(') depth++;
      else if (sql[idx] === ')') depth--;
      idx++;
    }
    if (depth !== 0) continue;
    const body = sql.slice(bodyStart, idx - 1);
    const identityRe = /^\s*"?(\w+)"?\s+.*GENERATED\s+(?:ALWAYS|BY\s+DEFAULT(?:\s+ON\s+NULL)?)\s+AS\s+IDENTITY/gim;
    let cm: RegExpExecArray | null;
    while ((cm = identityRe.exec(body)) !== null) {
      if (!identityColumns.has(tableName)) identityColumns.set(tableName, new Set());
      identityColumns.get(tableName)!.add(cm[1]);
    }
  }

  let cleaned = sql;
  // Remove COMMENT ON statements
  cleaned = cleaned.replace(/COMMENT\s+ON\s+(?:TABLE|COLUMN)\s+(?:[^;']|'(?:[^']|'')*')*;/gi, '');
  // Remove ALTER TABLE FK statements (will be re-parsed)
  // Remove Oracle-specific syntax
  cleaned = cleanOracleSyntax(cleaned);

  return { cleanedSql: cleaned, tableComments, colComments, identityColumns };
}

export function cleanOracleSyntax(sql: string): string {
  // Full-line comments (SQL Developer puts a banner before every statement)
  sql = sql.replace(/^[ \t]*--.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  // Remove / batch separators (Oracle SQL*Plus)
  sql = sql.replace(/^\s*\/\s*$/gm, '');
  // Remove GENERATED ... AS IDENTITY with its sequence options, inline (SQL Developer) or in parentheses
  sql = sql.replace(
    /\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT(?:\s+ON\s+NULL)?)\s+AS\s+IDENTITY(?:\s*\([^)]*\)|(?:\s+(?:(?:MINVALUE|MAXVALUE|INCREMENT\s+BY|START\s+WITH|CACHE)\s+-?\d+|NOMINVALUE|NOMAXVALUE|NOCACHE|NOORDER|ORDER|NOCYCLE|CYCLE|NOKEEP|KEEP|NOSCALE|SCALE|NOEXTEND|EXTEND))*)/gi,
    '',
  );
  // Length semantics: VARCHAR2(20 BYTE) / VARCHAR2(20 CHAR)
  sql = sql.replace(/\(\s*(\d+)\s+(?:BYTE|CHAR)\s*\)/gi, '($1)');
  // VARCHAR2 → VARCHAR
  sql = sql.replace(/\bVARCHAR2\b/gi, 'VARCHAR');
  // NVARCHAR2 → VARCHAR
  sql = sql.replace(/\bNVARCHAR2\b/gi, 'VARCHAR');
  // NUMBER → DECIMAL
  sql = sql.replace(/\bNUMBER\b/gi, 'DECIMAL');
  // CLOB/NCLOB → TEXT
  sql = sql.replace(/\bNCLOB\b/gi, 'TEXT');
  sql = sql.replace(/\bCLOB\b/gi, 'TEXT');
  // BLOB / LONG RAW: the PostgreSQL grammar used for Oracle knows BYTEA (normalized back to BLOB)
  sql = sql.replace(/(?<!["\w])LONG\s+RAW(?!["\w])/gi, 'BYTEA');
  // LONG (legacy text), NCHAR, TIMESTAMP WITH LOCAL TIME ZONE and INTERVAL … TO …
  // are not in the PostgreSQL grammar
  sql = sql.replace(/(?<!["'\w])LONG(?!["'\w])/gi, 'TEXT');
  sql = sql.replace(/(?<!["'\w])NCHAR(?=\s*\()/gi, 'CHAR');
  sql = sql.replace(/\bTIMESTAMP(\s*\(\s*\d+\s*\))?\s+WITH\s+LOCAL\s+TIME\s+ZONE\b/gi, (_m, p: string | undefined) => 'TIMESTAMP' + (p?.replace(/\s/g, '') ?? ''));
  sql = sql.replace(/\bINTERVAL\s+(?:DAY(?:\s*\(\s*\d+\s*\))?\s+TO\s+SECOND|YEAR(?:\s*\(\s*\d+\s*\))?\s+TO\s+MONTH)(?:\s*\(\s*\d+\s*\))?/gi, 'INTERVAL');
  sql = sql.replace(/(?<!["\w])BLOB(?!["\w])/gi, 'BYTEA');
  // BINARY_DOUBLE → DOUBLE PRECISION
  sql = sql.replace(/\bBINARY_DOUBLE\b/gi, 'DOUBLE PRECISION');
  // BINARY_FLOAT → FLOAT
  sql = sql.replace(/\bBINARY_FLOAT\b/gi, 'FLOAT');
  // RAW(...) retains its binary semantics
  // Dimensioned RAW is preserved by the native-type adapter before parsing.
  // Remove Oracle keywords: ENABLE, NOVALIDATE, TABLESPACE, PCTFREE, INITRANS, etc.
  sql = sql.replace(/\bENABLE\b/gi, '');
  sql = sql.replace(/\bNOVALIDATE\b/gi, '');
  sql = sql.replace(/\bTABLESPACE\s+(?:"[^"]+"|\w+)/gi, '');
  sql = sql.replace(/(?<!["\w])(?:PCTFREE|PCTUSED|INITRANS|MAXTRANS|FREELISTS|FREELIST\s+GROUPS)\s+\d+/gi, '');
  sql = sql.replace(/(?<!["\w])COMPUTE\s+STATISTICS(?!["\w])/gi, '');
  // table options (identifiers in dumps are quoted, so a quoted "PARALLEL" column is left alone)
  sql = sql.replace(/(?<!["\w])(?:NOCOMPRESS|COMPRESS(?:\s+(?:BASIC|FOR\s+\w+(?:\s+\w+)?))?|NOPARALLEL|PARALLEL|NOMONITORING|MONITORING|NOROWDEPENDENCIES|ROWDEPENDENCIES|DISABLE\s+ROW\s+MOVEMENT|ENABLE\s+ROW\s+MOVEMENT)(?!["\w])/gi, '');
  sql = sql.replace(/\bSTORAGE\s*\([^)]*\)/gi, '');
  sql = sql.replace(/\bLOGGING\b/gi, '');
  sql = sql.replace(/\bNOLOGGING\b/gi, '');
  sql = sql.replace(/\bSEGMENT\s+CREATION\s+\w+/gi, '');
  // Remove USING INDEX clause
  sql = sql.replace(/\bUSING\s+INDEX\b/gi, '');
  // Fix trailing comma before closing paren
  sql = sql.replace(/,(\s*\n?\s*\))/g, '$1');
  return sql;
}

export interface H2PreprocessResult {
  cleanedSql: string;
  tableComments: Map<string, string>;
  colComments: Map<string, Map<string, string>>;
  identityColumns: Map<string, Set<string>>;
}

export function preprocessH2(sql: string): H2PreprocessResult {
  // H2 SCRIPT writes CREATE CACHED|MEMORY TABLE
  sql = sql.replace(/\bCREATE\s+(?:CACHED|MEMORY)\s+TABLE\b/gi, 'CREATE TABLE');
  const tableComments = new Map<string, string>();
  const colComments = new Map<string, Map<string, string>>();
  const identityColumns = new Map<string, Set<string>>();

  // Extract COMMENT ON TABLE
  const tableCommentRe = /COMMENT\s+ON\s+TABLE\s+(?:"\w+"\.)?"?(\w+)"?\s+IS\s+'((?:[^']|'')*)'/gi;
  let m: RegExpExecArray | null;
  while ((m = tableCommentRe.exec(sql)) !== null) {
    tableComments.set(m[1], m[2].replace(/''/g, "'"));
  }

  // Extract COMMENT ON COLUMN
  const colCommentRe = /COMMENT\s+ON\s+COLUMN\s+(?:"\w+"\.)?"?(\w+)"?\."?(\w+)"?\s+IS\s+'((?:[^']|'')*)'/gi;
  while ((m = colCommentRe.exec(sql)) !== null) {
    if (!colComments.has(m[1])) colComments.set(m[1], new Map());
    colComments.get(m[1])!.set(m[2], m[3].replace(/''/g, "'"));
  }

  // Extract IDENTITY columns (GENERATED BY DEFAULT AS IDENTITY / AUTO_INCREMENT)
  const tableHeaderReH2 = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?\w+"?\.)?"?(\w+)"?\s*\(/gi;
  while ((m = tableHeaderReH2.exec(sql)) !== null) {
    const tableName = m[1];
    let depth = 1, idx = m.index + m[0].length;
    const bodyStart = idx;
    while (idx < sql.length && depth > 0) {
      if (sql[idx] === '(') depth++;
      else if (sql[idx] === ')') depth--;
      idx++;
    }
    if (depth !== 0) continue;
    const body = sql.slice(bodyStart, idx - 1);
    const identityRe = /^\s*"?(\w+)"?\s+.*(?:GENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY|AUTO_INCREMENT)/gim;
    let cm: RegExpExecArray | null;
    while ((cm = identityRe.exec(body)) !== null) {
      if (!identityColumns.has(tableName)) identityColumns.set(tableName, new Set());
      identityColumns.get(tableName)!.add(cm[1]);
    }
  }

  let cleaned = sql;
  // Remove COMMENT ON statements
  cleaned = cleaned.replace(/COMMENT\s+ON\s+(?:TABLE|COLUMN)\s+(?:[^;']|'(?:[^']|'')*')*;/gi, '');
  // H2 SCRIPT: constraint names are schema-qualified and FKs end in NOCHECK
  cleaned = cleaned.replace(/(\bCONSTRAINT\s+)(?:"[^"]+"|\w+)\s*\.\s*("[^"]+"|\w+)/gi, '$1$2');
  cleaned = cleaned.replace(/\s+NOCHECK\b/gi, '');
  // Large-object types, spelled out by H2 2.x; the PostgreSQL grammar used here knows BYTEA / TEXT
  cleaned = cleaned.replace(/(?<!["\w])(?:BINARY\s+LARGE\s+OBJECT|BLOB)(?!["\w])/gi, 'BYTEA');
  cleaned = cleaned.replace(/(?<!["'\w])VARCHAR_IGNORECASE(?!["'\w])/gi, 'VARCHAR');
  cleaned = cleaned.replace(/(?<!["\w])(?:CHARACTER\s+LARGE\s+OBJECT|CLOB)(?!["\w])/gi, 'TEXT');
  // Remove IDENTITY keywords
  cleaned = cleaned.replace(/\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY(?:\s*\([^)]*\))?/gi, '');
  cleaned = cleaned.replace(/\bAUTO_INCREMENT\b/gi, '');
  // Fix trailing comma before closing paren
  cleaned = cleaned.replace(/,(\s*\n?\s*\))/g, '$1');

  return { cleanedSql: cleaned, tableComments, colComments, identityColumns };
}

/**
 * H2 type spellings the PostgreSQL grammar rejects. Runs before the
 * unknown-type fallback, so `NATIONAL CHARACTER VARYING` is not read as an
 * unknown `NATIONAL` type.
 */
export function normalizeH2Types(sql: string): string {
  const word = (re: string) => new RegExp(String.raw`(?<!["'\w])${re}(?!["'\w])`, 'gi');
  return sql
    .replace(word(String.raw`NATIONAL\s+(?:CHARACTER|CHAR)\s+VARYING|NVARCHAR|NVARCHAR2|VARCHAR_CASESENSITIVE`), 'VARCHAR')
    .replace(word(String.raw`NATIONAL\s+(?:CHARACTER|CHAR)|NCHAR`), 'CHAR')
    .replace(word(String.raw`BINARY\s+VARYING`), 'VARBINARY')
    .replace(word(String.raw`INTERVAL\s+(?:YEAR|MONTH|DAY|HOUR|MINUTE|SECOND)(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\s+TO\s+(?:MONTH|HOUR|MINUTE|SECOND)(?:\s*\(\s*\d+\s*\))?)?`), 'INTERVAL')
    // arrays keep their element type, as for PostgreSQL
    .replace(/(\w|\))\s+ARRAY(?:\s*\[\s*\d*\s*\])?(?=[\s,)])/gi, '$1');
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
