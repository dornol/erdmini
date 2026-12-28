import type { Table } from '#lib/types/erd.ts';
import { generateId } from './common';

/**
 * Raw-text passes over the DDL for what the SQL parser drops or cannot read,
 * in the shapes dump tools emit:
 *  - constraints added after the tables (`ALTER TABLE … ADD PRIMARY KEY /
 *    UNIQUE / CHECK`, SSMS `ADD DEFAULT (…) FOR col`) — pg_dump, Oracle SQL
 *    Developer and H2 put every primary key there;
 *  - identity added later (`ALTER COLUMN … ADD GENERATED … AS IDENTITY`,
 *    `SET DEFAULT nextval(…)`);
 *  - MySQL `KEY name (cols)` / `INDEX name (cols)` inside CREATE TABLE;
 *  - table-level `CHECK (…)` that names a single column.
 * Everything is collected first and applied to the parsed tables at the end.
 */

const ID = String.raw`(?:\[(?:[^\]]|\]\])+\]|"(?:[^"]|"")+"|\x60(?:[^\x60]|\x60\x60)+\x60|[\w$#]+)`;
/** Up to three dotted parts (db.schema.table); the last two are captured. */
const QNAME = String.raw`(?:${ID}\s*\.\s*)?(?:(${ID})\s*\.\s*)?(${ID})`;

export function unquoteIdent(value: string): string {
  const v = value.trim();
  const q = v[0];
  if (q === '[') return v.slice(1, -1).replace(/\]\]/g, ']');
  if (q === '"' || q === '\x60') return v.slice(1, -1).split(q + q).join(q);
  return v;
}

/** Index of the ')' that closes the '(' at `open`, skipping quoted text; -1 if none. */
export function matchParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" || ch === '"' || ch === '\x60' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      const end = s.indexOf(close, i + 1);
      if (end === -1) return -1;
      i = end;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Split on top-level commas (outside parentheses and quotes). */
export function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" || ch === '"' || ch === '\x60' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      const end = s.indexOf(close, i + 1);
      if (end === -1) break;
      i = end;
    } else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

/** `s` with the inside of every '…' literal blanked out, same length, so indexes still line up. */
export function maskStrings(s: string): string {
  return s.replace(/'(?:[^']|'')*'/g, (m) => "'" + '_'.repeat(m.length - 2) + "'");
}

/** Remove parentheses that wrap the whole expression: `((1))` → `1`. */
export function stripOuterParens(expr: string): string {
  let e = expr.trim();
  while (e.startsWith('(') && matchParen(e, 0) === e.length - 1) e = e.slice(1, -1).trim();
  return e;
}

/** Column names from an index/key column list: drops prefix lengths, ASC/DESC. */
function columnList(list: string): string[] {
  return splitTopLevel(list)
    .map((part) => part.trim().replace(/\s*\(\s*\d+\s*\)/, '').replace(/\s+(ASC|DESC)\s*$/i, '').trim())
    .filter(Boolean)
    .map(unquoteIdent);
}

/** Table named by a CREATE/ALTER TABLE statement, for error messages. */
export function statementTableName(stmt: string): string | undefined {
  const m = stmt.match(new RegExp(String.raw`\b(?:create|alter)\s+(?:\w+\s+){0,2}?table\s+(?:if\s+(?:not\s+)?exists\s+)?(?:only\s+)?${QNAME}`, 'i'));
  return m ? unquoteIdent(m[2]) : undefined;
}

export interface CreateTableBody { schema?: string; name: string; body: string; start: number; end: number }

