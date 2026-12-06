import type { Column, Dialect, ForeignKey, Table } from '$lib/types/erd';
import type { SchemaDiff, TableDiff, ColumnDiff } from '$lib/utils/schema-diff';
import {
  q, kw, getIndent, columnTypeSql, columnSql, columnCheck, qualifiedTableName, createTableSql, defaultSql,
  foreignKeyClause, writtenColumn, uniqueConstraintName, checkConstraintName, defaultConstraintName,
  type DDLExportOptions, DEFAULT_DDL_OPTIONS, getDefaultQuoteStyle,
} from '$lib/utils/ddl-export';
import { defaultValueSql } from '$lib/utils/ddl-export-expr';
import { indexDropSql, keyDropSql, type DropTarget } from '$lib/utils/migration-drop';

/**
 * ALTER statements taking a database built from the previous schema to the
 * current one — to the same structure a fresh export of the current schema
 * builds (scripts/verify-ddl.sh checks this on the real databases).
 *
 * Constraints and indexes to drop are looked up by their columns in the
 * database's catalog (see migration-drop.ts), not by a name: their names are
 * whatever the database, an import or an earlier rename left. SQLite rebuilds
 * a table for any change ALTER TABLE cannot make there.
 */
export function generateMigrationSQL(
  diff: SchemaDiff,
  dialect: Dialect,
  options?: Partial<DDLExportOptions>,
  currTables?: Table[],
): string {
  const opts: DDLExportOptions = {
    ...DEFAULT_DDL_OPTIONS,
    quoteStyle: getDefaultQuoteStyle(dialect),
    ...options,
    includeDomains: false,
  };
  const qs = opts.quoteStyle;
  const up = opts.upperCaseKeywords;
  const ind = getIndent(opts.indent);
  const isMy = dialect === 'mysql' || dialect === 'mariadb';
  const allCurr = currTables?.length ? currTables : [...diff.addedTables];
  const allPrev = diff.prevTables ?? [];
  const sections: string[] = [];
  const section = (title: string, lines: string[], sep = '\n') => { if (lines.length) sections.push(`-- ${title}\n${lines.join(sep)}`); };

  const tq = (t: Pick<Table, 'name' | 'schema'>) => qualifiedTableName(t as Table, dialect, qs);
  const currOf = (td: TableDiff): Table | null => allCurr.find((t) => t.id === td.tableId) ?? allCurr.find((t) => t.name === td.tableName)
    // without the current tables: what the diff knows of the table
    ?? (currTables?.length ? null : {
      id: td.tableId, name: td.tableName, position: { x: 0, y: 0 }, uniqueKeys: [...td.addedUniqueKeys], indexes: [...td.addedIndexes],
      columns: [...td.modifiedColumns.flatMap((cd) => (cd.curr ? [cd.curr] : [])), ...td.addedColumns],
      foreignKeys: [...td.addedFKs],
    } as Table);
  /** The table as it was, rebuilt from the diff when the caller kept no previous tables. */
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
  const drop = (kind: 'pk' | 'unique' | 'check' | 'fk' | 'default', t: Table, cols: string[], ref?: Table, h2Name?: string) =>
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

  // ── SQLite: tables ALTER TABLE cannot change are rebuilt ──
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
  const altered = (td: TableDiff) => !rebuilt.has(td.tableId);

  // ── 1. Drop FK constraints (SQLite: dropped with their table) ──
  const dropFk: string[] = [];
  if (dialect !== 'sqlite') {
    const fkDrop = (t: Table, fk: ForeignKey) => {
      const ref = prevTableById(fk.referencedTableId);
      const cols = names(t, fk.columnIds);
      dropFk.push(drop('fk', t, cols, ref, fk.name || defaultConstraintName('fk', t.name, cols, dialect)));
    };
    for (const td of diff.modifiedTables) {
      const p = prevOf(td);
      if (p) for (const fk of td.removedFKs) fkDrop(p, fk);
    }
    for (const t of diff.removedTables) for (const fk of t.foreignKeys) fkDrop(t, fk);
  }
  section('Drop FK constraints', dropFk);

  // ── 2. Drop indexes, unique keys, CHECKs and primary keys that change ──
  const dropKeys: string[] = [];
  for (const td of diff.modifiedTables) {
    const p = prevOf(td);
    if (!p || !altered(td)) continue;
    for (const idx of td.removedIndexes) {
      const cols = names(p, idx.columnIds);
      dropKeys.push(indexDropSql(dialect, target(p), cols, idx.unique, idx.name || defaultConstraintName('idx', p.name, cols, dialect), qs, up));
    }
    if (dialect === 'sqlite') continue; // the rest only in rebuilt tables
    for (const uk of td.removedUniqueKeys) {
      const cols = names(p, uk.columnIds);
      dropKeys.push(drop('unique', p, cols, undefined, uk.name || uniqueConstraintName(p.name, cols, dialect)));
    }
    for (const cd of td.modifiedColumns) {
      const prev = cd.prev!;
      if (prev.unique && !prev.primaryKey && (!cd.curr!.unique || (dialect === 'mssql' && typeChanged(cd, td)))) {
        dropKeys.push(drop('unique', p, [prev.name], undefined, uniqueConstraintName(p.name, [prev.name], dialect)));
      }
      if (prev.check && (checkChanged(cd) || (dialect === 'mssql' && (typeChanged(cd, td) || cd.prev!.name !== cd.curr!.name)))) {
        dropKeys.push(drop('check', p, [prev.name], undefined, checkConstraintName(p.name, prev.name, dialect)));
      }
      // SQL Server: a default constraint blocks ALTER COLUMN; it is added back after
      if (dialect === 'mssql' && prev.defaultValue && (defaultChanged(cd) || typeChanged(cd, td))) {
        dropKeys.push(drop('default', p, [prev.name]));
      }
    }
    // SQL Server: a column goes only with its default, CHECK and UNIQUE
    if (dialect === 'mssql') {
      for (const col of td.removedColumns) {
        if (col.defaultValue) dropKeys.push(drop('default', p, [col.name]));
        if (col.check) dropKeys.push(drop('check', p, [col.name]));
        if (col.unique && !col.primaryKey) dropKeys.push(drop('unique', p, [col.name]));
      }
    }
    if (pkChanged(td) && pkCols(p)) dropKeys.push(drop('pk', p, []));
  }
  section('Drop indexes / unique keys / checks / primary keys', dropKeys);

  // ── 3. DROP TABLE ──
  section('Drop tables', diff.removedTables.map((t) => `${kw('DROP TABLE', up)} ${tq(t)};`));

  // ── 4. CREATE TABLE ──
  const create: string[] = [];
  if (dialect === 'postgresql') create.push(...enumTypes(diff.addedTables));
  for (const t of diff.addedTables) {
    create.push(createTableSql(t, dialect, opts, undefined, allCurr));
    for (const idx of t.indexes ?? []) create.push(createIndexSql(t, idx.columnIds, idx.unique, idx.name));
  }
  section('Create tables', create, '\n\n');

  // ── 5. RENAME TABLE ──
  const renames: string[] = [];
  for (const td of diff.modifiedTables) {
    if (!td.prevName || !altered(td)) continue;
    const c = currOf(td);
    const oldT = { name: td.prevName, schema: c?.schema };
    if (isMy) renames.push(`${kw('RENAME TABLE', up)} ${tq(oldT)} ${kw('TO', up)} ${tq({ name: td.tableName, schema: c?.schema })};`);
    else if (dialect === 'mssql') renames.push(`EXEC sp_rename N'${lit(tq(oldT))}', N'${lit(td.tableName)}';`);
    else renames.push(`${kw('ALTER TABLE', up)} ${tq(oldT)} ${kw('RENAME TO', up)} ${q(td.tableName, qs)};`);
  }
  section('Rename tables', renames);

  // ── 6. SQLite: rebuild ──
  const rebuilds: string[] = [];
  for (const td of diff.modifiedTables) {
    if (altered(td)) continue;
    const p = prevOf(td), c = currOf(td);
    if (p && c) rebuilds.push(sqliteRebuild(p, c));
  }
  section('Rebuild tables (SQLite cannot alter these columns or constraints)', rebuilds, '\n\n');

  // ── 7. ADD COLUMN ──
  const addCols: string[] = [];
  if (dialect === 'postgresql') {
    addCols.push(...enumTypes(diff.modifiedTables.filter(altered).flatMap((td) => {
      const c = currOf(td);
      return c ? [{ ...c, columns: td.addedColumns }] : [];
    })));
  }
  for (const td of diff.modifiedTables) {
    const c = currOf(td);
    if (!c || !altered(td)) continue;
    for (const col of td.addedColumns) {
      const def = columnSql(writtenColumn(col, c, allCurr, dialect), dialect, opts, undefined, c.name, c).trimStart();
      if (dialect === 'oracle') addCols.push(`${kw('ALTER TABLE', up)} ${tq(c)} ${kw('ADD', up)} (${def});`);
      else if (dialect === 'mssql') addCols.push(`${kw('ALTER TABLE', up)} ${tq(c)} ${kw('ADD', up)} ${def};`);
      else addCols.push(`${kw('ALTER TABLE', up)} ${tq(c)} ${kw('ADD COLUMN', up)} ${def};`);
    }
  }
  section('Add columns', addCols);

  // ── 8. DROP COLUMN ──
  const dropCols: string[] = [];
  for (const td of diff.modifiedTables) {
    const c = currOf(td);
    if (!c || !altered(td)) continue;
    for (const col of td.removedColumns) dropCols.push(`${kw('ALTER TABLE', up)} ${tq(c)} ${kw('DROP COLUMN', up)} ${q(col.name, qs)};`);
  }
  section('Drop columns', dropCols);

  // ── 9. ALTER COLUMN ──
  const alterCols: string[] = [];
  // PostgreSQL (first, so later statements use the new names): enum types are named after table and column; renames carry them along
  if (dialect === 'postgresql') {
    for (const td of diff.modifiedTables) {
      const p = prevOf(td), c = currOf(td);
      if (!p || !c) continue;
      for (const col of c.columns) {
        const was = p.columns.find((x) => x.id === col.id);
        if (col.type !== 'ENUM' || was?.type !== 'ENUM' || !col.enumValues?.length) continue;
        const from = `${p.name}_${was.name}_enum`, to = `${c.name}_${col.name}_enum`;
        if (from !== to) alterCols.push(`${kw('ALTER TYPE', up)} ${q(from, qs)} ${kw('RENAME TO', up)} ${q(to, qs)};`);
      }
    }
  }
  for (const td of diff.modifiedTables) {
    const c = currOf(td);
    if (!c || !altered(td)) continue;
    for (const cd of td.modifiedColumns) alterCols.push(...alterColumn(cd, td, c));
  }
  section('Modify columns', alterCols);

  // ── 10. Primary keys ──
  const addPk: string[] = [];
  for (const td of diff.modifiedTables) {
    const c = currOf(td);
    if (!c || !altered(td) || !pkChanged(td) || !pkCols(c)) continue;
    const cols = c.columns.filter((x) => x.primaryKey).map((x) => q(x.name, qs));
    addPk.push(`${kw('ALTER TABLE', up)} ${tq(c)} ${kw('ADD PRIMARY KEY', up)} (${cols.join(', ')});`);
  }
  section('Add primary keys', addPk);

  // ── 11. CREATE INDEX / ADD UNIQUE / ADD CHECK ──
  const addKeys: string[] = [];
  for (const td of diff.modifiedTables) {
    const c = currOf(td);
    if (!c || !altered(td)) continue;
    for (const idx of td.addedIndexes) addKeys.push(createIndexSql(c, idx.columnIds, idx.unique, idx.name));
    if (dialect === 'sqlite') continue;
    for (const uk of td.addedUniqueKeys) {
      const cols = names(c, uk.columnIds);
      addKeys.push(addUnique(c, cols, uk.name));
    }
    for (const cd of td.modifiedColumns) {
      const curr = cd.curr!;
      if (curr.unique && !curr.primaryKey && (!cd.prev!.unique || (dialect === 'mssql' && typeChanged(cd, td)))) addKeys.push(addUnique(c, [curr.name]));
      if (curr.check && (checkChanged(cd) || (dialect === 'mssql' && (typeChanged(cd, td) || cd.prev!.name !== curr.name)))) {
        const check = columnCheck(curr, c, dialect, qs);
        if (check && !(dialect === 'mariadb' && check.inline)) addKeys.push(`${kw('ALTER TABLE', up)} ${tq(c)} ${kw('ADD', up)} ${kw('CONSTRAINT', up)} ${q(checkConstraintName(c.name, curr.name), qs)} ${kw('CHECK', up)} (${check.sql});`);
      }
    }
  }
  section('Add indexes / unique keys / checks', addKeys);

  // ── 12. ADD FK constraints (SQLite: inside CREATE TABLE) ──
  const addFk: string[] = [];
  if (dialect !== 'sqlite') {
    const fkTables = [...allCurr, ...diff.addedTables.filter((t) => !allCurr.includes(t))];
    const fkAdd = (t: Table, fk: ForeignKey) => {
      const clause = foreignKeyClause(t, fk, dialect, fkTables, opts);
      if (!clause) return;
      const [refs, actions] = clause.body.split(/(?= ON DELETE| on delete)/);
      addFk.push(
        (clause.note ? `${clause.note}\n` : '') +
        `${kw('ALTER TABLE', up)} ${tq(t)}\n${ind}${kw('ADD CONSTRAINT', up)} ${q(clause.name, qs)}\n${ind}${refs}` +
        (actions ? `\n${ind}${actions.trimStart()};` : ';'),
      );
    };
    for (const td of diff.modifiedTables) {
      const c = currOf(td);
      if (c) for (const fk of td.addedFKs) fkAdd(c, fk);
    }
    for (const t of diff.addedTables) for (const fk of t.foreignKeys) fkAdd(t, fk);
  }
  section('Add FK constraints', addFk, '\n\n');

  if (sections.length === 0) return '';
  if (dialect === 'sqlite' && rebuilds.length) {
    sections.unshift('PRAGMA foreign_keys=off;');
    sections.push('PRAGMA foreign_keys=on;');
  }
  if (dialect === 'mssql' && sections.some((s) => s.includes('@ddl'))) sections.unshift('DECLARE @ddl nvarchar(max);');
  return sections.join('\n\n');

  // ── helpers ──

  function addUnique(t: Table, cols: string[], name?: string): string {
    const constraint = `${kw('CONSTRAINT', up)} ${q(name || uniqueConstraintName(t.name, cols, dialect), qs)} `;
    return `${kw('ALTER TABLE', up)} ${tq(t)} ${kw('ADD', up)} ${constraint}${kw('UNIQUE', up)} (${cols.map((x) => q(x, qs)).join(', ')});`;
  }

  function createIndexSql(t: Table, ids: string[], unique: boolean, name?: string): string {
    const cols = names(t, ids);
    const idxName = name || defaultConstraintName('idx', t.name, cols, dialect);
    return `${kw('CREATE', up)} ${unique ? `${kw('UNIQUE', up)} ` : ''}${kw('INDEX', up)} ${q(idxName, qs)} ${kw('ON', up)} ${tq(t)} (${cols.map((x) => q(x, qs)).join(', ')});`;
  }

  function enumTypes(tables: Table[]): string[] {
    const out: string[] = [];
    for (const t of tables) {
      for (const col of t.columns) {
        if (col.type !== 'ENUM' || !col.enumValues?.length) continue;
        const values = col.enumValues.map((v) => `'${lit(v)}'`).join(', ');
        out.push(`DO $$ BEGIN ${kw('CREATE TYPE', up)} ${q(`${t.name}_${col.name}_enum`, qs)} ${kw('AS ENUM', up)} (${values}); EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);
      }
    }
    return out;
  }

  function alterColumn(cd: ColumnDiff, td: TableDiff, t: Table): string[] {
    const prev = cd.prev!, curr = cd.curr!;
    const out: string[] = [];
    const tableQ = tq(t);
    const col = q(curr.name, qs);
    const written = writtenColumn(curr, t, allCurr, dialect);

    if (prev.name !== curr.name) {
      if (dialect === 'mssql') out.push(`EXEC sp_rename N'${lit(`${tableQ}.${q(prev.name, qs)}`)}', N'${lit(curr.name)}', N'COLUMN';`);
      else out.push(`${kw('ALTER TABLE', up)} ${tableQ} ${kw('RENAME COLUMN', up)} ${q(prev.name, qs)} ${kw('TO', up)} ${col};`);
    }

    const typeCh = typeChanged(cd, td);
    const nullCh = prev.nullable !== curr.nullable;
    const defCh = defaultChanged(cd);
    const onUpdateCh = isMy && (prev.onUpdate ?? '') !== (curr.onUpdate ?? '');
    const enumAdded = dialect === 'postgresql' && curr.type === 'ENUM' && prev.type === 'ENUM'
      ? (curr.enumValues ?? []).filter((v) => !(prev.enumValues ?? []).includes(v)) : [];
    for (const v of enumAdded) {
      out.push(`${kw('ALTER TYPE', up)} ${q(`${t.name}_${curr.name}_enum`, qs)} ${kw('ADD VALUE IF NOT EXISTS', up)} '${lit(v)}';`);
    }
    // MariaDB keeps a column's own CHECK in the column: MODIFY rewrites it
    const mariaCheck = dialect === 'mariadb' && checkChanged(cd) && (!curr.check || columnCheck(curr, t, dialect, qs)?.inline !== false);
    if (!typeCh && !nullCh && !defCh && !onUpdateCh && !mariaCheck) return out;
    const newDefault = defaultValueSql(curr, dialect);
    const typeSql = columnTypeSql(written, dialect, up, t.name);

    if (isMy) {
      // MODIFY restates the column. MySQL keeps CHECKs as table constraints (they stay); in MariaDB a
      // column's own CHECK belongs to the column and is restated with it
      const keepCheck = dialect === 'mariadb' && columnCheck(curr, t, dialect, qs)?.inline;
      const def = columnSql(keepCheck ? written : { ...written, check: undefined }, dialect, opts, undefined, t.name, t).trimStart();
      out.push(`${kw('ALTER TABLE', up)} ${tableQ} ${kw('MODIFY COLUMN', up)} ${def};`);
    } else if (dialect === 'postgresql' || dialect === 'h2') {
      if (typeCh) {
        if (dialect === 'postgresql' && curr.type === 'ENUM' && prev.type !== 'ENUM') out.push(...enumTypes([{ ...t, columns: [curr] }]));
        const using = dialect === 'postgresql' ? ` ${kw('USING', up)} ${col}::${typeSql}` : '';
        out.push(`${kw('ALTER TABLE', up)} ${tableQ} ${kw('ALTER COLUMN', up)} ${col} ${kw(dialect === 'h2' ? 'SET DATA TYPE' : 'TYPE', up)} ${typeSql}${using};`);
      }
      if (nullCh) out.push(`${kw('ALTER TABLE', up)} ${tableQ} ${kw('ALTER COLUMN', up)} ${col} ${kw(curr.nullable ? (dialect === 'h2' ? 'SET NULL' : 'DROP NOT NULL') : 'SET NOT NULL', up)};`);
      // PostgreSQL keeps the old type's cast in the default: set it again
      if (defCh || (dialect === 'postgresql' && typeCh && newDefault !== undefined)) {
        out.push(newDefault !== undefined
          ? `${kw('ALTER TABLE', up)} ${tableQ} ${kw('ALTER COLUMN', up)} ${col} ${kw('SET DEFAULT', up)} ${newDefault};`
          : `${kw('ALTER TABLE', up)} ${tableQ} ${kw('ALTER COLUMN', up)} ${col} ${kw('DROP DEFAULT', up)};`);
      }
    } else if (dialect === 'oracle') {
      const lob = (s: string) => /^(?:N?CLOB|BLOB)\b/i.test(s);
      const prevType = typeOf(prev, prevOf(td) ?? t, allPrev.length ? allPrev : [t]);
      if (typeCh && lob(typeSql) !== lob(prevType)) {
        // Oracle cannot MODIFY between LOB and other types: copy through a new column (it moves to the end)
        const tmp = q(`${curr.name}__new`, qs);
        const defPart = newDefault !== undefined ? ` ${kw('DEFAULT', up)} ${newDefault}` : '';
        out.push(
          `${kw('ALTER TABLE', up)} ${tableQ} ${kw('ADD', up)} (${tmp} ${typeSql}${defPart});`,
          `${kw('UPDATE', up)} ${tableQ} ${kw('SET', up)} ${tmp} = ${col};`,
          `${kw('ALTER TABLE', up)} ${tableQ} ${kw('DROP COLUMN', up)} ${col};`,
          `${kw('ALTER TABLE', up)} ${tableQ} ${kw('RENAME COLUMN', up)} ${tmp} ${kw('TO', up)} ${col};`,
        );
        if (!curr.nullable) out.push(`${kw('ALTER TABLE', up)} ${tableQ} ${kw('MODIFY', up)} (${col} ${kw('NOT NULL', up)});`);
      } else {
        const typePart = typeCh ? ` ${typeSql}` : '';
        const defPart = defCh ? ` ${kw('DEFAULT', up)} ${newDefault ?? kw('NULL', up)}` : '';
        const nullPart = nullCh ? ` ${kw(curr.nullable ? 'NULL' : 'NOT NULL', up)}` : '';
        out.push(`${kw('ALTER TABLE', up)} ${tableQ} ${kw('MODIFY', up)} (${col}${typePart}${defPart}${nullPart});`);
      }
    } else if (dialect === 'mssql') {
      if (typeCh || nullCh) out.push(`${kw('ALTER TABLE', up)} ${tableQ} ${kw('ALTER COLUMN', up)} ${col} ${typeSql} ${kw(curr.nullable ? 'NULL' : 'NOT NULL', up)};`);
      // the default was dropped in step 2 when it changed or the type did
      const def = defaultSql(curr, dialect, up);
      if (def && (defCh || (typeCh && prev.defaultValue))) {
        out.push(`${kw('ALTER TABLE', up)} ${tableQ} ${kw('ADD', up)} ${def} ${kw('FOR', up)} ${col};`);
      }
    }
    return out;
  }

  /** SQLite's documented procedure: a new table, the rows copied, the old one dropped, the new one renamed. */
  function sqliteRebuild(prev: Table, curr: Table): string {
    const tmp = q(`_new_${curr.name}`, qs);
    const prevCols = new Map(prev.columns.map((c) => [c.id, c]));
    const kept = curr.columns.filter((c) => prevCols.has(c.id));
    return [
      `${kw('BEGIN TRANSACTION', up)};`,
      createTableSql({ ...curr, name: `_new_${curr.name}` }, dialect, opts, undefined, allCurr),
      `${kw('INSERT INTO', up)} ${tmp} (${kept.map((c) => q(c.name, qs)).join(', ')}) ${kw('SELECT', up)} ${kept.map((c) => q(prevCols.get(c.id)!.name, qs)).join(', ')} ${kw('FROM', up)} ${q(prev.name, qs)};`,
      `${kw('DROP TABLE', up)} ${q(prev.name, qs)};`,
      `${kw('ALTER TABLE', up)} ${tmp} ${kw('RENAME TO', up)} ${q(curr.name, qs)};`,
      ...(curr.indexes ?? []).map((idx) => createIndexSql(curr, idx.columnIds, idx.unique, idx.name)),
      `${kw('COMMIT', up)};`,
    ].join('\n');
  }
}

const lit = (s: string) => s.replace(/'/g, "''");
