// What is applied to the built tables afterwards: SQL Server FKs/UQs, index statements, comments, FK names.
import type { Dialect, Table, TableIndex } from '#lib/types/erd.ts';
import { defaultConstraintName } from './ddl-export';
import { generateId } from '#lib/utils/common.ts';
import type { ParsedIndex } from './ddl-import-types';
import type { MSSQLAlterFK, MSSQLAlterUQ } from './ddl-import-mssql';

// ─── Step 5: Apply external constraints (MSSQL FKs/UQs, indexes, comments) ──

export function applyMssqlAlterFKs(tables: Table[], mssqlAlterFKs: MSSQLAlterFK[]): void {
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

export function applyMssqlAlterUQs(tables: Table[], mssqlAlterUQs: MSSQLAlterUQ[]): void {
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

export function applyIndexStatements(tables: Table[], parsedIndexes: ParsedIndex[], warnings: string[]): void {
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

export function applyPreprocessedComments(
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

export function nameForeignKeys(table: Table, tables: Table[], names: FkConstraintName[], dialect: Dialect) {
  if (!names.length) return;
  const lc = (s: string) => s.toLowerCase();
  for (const fk of table.foreignKeys) {
    const cols = fk.columnIds.map((id) => table.columns.find((c) => c.id === id)?.name ?? '');
    const ref = tables.find((t) => t.id === fk.referencedTableId)?.name ?? '';
    const found = names.find((n) => lc(n.table) === lc(table.name) && lc(n.refTable) === lc(ref) && n.columns.map(lc).join() === cols.map(lc).join());
    if (found && !isGeneratedFkName(found.name, table.name, cols, dialect)) fk.name = found.name;
  }
}
