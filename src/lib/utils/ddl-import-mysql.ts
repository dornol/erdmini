// MySQL / MariaDB: multi-database dumps and column normalization.
import type { Column } from '#lib/types/erd.ts';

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
export function unquoteNumericDefault(column: Column) {
  const quoted = column.defaultValue && NUMERIC_TYPES.has(column.type) ? /^'(-?\d+(?:\.\d+)?)'$/.exec(column.defaultValue) : null;
  if (quoted) column.defaultValue = quoted[1];
}

/**
 * What mysqldump / mariadb-dump write that says no more than the plain form:
 * integer display widths (INT(11)), TINYINT(1) for BOOLEAN, BIT(1) for BIT,
 * numeric defaults in quotes ('0') and MariaDB's curdate() for CURRENT_DATE.
 */
export function normalizeMysqlColumn(column: Column) {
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
