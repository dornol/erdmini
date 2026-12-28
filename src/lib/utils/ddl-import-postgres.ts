import { COLUMN_TYPES } from '#lib/types/erd.ts';
import { createTableBodies, matchParen, rewriteColumnDefs, unquoteIdent } from './ddl-import-raw';

/**
 * Rewrites PostgreSQL DDL into what the node-sql-parser grammar accepts,
 * without losing tables:
 *  - inline `GENERATED … AS IDENTITY` and `GENERATED ALWAYS AS (…) STORED`
 *    are removed (identity is read by extractRawConstraints);
 *  - alias types (int8, float8, serial8 …) are spelled out;
 *  - DOMAIN columns take the domain's base type;
 *  - any other type the importer does not know (citext, xml, point,
 *    int4range, composite types …) becomes `text` with a warning, instead of
 *    failing the whole table;
 *  - `CREATE TABLE … PARTITION OF` is dropped (the parent holds the columns)
 *    and `INHERITS (parent)` is recorded so the child gets the parent's columns.
 */

const ID = String.raw`(?:"(?:[^"]|"")+"|[\w$]+)`;

const ALIASES: Record<string, string> = {
  int2: 'smallint', int4: 'integer', int8: 'bigint',
  float4: 'real', float8: 'double precision',
  serial2: 'smallserial', serial4: 'serial', serial8: 'bigserial',
  bool: 'boolean', timestamptz: 'timestamp with time zone', timetz: 'time with time zone',
};

/**
 * Types left for the parser: every ERD type, PostgreSQL types the importer
 * maps, and other dialects' names people paste into PostgreSQL mode.
 * Multi-word types are matched by their first word.
 */
const KNOWN = new Set([
  ...COLUMN_TYPES.map((t) => t.toLowerCase()),
  'integer', 'smallserial', 'serial', 'bigserial', 'character', 'bytea', 'boolean', 'double',
  'tinytext', 'mediumtext', 'longtext', 'tinyblob', 'mediumblob', 'longblob', 'image',
  'uniqueidentifier', 'number', 'clob', 'nclob', 'raw', 'varchar2', 'nvarchar2', 'binary_double', 'binary_float', 'datetime2',
  // parsed and mapped to VARCHAR with a warning by normalizeType
  'inet', 'cidr', 'macaddr', 'macaddr8', 'tsvector', 'tsquery', 'oid',
]);

const TABLE_ELEMENT = /^(constraint|primary|foreign|unique|check|exclude|like|key|index|period)$/i;

