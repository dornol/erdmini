import type { Column, Dialect, Table } from '#lib/types/erd.ts';
import type { SchemaDiff, TableDiff, ColumnDiff } from '#lib/utils/schema-diff.ts';
import {
  q, kw, getIndent, columnTypeSql, qualifiedTableName, writtenColumn, uniqueConstraintName, defaultConstraintName,
  type DDLExportOptions, DEFAULT_DDL_OPTIONS, getDefaultQuoteStyle,
} from '#lib/utils/ddl-export.ts';
import { defaultValueSql } from '#lib/utils/ddl-export-expr.ts';
import { keyDropSql, type DropTarget } from '#lib/utils/migration-drop.ts';

/** A string inside '…'. */
export const lit = (s: string) => s.replace(/'/g, "''");

/**
 * What every step of generateMigrationSQL looks up: the tables before and after,
 * what changed in a column, and how this dialect writes names and keywords.
 */
export interface MigrationContext {
  diff: SchemaDiff;
  dialect: Dialect;
  opts: DDLExportOptions;
  qs: DDLExportOptions['quoteStyle'];
  up: boolean;
  ind: string;
  isMy: boolean;
  allCurr: Table[];
  allPrev: Table[];
  tq: (t: Pick<Table, 'name' | 'schema'>) => string;
  /** The table as it is now; null when the caller passed current tables and this one is not among them. */
  currOf: (td: TableDiff) => Table | null;
  /** The table as it was, rebuilt from the diff when the caller kept no previous tables. */
  prevOf: (td: TableDiff) => Table | null;
  prevTableById: (id: string) => Table;
  names: (t: Table, ids: string[]) => string[];
  target: (t: Table) => DropTarget;
  drop: (kind: 'pk' | 'unique' | 'check' | 'fk' | 'default', t: Table, cols: string[], ref?: Table, h2Name?: string) => string;
  pkCols: (t: Table | null) => string;
  pkChanged: (td: TableDiff) => boolean;
  typeOf: (col: Column, t: Table, tables: Table[]) => string;
  typeChanged: (cd: ColumnDiff, td: TableDiff) => boolean;
  checkChanged: (cd: ColumnDiff) => boolean;
  defaultChanged: (cd: ColumnDiff) => boolean;
  /** SQLite: false for a table that is rebuilt instead of altered. */
  altered: (td: TableDiff) => boolean;
  addUnique: (t: Table, cols: string[], name?: string) => string;
  createIndexSql: (t: Table, ids: string[], unique: boolean, name?: string) => string;
  enumTypes: (tables: Table[]) => string[];
}

export function migrationContext(
  diff: SchemaDiff,
  dialect: Dialect,
  options?: Partial<DDLExportOptions>,
  currTables?: Table[],
): MigrationContext {
  const opts: DDLExportOptions = {
    ...DEFAULT_DDL_OPTIONS,
    quoteStyle: getDefaultQuoteStyle(dialect),
    ...options,
    includeDomains: false,
  };
  const qs = opts.quoteStyle;
  const up = opts.upperCaseKeywords;
  const allCurr = currTables?.length ? currTables : [...diff.addedTables];
  const allPrev = diff.prevTables ?? [];

  const tq = (t: Pick<Table, 'name' | 'schema'>) => qualifiedTableName(t as Table, dialect, qs);
  const currOf = (td: TableDiff): Table | null => allCurr.find((t) => t.id === td.tableId) ?? allCurr.find((t) => t.name === td.tableName)
    // without the current tables: what the diff knows of the table
    ?? (currTables?.length ? null : {
      id: td.tableId, name: td.tableName, position: { x: 0, y: 0 }, uniqueKeys: [...td.addedUniqueKeys], indexes: [...td.addedIndexes],
      columns: [...td.modifiedColumns.flatMap((cd) => (cd.curr ? [cd.curr] : [])), ...td.addedColumns],
      foreignKeys: [...td.addedFKs],
    } as Table);
  const prevOf = (td: TableDiff): Table | null => {
    const found = allPrev.find((t) => t.id === td.tableId) ?? allPrev.find((t) => t.name === (td.prevName ?? td.tableName));
    if (found) return found;
    const curr = currOf(td) ?? {
      id: td.tableId, name: td.tableName, position: { x: 0, y: 0 }, uniqueKeys: [], indexes: [],
      columns: td.modifiedColumns.flatMap((cd) => (cd.curr ? [cd.curr] : [])),
      foreignKeys: [],
    } as Table;
    const prevCol = new Map(td.modifiedColumns.filter((cd) => cd.prev).map((cd) => [cd.prev!.id, cd.prev!]));
    const added = new Set(td.addedColumns.map((c) => c.id));
    return {
      ...curr,
      name: td.prevName ?? td.tableName,
      columns: [...curr.columns.filter((c) => !added.has(c.id)).map((c) => prevCol.get(c.id) ?? c), ...td.removedColumns],
      foreignKeys: [...curr.foreignKeys.filter((f) => !td.addedFKs.includes(f)), ...td.removedFKs],
    };
  };
  // without the previous tables an unknown id stands for the table's name
  const prevTableById = (id: string): Table => allPrev.find((t) => t.id === id) ?? diff.removedTables.find((t) => t.id === id) ?? allCurr.find((t) => t.id === id)
    ?? ({ id, name: id, columns: [], foreignKeys: [], uniqueKeys: [], indexes: [], position: { x: 0, y: 0 } } as Table);
  const names = (t: Table, ids: string[]) => ids.map((id) => t.columns.find((c) => c.id === id)?.name ?? id);
  const target = (t: Table): DropTarget => ({ name: t.name, schema: t.schema, sql: tq(t) });
  const drop: MigrationContext['drop'] = (kind, t, cols, ref, h2Name) =>
    keyDropSql(dialect, kind, target(t), cols, ref ? target(ref) : undefined, h2Name, qs);

  const pkCols = (t: Table | null) => (t?.columns ?? []).filter((c) => c.primaryKey).map((c) => c.id).join(',');
  const pkChanged = (td: TableDiff) => pkCols(prevOf(td)) !== pkCols(currOf(td));

  const typeOf = (col: Column, t: Table, tables: Table[]) => columnTypeSql(writtenColumn(col, t, tables, dialect), dialect, up, t.name);
  const typeChanged = (cd: ColumnDiff, td: TableDiff) => {
    const p = prevOf(td), c = currOf(td);
    if (!p || !c) return false;
    return typeOf(cd.prev!, p, allPrev.length ? allPrev : [p]) !== typeOf(cd.curr!, c, allCurr);
  };
  const checkChanged = (cd: ColumnDiff) => (cd.prev?.check ?? '') !== (cd.curr?.check ?? '');
  const defaultChanged = (cd: ColumnDiff) => (cd.prev?.defaultValue ?? '') !== (cd.curr?.defaultValue ?? '');

  // SQLite: tables ALTER TABLE cannot change are rebuilt
  const isSimpleAdd = (c: Column) => !c.primaryKey && !c.unique && !c.autoIncrement
    && (c.nullable || /^(?:-?\d+(?:\.\d+)?|'(?:[^']|'')*'|true|false)$/i.test(defaultValueSql(c, 'sqlite') ?? ''));
  const rebuilt = new Set<string>();
  if (dialect === 'sqlite') {
    for (const td of diff.modifiedTables) {
      const structural = td.removedColumns.length || td.addedFKs.length || td.removedFKs.length
        || td.addedUniqueKeys.length || td.removedUniqueKeys.length || pkChanged(td)
        || td.addedColumns.some((c) => !isSimpleAdd(c))
        || td.modifiedColumns.some((cd) => cd.changes.some((ch) => !/^name:|^comment/.test(ch)));
      if (structural) rebuilt.add(td.tableId);
    }
  }

  const addUnique = (t: Table, cols: string[], name?: string): string => {
    const constraint = `${kw('CONSTRAINT', up)} ${q(name || uniqueConstraintName(t.name, cols, dialect), qs)} `;
    return `${kw('ALTER TABLE', up)} ${tq(t)} ${kw('ADD', up)} ${constraint}${kw('UNIQUE', up)} (${cols.map((x) => q(x, qs)).join(', ')});`;
  };
  const createIndexSql = (t: Table, ids: string[], unique: boolean, name?: string): string => {
    const cols = names(t, ids);
    const idxName = name || defaultConstraintName('idx', t.name, cols, dialect);
    return `${kw('CREATE', up)} ${unique ? `${kw('UNIQUE', up)} ` : ''}${kw('INDEX', up)} ${q(idxName, qs)} ${kw('ON', up)} ${tq(t)} (${cols.map((x) => q(x, qs)).join(', ')});`;
  };
  const enumTypes = (tables: Table[]): string[] => {
    const out: string[] = [];
    for (const t of tables) {
      for (const col of t.columns) {
        if (col.type !== 'ENUM' || !col.enumValues?.length) continue;
        const values = col.enumValues.map((v) => `'${lit(v)}'`).join(', ');
        out.push(`DO $$ BEGIN ${kw('CREATE TYPE', up)} ${q(`${t.name}_${col.name}_enum`, qs)} ${kw('AS ENUM', up)} (${values}); EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);
      }
    }
    return out;
  };

  return {
    diff, dialect, opts, qs, up, ind: getIndent(opts.indent), isMy: dialect === 'mysql' || dialect === 'mariadb',
    allCurr, allPrev, tq, currOf, prevOf, prevTableById, names, target, drop, pkCols, pkChanged,
    typeOf, typeChanged, checkChanged, defaultChanged, altered: (td) => !rebuilt.has(td.tableId),
    addUnique, createIndexSql, enumTypes,
  };
}
