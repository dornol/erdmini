import type { Column, Dialect, Table } from '#lib/types/erd.ts';

/**
 * Default values and CHECK expressions are stored as the source database wrote
 * them. Copied verbatim into another dialect they fail its DDL (`DEFAULT TRUE`
 * in SQL Server, `now()` in SQL Server, `::numeric` outside PostgreSQL,
 * `[Total]` outside SQL Server …), so the well-known cases are translated here:
 *  - boolean literals, per dialect (1/0 or TRUE/FALSE);
 *  - "now" (now(), getdate(), SYSDATE, CURRENT_TIMESTAMP …) and "now in UTC";
 *  - UUID generators (gen_random_uuid(), uuid(), newid(), SYS_GUID() …);
 *  - the forms each dialect demands around expressions (MySQL and SQLite
 *    parentheses, MySQL fractional-second precision);
 *  - in CHECKs, column references are quoted the way the CREATE TABLE quotes
 *    the columns (Oracle and H2 fold bare names to upper case), any
 *    `[x]` / `` `x` `` becomes the target quoting, and PostgreSQL casts go.
 * Anything else passes through unchanged.
 */

type Quote = (name: string) => string;

const BOOL_TRUE = /^(?:true|1|b'1'|'1'|'true'|'t'|'y'|\(1\)|\(\(1\)\))$/i;
const BOOL_FALSE = /^(?:false|0|b'0'|'0'|'false'|'f'|'n'|\(0\)|\(\(0\)\))$/i;
const NOW = /^(?:now\s*\(\s*\)|current_timestamp(?:\s*\(\s*\d*\s*\))?|localtimestamp(?:\s*\(\s*\d*\s*\))?|getdate\s*\(\s*\)|sysdatetime\s*\(\s*\)|sysdatetimeoffset\s*\(\s*\)|sysdate|systimestamp)$/i;
const NOW_UTC = /^(?:getutcdate\s*\(\s*\)|sysutcdatetime\s*\(\s*\)|utc_timestamp(?:\s*\(\s*\d*\s*\))?|\(?\s*now\s*\(\s*\)\s+at\s+time\s+zone\s+'utc'\s*\)?|sys_extract_utc\s*\(\s*systimestamp\s*\))$/i;
const TODAY = /^(?:current_date(?:\s*\(\s*\))?|curdate\s*\(\s*\))$/i;
const UUID_FN = /^(?:gen_random_uuid|uuid_generate_v4|uuid|newid|newsequentialid|sys_guid|random_uuid)\s*\(\s*\)$/i;
const SQL_LITERAL = /^(?:-?\d+(?:\.\d+)?|'(?:[^']|'')*'|null|true|false|current_timestamp|current_date|current_time)$/i;

function stripOuter(expr: string): string {
  let e = expr.trim();
  while (e.startsWith('(') && e.endsWith(')')) {
    let depth = 0, wraps = true;
    for (let i = 0; i < e.length; i++) {
      if (e[i] === '(') depth++;
      else if (e[i] === ')' && --depth === 0 && i < e.length - 1) { wraps = false; break; }
    }
    if (!wraps) break;
    e = e.slice(1, -1).trim();
  }
  return e;
}

const isBooleanColumn = (col: Column) => col.type === 'BOOLEAN' || col.type === 'BIT';
const isMySQL = (d: Dialect) => d === 'mysql' || d === 'mariadb';
/** Precision a CURRENT_TIMESTAMP default must carry in MySQL to match the column. */
const fsp = (col: Column) => (typeof col.length === 'number' && (col.type === 'DATETIME' || col.type === 'TIMESTAMP' || col.type === 'DATETIMEOFFSET') ? Math.min(col.length, 6) : 0);

function nowSql(col: Column, dialect: Dialect, utc: boolean): string {
  if (col.type === 'DATE') {
    return ({ mssql: 'CONVERT(date, GETDATE())', mysql: '(CURRENT_DATE)', mariadb: '(CURRENT_DATE)' } as Partial<Record<Dialect, string>>)[dialect] ?? 'CURRENT_DATE';
  }
  if (col.type === 'TIME') {
    return ({ mssql: 'CONVERT(time, GETDATE())', mysql: '(CURRENT_TIME)', mariadb: '(CURRENT_TIME)', oracle: 'CURRENT_TIMESTAMP' } as Partial<Record<Dialect, string>>)[dialect] ?? 'CURRENT_TIME';
  }
  const p = fsp(col);
  if (utc) {
    switch (dialect) {
      case 'postgresql': return "(now() AT TIME ZONE 'utc')";
      case 'mysql': case 'mariadb': return `(UTC_TIMESTAMP(${p || ''}))`;
      case 'mssql': return col.type === 'DATETIMEOFFSET' ? 'SYSDATETIMEOFFSET()' : 'SYSUTCDATETIME()';
      case 'oracle': return 'SYS_EXTRACT_UTC(SYSTIMESTAMP)';
      default: return 'CURRENT_TIMESTAMP'; // SQLite's CURRENT_TIMESTAMP is UTC
    }
  }
  switch (dialect) {
    case 'mysql': case 'mariadb': return p ? `CURRENT_TIMESTAMP(${p})` : 'CURRENT_TIMESTAMP';
    case 'mssql': return col.type === 'DATETIMEOFFSET' ? 'SYSDATETIMEOFFSET()' : 'SYSDATETIME()';
    case 'h2': case 'postgresql': return p ? `CURRENT_TIMESTAMP(${p})` : 'CURRENT_TIMESTAMP';
    default: return 'CURRENT_TIMESTAMP';
  }
}