/** Drop an unknown type's modifiers, e.g. geometry(Point, 4326) or vector(1536). */
function dropModifiers(rest: string): string {
  if (!/^\s*\(/.test(rest)) return rest;
  const close = matchParen(rest, rest.indexOf('('));
  return close === -1 ? rest : rest.slice(close + 1);
}

/**
 * For the dialects parsed with the PostgreSQL grammar (Oracle, H2): a column
 * type the importer does not know (XMLTYPE, ROWID, GEOMETRY, user-defined
 * object types …) becomes `text` with a warning instead of failing its table.
 */
export function replaceUnknownColumnTypes(sql: string, warnings: string[], extraKnown: readonly string[] = []): string {
  const known = new Set([...KNOWN, ...extraKnown]);
  return rewriteColumnDefs(sql, (def, table) => {
    const m = def.match(new RegExp(String.raw`^(\s*)(${ID})(\s+)((?:${ID}\s*\.\s*)?${ID})`));
    if (!m || TABLE_ELEMENT.test(m[2])) return def;
    const typeName = unquoteIdent(m[4].split('.').pop()!).toLowerCase();
    if (known.has(typeName)) return def;
    warnings.push(`Type: ${m[4].replace(/"/g, '')} → TEXT (${table}.${unquoteIdent(m[2])})`);
    return m[1] + m[2] + m[3] + 'text' + dropModifiers(def.slice(m[0].length));
  });
}

export interface PostgresPreprocessResult {
  sql: string;
  warnings: string[];
  /** child table → parent tables, from INHERITS (…) */
  inherits: Map<string, string[]>;
}

export function preprocessPostgres(sql: string): PostgresPreprocessResult {
  const warnings: string[] = [];
  const inherits = new Map<string, string[]>();

  // enum types (kept: buildTable resolves them) and domains (replaced by their base type)
  const enums = new Set<string>();
  for (const m of sql.matchAll(new RegExp(String.raw`\bcreate\s+type\s+(?:${ID}\s*\.\s*)?(${ID})\s+as\s+enum\b`, 'gi'))) enums.add(unquoteIdent(m[1]).toLowerCase());
  const domains = new Map<string, string>();
  const domainRe = new RegExp(String.raw`\bcreate\s+domain\s+(?:${ID}\s*\.\s*)?(${ID})\s+(?:as\s+)?([^;]*?)(?=\s+(?:not\s+null|null|default|check|constraint|collate)\b|\s*;)`, 'gi');
  for (const m of sql.matchAll(domainRe)) domains.set(unquoteIdent(m[1]).toLowerCase(), m[2].trim());
  sql = sql.replace(/\bcreate\s+domain\b[^;]*;/gi, '');

  // CREATE TABLE p PARTITION OF parent … ; — the partitions carry no columns of their own
  sql = sql.replace(new RegExp(String.raw`\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?(?:${ID}\s*\.\s*)?(${ID})\s+partition\s+of\s+(?:${ID}\s*\.\s*)?(${ID})[^;]*;?`, 'gi'), (_m, child: string, parent: string) => {
    warnings.push(`Partition ${unquoteIdent(child)} of ${unquoteIdent(parent)} skipped (its columns are the parent's)`);
    return '';
  });

  // INHERITS (parent, …) after the column list
  let out = '', last = 0;
  for (const ct of createTableBodies(sql)) {
    const rest = sql.slice(ct.end);
    const inh = rest.match(/^\s*inherits\s*\(/i);
    if (!inh) continue;
    const open = ct.end + inh[0].length - 1;
    const close = matchParen(sql, open);
    if (close === -1) continue;
    inherits.set(ct.name, sql.slice(open + 1, close).split(',').map((p) => unquoteIdent(p.trim().split('.').pop()!)));
    out += sql.slice(last, ct.end);
    last = close + 1;
  }
  sql = out + sql.slice(last);

  sql = rewriteColumnDefs(sql, (def, table) => {
    const m = def.match(new RegExp(String.raw`^(\s*)(${ID})(\s+)((?:${ID}\s*\.\s*)?${ID})`));
    if (!m || TABLE_ELEMENT.test(m[2])) return def;
    const col = unquoteIdent(m[2]);
    let rest = def.slice(m[0].length);

    // identity / generated columns: drop the clause the grammar rejects
    rest = rest.replace(/\s+generated\s+(?:always|by\s+default)\s+as\s+identity(?:\s*\([^)]*\))?/i, '');
    const gen = rest.match(/\s+generated\s+always\s+as\s*\(/i);
    if (gen) {
      const open = gen.index! + gen[0].length - 1;
      const close = matchParen(rest, open);
      if (close !== -1) {
        rest = rest.slice(0, gen.index!) + rest.slice(close + 1).replace(/^\s+stored\b/i, '');
        warnings.push(`Generated column ${table}.${col} imported without its expression`);
      }
    }

    const typeRef = m[4];
    const typeName = unquoteIdent(typeRef.split('.').pop()!).toLowerCase();
    let type = typeRef;
    if (ALIASES[typeName]) type = ALIASES[typeName];
    else if (domains.has(typeName)) type = domains.get(typeName)!;
    else if (!KNOWN.has(typeName) && !enums.has(typeName)) {
      type = 'text';
      rest = dropModifiers(rest);
      warnings.push(`Type: ${typeRef.replace(/"/g, '')} → TEXT (${table}.${col})`);
    }
    return m[1] + m[2] + m[3] + type + rest;
  });

  return { sql, warnings, inherits };
}

/** U&'\bd80\c11c' (H2 SCRIPT, PostgreSQL) → '부서': the plain string literal it stands for. */
export function decodeUnicodeStrings(sql: string): string {
  return sql.replace(/\bU&'((?:[^']|'')*)'/gi, (_, body: string) => `'${body.replace(/\\(\\|\+[0-9a-f]{6}|[0-9a-f]{4})/gi, (e: string, code: string) =>
    code === '\\' ? '\\' : String.fromCodePoint(parseInt(code.replace('+', ''), 16)))}'`);
}