/** Every CREATE TABLE in `sql` with its body (text between the outer parentheses). */
export function createTableBodies(sql: string): CreateTableBody[] {
  const header = new RegExp(String.raw`\bcreate\s+(?:(?:global\s+|local\s+)?temp(?:orary)?\s+|cached\s+|memory\s+|unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?${QNAME}\s*\(`, 'gi');
  const out: CreateTableBody[] = [];
  let m: RegExpExecArray | null;
  while ((m = header.exec(sql)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(sql, open);
    if (close === -1) continue;
    out.push({ schema: m[1] ? unquoteIdent(m[1]) : undefined, name: unquoteIdent(m[2]), body: sql.slice(open + 1, close), start: m.index, end: close + 1 });
    header.lastIndex = close + 1;
  }
  return out;
}

type Target = { schema?: string; table: string };
export interface RawConstraints {
  primaryKeys: (Target & { columns: string[] })[];
  uniques: (Target & { columns: string[]; name?: string })[];
  /** Table-level checks; applied to the column when exactly one is named. */
  checks: (Target & { expr: string })[];
  defaults: (Target & { column: string; value: string })[];
  /** MySQL ON UPDATE CURRENT_TIMESTAMP, read from the column definition */
  onUpdates: (Target & { column: string; value: string })[];
  identities: (Target & { column: string })[];
  indexes: (Target & { columns: string[]; name?: string })[];
  /** Indexes the ERD cannot hold (FULLTEXT, SPATIAL, expressions), reported as warnings */
  skippedIndexes: string[];
}

const ALTER_HEAD = String.raw`\balter\s+table\s+(?:only\s+)?(?:if\s+exists\s+)?(?:only\s+)?${QNAME}\s+(?:with\s+(?:no)?check\s+)?`;
const CONSTRAINT_NAME = String.raw`(?:constraint\s+${QNAME}\s+)?`;

export function extractRawConstraints(sql: string): RawConstraints {
  const out: RawConstraints = { primaryKeys: [], uniques: [], checks: [], defaults: [], onUpdates: [], identities: [], indexes: [], skippedIndexes: [] };
  const target = (schema: string | undefined, table: string): Target => ({ schema: schema ? unquoteIdent(schema) : undefined, table: unquoteIdent(table) });
  let m: RegExpExecArray | null;

  // ALTER TABLE t ADD [CONSTRAINT c] PRIMARY KEY / UNIQUE (cols)
  const keyRe = new RegExp(String.raw`${ALTER_HEAD}add\s+${CONSTRAINT_NAME}(primary\s+key|unique(?:\s+key|\s+index)?)\s*(?:(?:non)?clustered\s*)?\(`, 'gi');
  while ((m = keyRe.exec(sql)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(sql, open);
    if (close === -1) continue;
    const columns = columnList(sql.slice(open + 1, close));
    const t = target(m[1], m[2]);
    if (/^primary/i.test(m[5])) out.primaryKeys.push({ ...t, columns });
    else out.uniques.push({ ...t, columns, name: m[4] ? unquoteIdent(m[4]) : undefined });
  }

  // ALTER TABLE t ADD [CONSTRAINT c] CHECK (expr)
  const checkRe = new RegExp(String.raw`${ALTER_HEAD}add\s+${CONSTRAINT_NAME}check\s*\(`, 'gi');
  while ((m = checkRe.exec(sql)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(sql, open);
    if (close !== -1) out.checks.push({ ...target(m[1], m[2]), expr: stripOuterParens(sql.slice(open + 1, close)) });
  }

  // SSMS: ALTER TABLE t ADD [CONSTRAINT c] DEFAULT (expr) FOR col
  const defRe = new RegExp(String.raw`${ALTER_HEAD}add\s+${CONSTRAINT_NAME}default\s*\(`, 'gi');
  while ((m = defRe.exec(sql)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(sql, open);
    if (close === -1) continue;
    const forMatch = sql.slice(close + 1).match(new RegExp(String.raw`^\s*for\s+(${ID})`, 'i'));
    if (forMatch) out.defaults.push({ ...target(m[1], m[2]), column: unquoteIdent(forMatch[1]), value: stripOuterParens(sql.slice(open + 1, close)) });
  }

  // pg_dump: ALTER COLUMN c ADD GENERATED … AS IDENTITY / SET DEFAULT nextval(…)
  const identRe = new RegExp(String.raw`${ALTER_HEAD}alter\s+column\s+(${ID})\s+(?:add\s+generated\b|set\s+default\s+nextval\s*\()`, 'gi');
  while ((m = identRe.exec(sql)) !== null) out.identities.push({ ...target(m[1], m[2]), column: unquoteIdent(m[3]) });

  for (const ct of createTableBodies(sql)) {
    const t = { schema: ct.schema, table: ct.name };
    for (const raw of splitTopLevel(ct.body)) {
      const def = raw.trim();
      // MySQL KEY / INDEX inside CREATE TABLE (UNIQUE/PRIMARY/FOREIGN/FULLTEXT/SPATIAL start differently)
      const key = def.match(new RegExp(String.raw`^(?:key|index)\s+(?:(${ID})\s*)?(?:using\s+\w+\s*)?\(`, 'i'));
      if (key) {
        const open = key[0].length - 1;
        const close = matchParen(def, open);
        if (close === -1) continue;
        const list = def.slice(open + 1, close);
        const name = key[1] ? unquoteIdent(key[1]) : undefined;
        // MySQL 8 functional key parts: KEY k ((lower(email)))
        if (splitTopLevel(list).some((part) => part.trim().startsWith('('))) {
          out.skippedIndexes.push(`Index ${name ?? '(unnamed)'} on ${ct.name} skipped: expression index (${list.trim()})`);
        } else {
          out.indexes.push({ ...t, columns: columnList(list), name });
        }
        continue;
      }
      const special = def.match(new RegExp(String.raw`^(fulltext|spatial)\b\s*(?:(?:key|index)\b\s*)?(${ID})?`, 'i'));
      if (special) {
        const name = special[2] && !special[2].startsWith('(') ? unquoteIdent(special[2]) : '(unnamed)';
        out.skippedIndexes.push(`${special[1].toUpperCase()} index ${name} on ${ct.name} skipped`);
        continue;
      }
      // inline identity (PostgreSQL, standard SQL): col type GENERATED … AS IDENTITY
      const ident = def.match(new RegExp(String.raw`^(${ID})\s[\s\S]*?\bgenerated\s+(?:always|by\s+default)(?:\s+on\s+null)?\s+as\s+identity\b`, 'i'));
      if (ident) out.identities.push({ ...t, column: unquoteIdent(ident[1]) });
      // SQLite: PRIMARY KEY("id" AUTOINCREMENT)
      const pkAuto = def.match(new RegExp(String.raw`^(?:constraint\s+${ID}\s+)?primary\s+key\s*\(\s*(${ID})\s+autoincrement\s*\)`, 'i'));
      if (pkAuto) { out.identities.push({ ...t, column: unquoteIdent(pkAuto[1]) }); continue; }
      // Table-level [CONSTRAINT c] CHECK (expr)
      const chk = def.match(new RegExp(String.raw`^(?:constraint\s+${ID}\s+)?check\s*\(`, 'i'));
      if (chk) {
        const open = chk[0].length - 1;
        const close = matchParen(def, open);
        if (close !== -1) out.checks.push({ ...t, expr: stripOuterParens(def.slice(open + 1, close)) });
      }
    }
  }
  return out;
}

/**
 * Drop statements fully handled by extractRawConstraints so the SQL parser
 * does not report them as failures (dialect parsers reject several of them).
 */
export function stripHandledAlters(sql: string): string {
  const re = new RegExp(String.raw`${ALTER_HEAD}(?:add\s+${CONSTRAINT_NAME}(?:primary\s+key|unique|check|default)\b|alter\s+column\s+${ID}\s+(?:add\s+generated\b|set\s+default\s+nextval\s*\())`, 'gi');
  let out = '', last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    // the statement runs to the first ';' outside parentheses/quotes
    let i = m.index, depth = 0;
    for (; i < sql.length; i++) {
      const ch = sql[i];
      if (ch === "'") { const e = sql.indexOf("'", i + 1); if (e === -1) break; i = e; }
      else if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === ';' && depth <= 0) break;
    }
    out += sql.slice(last, m.index);
    last = Math.min(i + 1, sql.length);
    re.lastIndex = last;
  }
  return out + sql.slice(last);
}

/**
 * Remove CHECK clauses from CREATE TABLE bodies before parsing: their
 * expressions are read from the raw text (extractCheckConstraints and
 * extractRawConstraints) and several parsers reject valid ones, e.g. SQLite
 * `CHECK (x BETWEEN 1 AND 5)`, failing the whole table.
 */
export function stripCreateTableChecks(sql: string): string {
  return rewriteColumnDefs(sql, (part) => {
    if (/^\s*(?:constraint\s+\S+\s+)?check\s*\(/i.test(part)) return null;
    let p = part;
    for (let guard = 0; guard < 10; guard++) {
      const masked = maskStrings(p);
      const cm = masked.match(new RegExp(String.raw`\s(?:constraint\s+${ID}\s+)?check\s*\(`, 'i'));
      if (!cm) break;
      const open = cm.index! + cm[0].length - 1;
      const close = matchParen(masked, open);
      if (close === -1) break;
      p = p.slice(0, cm.index!) + p.slice(close + 1);
    }
    return p;
  });
}

/**
 * Rewrite each top-level definition inside every CREATE TABLE body; return
 * null to drop a definition.
 */
export function rewriteColumnDefs(sql: string, fn: (def: string, table: string) => string | null): string {
  let out = '', last = 0;
  for (const ct of createTableBodies(sql)) {
    const bodyStart = ct.end - 1 - ct.body.length;
    const parts = splitTopLevel(ct.body).map((def) => fn(def, ct.name)).filter((p): p is string => p !== null);
    out += sql.slice(last, bodyStart) + parts.join(',');
    last = ct.end - 1;
  }
  return out + sql.slice(last);
}

/**
 * Remove a `PARTITION BY …` clause after a CREATE TABLE column list (MySQL
 * partitioning; the definitions inside can hold parentheses and commas).
 */
export function stripPartitionClauses(sql: string): string {
  if (!/\bpartition\s+by\b/i.test(sql)) return sql;
  const masked = maskStrings(sql);
  let out = '', last = 0;
  for (const ct of createTableBodies(sql)) {
    let stop = masked.indexOf(';', ct.end);
    if (stop === -1) stop = sql.length;
    const tail = masked.slice(ct.end, stop);
    const at = tail.search(/\bpartition\s+by\b/i);
    if (at === -1) continue;
    // the clause runs to the statement end, past nested parentheses
    let i = ct.end + at, depth = 0;
    for (; i < sql.length; i++) {
      if (masked[i] === '(') depth++;
      else if (masked[i] === ')') depth--;
      else if (masked[i] === ';' && depth <= 0) break;
    }
    out += sql.slice(last, ct.end + at);
    last = i;
  }
  return out + sql.slice(last);
}

function findTable(tables: Table[], t: Target): Table | undefined {
  const byName = tables.filter((x) => x.name === t.table);
  const pool = byName.length ? byName : tables.filter((x) => x.name.toLowerCase() === t.table.toLowerCase());
  if (pool.length <= 1) return pool[0];
  return pool.find((x) => x.schema === t.schema) ?? pool.find((x) => !x.schema) ?? pool[0];
}
function findColumn(table: Table, name: string) {
  return table.columns.find((c) => c.name === name) ?? table.columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
}

/** The table's columns that `expr` mentions as identifiers. */
function columnsIn(table: Table, expr: string) {
  const words = new Set<string>();
  const re = new RegExp(ID, 'g');
  let m: RegExpExecArray | null;
  const noStrings = expr.replace(/'(?:[^']|'')*'/g, "''");
  while ((m = re.exec(noStrings)) !== null) words.add(unquoteIdent(m[0]).toLowerCase());
  return table.columns.filter((c) => words.has(c.name.toLowerCase()));
}

export function applyRawConstraints(tables: Table[], raw: RawConstraints, warnings: string[]): void {
  for (const pk of raw.primaryKeys) {
    const table = findTable(tables, pk);
    if (!table) continue;
    for (const name of pk.columns) {
      const c = findColumn(table, name);
      if (c) { c.primaryKey = true; c.nullable = false; }
    }
  }
  for (const uq of raw.uniques) {
    const table = findTable(tables, uq);
    if (!table) continue;
    const cols = uq.columns.map((n) => findColumn(table, n)).filter((c) => !!c);
    if (cols.length !== uq.columns.length || cols.length === 0) continue;
    if (cols.length === 1) { cols[0].unique = true; continue; }
    const key = cols.map((c) => c.id).sort().join();
    if (table.uniqueKeys.some((k) => [...k.columnIds].sort().join() === key)) continue;
    table.uniqueKeys.push({ id: generateId(), columnIds: cols.map((c) => c.id), ...(uq.name ? { name: uq.name } : {}) });
  }
  for (const ck of raw.checks) {
    const table = findTable(tables, ck);
    if (!table) continue;
    const cols = columnsIn(table, ck.expr);
    if (cols.length === 1) {
      if (!cols[0].check) cols[0].check = ck.expr;
    } else {
      warnings.push(`CHECK (${ck.expr}) on ${table.name} spans ${cols.length} columns — skipped`);
    }
  }
  for (const d of raw.defaults) {
    const table = findTable(tables, d);
    const c = table && findColumn(table, d.column);
    if (c) c.defaultValue = /^null$/i.test(d.value) ? undefined : d.value;
  }
  for (const u of raw.onUpdates) {
    const table = findTable(tables, u);
    const c = table && findColumn(table, u.column);
    if (c) c.onUpdate = u.value;
  }
  for (const id of raw.identities) {
    const table = findTable(tables, id);
    const c = table && findColumn(table, id.column);
    if (c) c.autoIncrement = true;
  }
  warnings.push(...raw.skippedIndexes);
  for (const ix of raw.indexes) {
    const table = findTable(tables, ix);
    if (!table) continue;
    const cols = ix.columns.map((n) => findColumn(table, n));
    if (cols.some((c) => !c) || cols.length === 0) continue;
    const ids = cols.map((c) => c!.id);
    if (table.indexes.some((i) => i.columnIds.join() === ids.join() && i.name === ix.name)) continue;
    table.indexes.push({ id: generateId(), columnIds: ids, unique: false, ...(ix.name ? { name: ix.name } : {}) });
  }
  // pg serial written out: DEFAULT nextval('seq'::regclass) means identity
  for (const t of tables) {
    for (const c of t.columns) {
      if (c.defaultValue && /^nextval\s*\(/i.test(c.defaultValue)) {
        c.autoIncrement = true;
        delete c.defaultValue;
      }
    }
  }
}

/**
 * Oracle / H2 national character columns (NVARCHAR2, NCHAR, NCLOB …): the
 * grammar only takes the plain types, so they are read here and put back on
 * the columns after parsing. Returns table → column (lower case) → type.
 */
export function collectNationalTypes(sql: string): Map<string, Map<string, 'NVARCHAR' | 'NCHAR' | 'NTEXT'>> {
  const out = new Map<string, Map<string, 'NVARCHAR' | 'NCHAR' | 'NTEXT'>>();
  const re = /^\s*("(?:[^"]|"")+"|[\w$]+)\s+(nvarchar2|nvarchar|nchar|nclob|ntext|national\s+(?:character|char)(\s+varying)?)(?![\w$])/i;
  for (const ct of createTableBodies(sql)) {
    for (const def of splitTopLevel(ct.body)) {
      const m = def.match(re);
      if (!m) continue;
      const t = m[2].toLowerCase();
      const type = /^(?:nclob|ntext)$/.test(t) ? 'NTEXT' : t.startsWith('nvarchar') || m[3] ? 'NVARCHAR' : 'NCHAR';
      if (!out.has(ct.name)) out.set(ct.name, new Map());
      out.get(ct.name)!.set(unquoteIdent(m[1]).toLowerCase(), type);
    }
  }
  return out;
}
