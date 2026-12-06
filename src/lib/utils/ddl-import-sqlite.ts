// SQLite: type names the parser does not know.
import { rewriteColumnDefs } from './ddl-import-raw';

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
export function normalizeSqliteColumnTypes(sql: string): string {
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

export function normalizeSqliteTypes(sql: string): string {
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
