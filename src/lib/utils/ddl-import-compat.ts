import type { Dialect } from '#lib/types/erd.ts';
import { maskStrings, matchParen, rewriteColumnDefs, unquoteIdent, type RawConstraints } from './ddl-import-raw';

/**
 * Clauses the node-sql-parser grammars reject although they say nothing the
 * ERD model keeps. Left in, any one of them fails its whole table (or the
 * ALTER that adds a foreign key), so they are removed before parsing:
 *  - constraint timing: `DEFERRABLE`, `INITIALLY DEFERRED`, `NOT VALID`;
 *  - PostgreSQL 15 `UNIQUE NULLS NOT DISTINCT`;
 *  - SQLite conflict clauses: `UNIQUE ON CONFLICT REPLACE`;
 *  - MySQL 8 `INVISIBLE` / `VISIBLE` columns;
 *  - SQL Server temporal tables: `GENERATED ALWAYS AS ROW START|END [HIDDEN]`
 *    and `PERIOD FOR SYSTEM_TIME (…)`;
 *  - SQL Server alias types (`[dbo].[Flag]`), which become TEXT with a warning;
 *  - defaults that are niladic keywords (`DEFAULT CURRENT_USER`, MySQL
 *    `LOCALTIMESTAMP` …): taken out here and put back on the column through
 *    `raw.defaults`.
 */

/** Replace matches of `re` that are not inside a '…' string literal. */
function replaceOutsideStrings(sql: string, re: RegExp, replacement: string): string {
  const masked = maskStrings(sql);
  let out = '', last = 0;
  for (const m of masked.matchAll(re)) {
    out += sql.slice(last, m.index) + replacement;
    last = m.index! + m[0].length;
  }
  return last === 0 ? sql : out + sql.slice(last);
}

const KEYWORD_DEFAULT = /\s+default\s+(current_user|session_user|system_user|current_role|current_schema|current_catalog|user|localtimestamp|localtime)\b(?!\s*\()/i;
const COLUMN_NAME = /^\s*(\[[^\]]+\]|"(?:[^"]|"")+"|`[^`]+`|[\w$]+)/;
const TABLE_ELEMENT = /^(constraint|primary|foreign|unique|check|key|index|exclude|like|period|fulltext|spatial)$/i;

export function stripUnsupportedClauses(sql: string, dialect: Dialect, raw: RawConstraints, warnings: string[]): string {
  sql = replaceOutsideStrings(sql, /\s+(?:not\s+)?deferrable(?:\s+initially\s+(?:deferred|immediate))?\b/gi, '');
  sql = replaceOutsideStrings(sql, /\s+initially\s+(?:deferred|immediate)\b/gi, '');
  sql = replaceOutsideStrings(sql, /\s+not\s+valid\b/gi, '');
  sql = replaceOutsideStrings(sql, /\s+nulls\s+(?:not\s+)?distinct\b/gi, '');
  if (dialect === 'sqlite') sql = replaceOutsideStrings(sql, /\s+on\s+conflict\s+(?:rollback|abort|fail|ignore|replace)\b/gi, '');

  return rewriteColumnDefs(sql, (def, table) => {
    const name = def.match(COLUMN_NAME);
    if (!name) return def;
    // SQL Server temporal tables: the period is a table element of its own
    if (/^\s*period\s+for\s+system_time\b/i.test(def)) return null;
    if (TABLE_ELEMENT.test(name[1])) return def;
    const head = def.slice(0, name[0].length);
    let rest = def.slice(name[0].length);

    if (dialect === 'mysql' || dialect === 'mariadb') {
      rest = replaceOutsideStrings(rest, /\s+(?:in)?visible\b/gi, '');
      // ON UPDATE CURRENT_TIMESTAMP[(fsp)] — kept on the column (not an FK action: those follow REFERENCES)
      const onUpdate = maskStrings(rest).match(/\s+on\s+update\s+((?:current_timestamp|now|localtimestamp|localtime)(?:\s*\(\s*(\d*)\s*\))?)/i);
      if (onUpdate) {
        const fsp = onUpdate[2];
        const fn = onUpdate[1].replace(/\s*\(.*$/, '').toUpperCase();
        raw.onUpdates.push({ table, column: unquoteIdent(name[1]), value: (fn === 'NOW' ? 'CURRENT_TIMESTAMP' : fn) + (fsp ? `(${fsp})` : '') });
        rest = rest.slice(0, onUpdate.index) + rest.slice(onUpdate.index! + onUpdate[0].length);
      }
    }
    if (dialect === 'mssql') {
      rest = rest.replace(/\s+generated\s+always\s+as\s+row\s+(?:start|end)(?:\s+hidden)?\b/i, '').replace(/\s+hidden\b/i, '');
      // alias types such as [dbo].[Flag] are only known to the database
      const udt = rest.match(/^\s+((?:\[[^\]]+\]|\w+)\s*\.\s*(?:\[[^\]]+\]|\w+))/);
      if (udt) {
        warnings.push(`Type: ${udt[1].replace(/[[\]\s]/g, '')} → TEXT (${table}.${unquoteIdent(name[1])})`);
        rest = ' text' + rest.slice(udt[0].length);
      }
    }
    const kw = maskStrings(rest).match(KEYWORD_DEFAULT);
    if (kw) {
      raw.defaults.push({ table, column: unquoteIdent(name[1]), value: kw[1].toUpperCase() });
      rest = rest.slice(0, kw.index) + rest.slice(kw.index! + kw[0].length);
    }
    return head + rest;
  });
}

/**
 * Computed columns: SQL Server's `col AS (expr) [PERSISTED]` has no declared
 * type and fails the table, so it becomes a TEXT column; MySQL and PostgreSQL
 * keep their declared type. The expression has no place in the ERD model, so
 * each one is reported.
 */
export function rewriteComputedColumns(sql: string, dialect: Dialect, warnings: string[]): string {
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