function uuidSql(dialect: Dialect): string {
  return ({
    postgresql: 'gen_random_uuid()', mysql: '(UUID())', mariadb: 'UUID()', mssql: 'NEWID()',
    oracle: 'SYS_GUID()', sqlite: '(lower(hex(randomblob(16))))', h2: 'RANDOM_UUID()',
  } as Record<Dialect, string>)[dialect];
}

/** PostgreSQL casts (`::numeric`, `::character varying(20)`, `::text[]`), which only PostgreSQL reads. */
export function stripPostgresCasts(expr: string): string {
  return expr.replace(/::\s*(?:"[^"]+"|[a-z_][\w]*(?:\s+(?:varying|precision|without\s+time\s+zone|with\s+time\s+zone))?)(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\[\])*/gi, '');
}

/** The DEFAULT expression to write for `col` in `dialect`, or undefined for none. */
export function defaultValueSql(col: Column, dialect: Dialect): string | undefined {
  const raw = col.defaultValue?.trim();
  if (!raw) return undefined;
  const dv = dialect === 'postgresql' ? raw : stripPostgresCasts(raw);
  const inner = stripOuter(dv);

  if (isBooleanColumn(col)) {
    const t = BOOL_TRUE.test(inner) ? true : BOOL_FALSE.test(inner) ? false : undefined;
    if (t !== undefined) {
      const numeric = dialect === 'mssql' || dialect === 'oracle' || dialect === 'sqlite' || (isMySQL(dialect) && col.type === 'BIT');
      return numeric ? (t ? '1' : '0') : (t ? 'TRUE' : 'FALSE');
    }
  }
  if (NOW_UTC.test(inner)) return nowSql(col, dialect, true);
  if (NOW.test(inner) || (TODAY.test(inner) && col.type === 'DATE')) return nowSql(col, dialect, false);
  if (TODAY.test(inner)) return nowSql({ ...col, type: 'DATE' }, dialect, false);
  if (UUID_FN.test(inner)) return dialect === 'mssql' && /^newsequentialid/i.test(inner) ? 'NEWSEQUENTIALID()' : uuidSql(dialect);

  if (SQL_LITERAL.test(inner)) {
    // MySQL takes a default on TEXT / BLOB / JSON only as an expression
    if (dialect === 'mysql' && /^(?:TEXT|NTEXT|BLOB|JSON|JSONB)$/.test(col.type) && !/^null$/i.test(inner)) return `(${inner})`;
    return inner;
  }
  // any other expression: MySQL 8 and SQLite want it in parentheses
  if ((dialect === 'mysql' || dialect === 'sqlite') && !dv.startsWith('(')) return `(${dv})`;
  return dv;
}

/** MariaDB adds CHECK (json_valid(col)) to every JSON column; it means nothing elsewhere. */
export function isJsonValidCheck(expr: string): boolean {
  return /^json_valid\s*\(\s*[`"[]?[\w$ ]+[`"\]]?\s*\)$/i.test(stripOuter(expr));
}

/**
 * Rewrite a CHECK expression for `dialect`: column references quoted with
 * `quote`, foreign quoting converted, PostgreSQL casts removed elsewhere.
 * Returns the expression and the columns it references.
 */
export function checkSql(expr: string, table: Table, dialect: Dialect, quote: Quote | null): { sql: string; columns: Column[] } {
  const src = dialect === 'postgresql' ? expr : stripPostgresCasts(expr);
  const byName = new Map(table.columns.map((c) => [c.name, c]));
  const find = (name: string): Column | undefined => {
    const exact = byName.get(name);
    if (exact) return exact;
    const ci = table.columns.filter((c) => c.name.toLowerCase() === name.toLowerCase());
    return ci.length === 1 ? ci[0] : undefined;
  };
  const used = new Set<Column>();
  const ref = (col: Column) => { used.add(col); return quote ? quote(col.name) : col.name; };
  let out = '';
  for (let i = 0; i < src.length;) {
    const ch = src[i];
    if (ch === "'") {
      let j = i + 1;
      while (j < src.length && !(src[j] === "'" && src[j + 1] !== "'")) j += src[j] === "'" ? 2 : 1;
      out += src.slice(i, j + 1); i = j + 1; continue;
    }
    if (ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      const j = src.indexOf(close, i + 1);
      if (j === -1) { out += src.slice(i); break; }
      const name = src.slice(i + 1, j);
      const col = find(name);
      // "x" that is no column stays as written (a string in MySQL)
      out += col ? ref(col) : ch === '"' ? src.slice(i, j + 1) : (quote ? quote(name) : name);
      i = j + 1; continue;
    }
    const word = /^[A-Za-z_][\w$]*/.exec(src.slice(i));
    if (word && (i === 0 || !/[\w$.]/.test(src[i - 1]))) {
      const w = word[0];
      const isCall = /^\s*\(/.test(src.slice(i + w.length));
      const col = !isCall ? find(w) : undefined;
      out += col ? ref(col) : w;
      i += w.length; continue;
    }
    out += ch; i++;
  }
  return { sql: out, columns: [...used] };
}
