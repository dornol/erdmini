import type { ForeignKey, Table, Dialect } from '#lib/types/erd.ts';
import type { SchemaDiff, TableDiff, ColumnDiff } from '#lib/utils/schema-diff.ts';
import {
  q, kw, columnTypeSql, columnSql, columnCheck, createTableSql, defaultSql,
  foreignKeyClause, writtenColumn, uniqueConstraintName, checkConstraintName, defaultConstraintName,
  type DDLExportOptions,
} from '#lib/utils/ddl-export.ts';
import { defaultValueSql } from '#lib/utils/ddl-export-expr.ts';
import { indexDropSql } from '#lib/utils/migration-drop.ts';
import { migrationContext, lit, type MigrationContext } from '#lib/utils/migration-context.ts';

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
  const m = migrationContext(diff, dialect, options, currTables);
  const sections: string[] = [];
  const section = (title: string, lines: string[], sep = '\n') => { if (lines.length) sections.push(`-- ${title}\n${lines.join(sep)}`); };

  section('Drop FK constraints', dropForeignKeys(m));
  section('Drop indexes / unique keys / checks / primary keys', dropKeys(m));
  section('Drop tables', diff.removedTables.map((t) => `${kw('DROP TABLE', m.up)} ${m.tq(t)};`));
  section('Create tables', createTables(m), '\n\n');
  section('Rename tables', renameTables(m));
  const rebuilds = rebuildTables(m);
  section('Rebuild tables (SQLite cannot alter these columns or constraints)', rebuilds, '\n\n');
  section('Add columns', addColumns(m));
  section('Drop columns', dropColumns(m));
  section('Modify columns', modifyColumns(m));
  section('Add primary keys', addPrimaryKeys(m));
  section('Add indexes / unique keys / checks', addKeys(m));
  section('Add FK constraints', addForeignKeys(m), '\n\n');

  if (sections.length === 0) return '';
  if (dialect === 'sqlite' && rebuilds.length) {
    sections.unshift('PRAGMA foreign_keys=off;');
    sections.push('PRAGMA foreign_keys=on;');
  }
  if (dialect === 'mssql' && sections.some((s) => s.includes('@ddl'))) sections.unshift('DECLARE @ddl nvarchar(max);');
  return sections.join('\n\n');
}

/** 1. FK constraints that go (SQLite: dropped with their table). */
function dropForeignKeys(m: MigrationContext): string[] {
  const { diff, dialect } = m;
  const out: string[] = [];
  if (dialect === 'sqlite') return out;
  const fkDrop = (t: Table, fk: ForeignKey) => {
    const ref = m.prevTableById(fk.referencedTableId);
    const cols = m.names(t, fk.columnIds);
    out.push(m.drop('fk', t, cols, ref, fk.name || defaultConstraintName('fk', t.name, cols, dialect)));
  };
  for (const td of diff.modifiedTables) {
    const p = m.prevOf(td);
    if (p) for (const fk of td.removedFKs) fkDrop(p, fk);
  }
  for (const t of diff.removedTables) for (const fk of t.foreignKeys) fkDrop(t, fk);
  return out;
}

/** 2. Indexes, unique keys, CHECKs and primary keys that change. */
function dropKeys(m: MigrationContext): string[] {
  const { diff, dialect, qs, up } = m;
  const out: string[] = [];
  for (const td of diff.modifiedTables) {
    const p = m.prevOf(td);
    if (!p || !m.altered(td)) continue;
    for (const idx of td.removedIndexes) {
      const cols = m.names(p, idx.columnIds);
      out.push(indexDropSql(dialect, m.target(p), cols, idx.unique, idx.name || defaultConstraintName('idx', p.name, cols, dialect), qs, up));
    }
    if (dialect === 'sqlite') continue; // the rest only in rebuilt tables
    for (const uk of td.removedUniqueKeys) {
      const cols = m.names(p, uk.columnIds);
      out.push(m.drop('unique', p, cols, undefined, uk.name || uniqueConstraintName(p.name, cols, dialect)));
    }
    for (const cd of td.modifiedColumns) {
      const prev = cd.prev!;
      if (prev.unique && !prev.primaryKey && (!cd.curr!.unique || (dialect === 'mssql' && m.typeChanged(cd, td)))) {
        out.push(m.drop('unique', p, [prev.name], undefined, uniqueConstraintName(p.name, [prev.name], dialect)));
      }
      if (prev.check && (m.checkChanged(cd) || (dialect === 'mssql' && (m.typeChanged(cd, td) || cd.prev!.name !== cd.curr!.name)))) {
        out.push(m.drop('check', p, [prev.name], undefined, checkConstraintName(p.name, prev.name, dialect)));
      }
      // SQL Server: a default constraint blocks ALTER COLUMN; it is added back after
      if (dialect === 'mssql' && prev.defaultValue && (m.defaultChanged(cd) || m.typeChanged(cd, td))) {
        out.push(m.drop('default', p, [prev.name]));
      }
    }
    // SQL Server: a column goes only with its default, CHECK and UNIQUE
    if (dialect === 'mssql') {
      for (const col of td.removedColumns) {
        if (col.defaultValue) out.push(m.drop('default', p, [col.name]));
        if (col.check) out.push(m.drop('check', p, [col.name]));
        if (col.unique && !col.primaryKey) out.push(m.drop('unique', p, [col.name]));
      }
    }
    if (m.pkChanged(td) && m.pkCols(p)) out.push(m.drop('pk', p, []));
  }
  return out;
}

/** 4. New tables, with their indexes (PostgreSQL: their enum types first). */
function createTables(m: MigrationContext): string[] {
  const out: string[] = [];
  if (m.dialect === 'postgresql') out.push(...m.enumTypes(m.diff.addedTables));
  for (const t of m.diff.addedTables) {
    out.push(createTableSql(t, m.dialect, m.opts, undefined, m.allCurr));
    for (const idx of t.indexes ?? []) out.push(m.createIndexSql(t, idx.columnIds, idx.unique, idx.name));
  }
  return out;
}

/** 5. Renamed tables. */
function renameTables(m: MigrationContext): string[] {
  const { dialect, qs, up, tq } = m;
  const out: string[] = [];
  for (const td of m.diff.modifiedTables) {
    if (!td.prevName || !m.altered(td)) continue;
    const c = m.currOf(td);
    const oldT = { name: td.prevName, schema: c?.schema };
    if (m.isMy) out.push(`${kw('RENAME TABLE', up)} ${tq(oldT)} ${kw('TO', up)} ${tq({ name: td.tableName, schema: c?.schema })};`);
    else if (dialect === 'mssql') out.push(`EXEC sp_rename N'${lit(tq(oldT))}', N'${lit(td.tableName)}';`);
    else out.push(`${kw('ALTER TABLE', up)} ${tq(oldT)} ${kw('RENAME TO', up)} ${q(td.tableName, qs)};`);
  }
  return out;
}

/** 6. SQLite: tables rebuilt instead of altered. */
function rebuildTables(m: MigrationContext): string[] {
  const out: string[] = [];
  for (const td of m.diff.modifiedTables) {
    if (m.altered(td)) continue;
    const p = m.prevOf(td), c = m.currOf(td);
    if (p && c) out.push(sqliteRebuild(m, p, c));
  }
  return out;
}

/** 7. New columns (PostgreSQL: their enum types first). */
function addColumns(m: MigrationContext): string[] {
  const { diff, dialect, up, tq } = m;
  const out: string[] = [];
  if (dialect === 'postgresql') {
    out.push(...m.enumTypes(diff.modifiedTables.filter(m.altered).flatMap((td) => {
      const c = m.currOf(td);
      return c ? [{ ...c, columns: td.addedColumns }] : [];
    })));
  }
  for (const td of diff.modifiedTables) {
    const c = m.currOf(td);
    if (!c || !m.altered(td)) continue;
    for (const col of td.addedColumns) {
      const def = columnSql(writtenColumn(col, c, m.allCurr, dialect), dialect, m.opts, undefined, c.name, c).trimStart();
      if (dialect === 'oracle') out.push(`${kw('ALTER TABLE', up)} ${tq(c)} ${kw('ADD', up)} (${def});`);
      else if (dialect === 'mssql') out.push(`${kw('ALTER TABLE', up)} ${tq(c)} ${kw('ADD', up)} ${def};`);
      else out.push(`${kw('ALTER TABLE', up)} ${tq(c)} ${kw('ADD COLUMN', up)} ${def};`);
    }
  }
  return out;
}

/** 8. Columns that go. */
function dropColumns(m: MigrationContext): string[] {
  const out: string[] = [];
  for (const td of m.diff.modifiedTables) {
    const c = m.currOf(td);
    if (!c || !m.altered(td)) continue;
    for (const col of td.removedColumns) out.push(`${kw('ALTER TABLE', m.up)} ${m.tq(c)} ${kw('DROP COLUMN', m.up)} ${q(col.name, m.qs)};`);
  }
  return out;
}

/** 9. Changed columns. */
function modifyColumns(m: MigrationContext): string[] {
  const { qs, up } = m;
  const out: string[] = [];
  // PostgreSQL (first, so later statements use the new names): enum types are named after table and column; renames carry them along
  if (m.dialect === 'postgresql') {
    for (const td of m.diff.modifiedTables) {
      const p = m.prevOf(td), c = m.currOf(td);
      if (!p || !c) continue;
      for (const col of c.columns) {
        const was = p.columns.find((x) => x.id === col.id);
        if (col.type !== 'ENUM' || was?.type !== 'ENUM' || !col.enumValues?.length) continue;
        const from = `${p.name}_${was.name}_enum`, to = `${c.name}_${col.name}_enum`;
        if (from !== to) out.push(`${kw('ALTER TYPE', up)} ${q(from, qs)} ${kw('RENAME TO', up)} ${q(to, qs)};`);
      }
    }
  }
  for (const td of m.diff.modifiedTables) {
    const c = m.currOf(td);
    if (!c || !m.altered(td)) continue;
    for (const cd of td.modifiedColumns) out.push(...alterColumn(m, cd, td, c));
  }
  return out;
}

/** 10. Primary keys that changed, added back. */
function addPrimaryKeys(m: MigrationContext): string[] {
  const out: string[] = [];
  for (const td of m.diff.modifiedTables) {
    const c = m.currOf(td);
    if (!c || !m.altered(td) || !m.pkChanged(td) || !m.pkCols(c)) continue;
    const cols = c.columns.filter((x) => x.primaryKey).map((x) => q(x.name, m.qs));
    out.push(`${kw('ALTER TABLE', m.up)} ${m.tq(c)} ${kw('ADD PRIMARY KEY', m.up)} (${cols.join(', ')});`);
  }
  return out;
}

/** 11. New indexes, unique keys and CHECKs. */
function addKeys(m: MigrationContext): string[] {
  const { dialect, qs, up, tq } = m;
  const out: string[] = [];
  for (const td of m.diff.modifiedTables) {
    const c = m.currOf(td);
    if (!c || !m.altered(td)) continue;
    for (const idx of td.addedIndexes) out.push(m.createIndexSql(c, idx.columnIds, idx.unique, idx.name));
    if (dialect === 'sqlite') continue;
    for (const uk of td.addedUniqueKeys) {
      const cols = m.names(c, uk.columnIds);
      out.push(m.addUnique(c, cols, uk.name));
    }
    for (const cd of td.modifiedColumns) {
      const curr = cd.curr!;
      if (curr.unique && !curr.primaryKey && (!cd.prev!.unique || (dialect === 'mssql' && m.typeChanged(cd, td)))) out.push(m.addUnique(c, [curr.name]));
      if (curr.check && (m.checkChanged(cd) || (dialect === 'mssql' && (m.typeChanged(cd, td) || cd.prev!.name !== curr.name)))) {
        const check = columnCheck(curr, c, dialect, qs);
        if (check && !(dialect === 'mariadb' && check.inline)) out.push(`${kw('ALTER TABLE', up)} ${tq(c)} ${kw('ADD', up)} ${kw('CONSTRAINT', up)} ${q(checkConstraintName(c.name, curr.name), qs)} ${kw('CHECK', up)} (${check.sql});`);
      }
    }
  }
  return out;
}

/** 12. New FK constraints (SQLite: inside CREATE TABLE). */
function addForeignKeys(m: MigrationContext): string[] {
  const { diff, dialect, qs, up, ind } = m;
  const out: string[] = [];
  if (dialect === 'sqlite') return out;
  const fkTables = [...m.allCurr, ...diff.addedTables.filter((t) => !m.allCurr.includes(t))];
  const fkAdd = (t: Table, fk: ForeignKey) => {
    const clause = foreignKeyClause(t, fk, dialect, fkTables, m.opts);
    if (!clause) return;
    const [refs, actions] = clause.body.split(/(?= ON DELETE| on delete)/);
    out.push(
      (clause.note ? `${clause.note}\n` : '') +
      `${kw('ALTER TABLE', up)} ${m.tq(t)}\n${ind}${kw('ADD CONSTRAINT', up)} ${q(clause.name, qs)}\n${ind}${refs}` +
      (actions ? `\n${ind}${actions.trimStart()};` : ';'),
    );
  };
  for (const td of diff.modifiedTables) {
    const c = m.currOf(td);
    if (c) for (const fk of td.addedFKs) fkAdd(c, fk);
  }
  for (const t of diff.addedTables) for (const fk of t.foreignKeys) fkAdd(t, fk);
  return out;
}

/** One changed column: rename, then type, nullability and default as the dialect writes them. */
function alterColumn(m: MigrationContext, cd: ColumnDiff, td: TableDiff, t: Table): string[] {
  const { dialect, qs, up, opts, isMy, allCurr, allPrev } = m;
  const prev = cd.prev!, curr = cd.curr!;
  const out: string[] = [];
  const tableQ = m.tq(t);
  const col = q(curr.name, qs);
  const written = writtenColumn(curr, t, allCurr, dialect);

  if (prev.name !== curr.name) {
    if (dialect === 'mssql') out.push(`EXEC sp_rename N'${lit(`${tableQ}.${q(prev.name, qs)}`)}', N'${lit(curr.name)}', N'COLUMN';`);
    else out.push(`${kw('ALTER TABLE', up)} ${tableQ} ${kw('RENAME COLUMN', up)} ${q(prev.name, qs)} ${kw('TO', up)} ${col};`);
  }

  const typeCh = m.typeChanged(cd, td);
  const nullCh = prev.nullable !== curr.nullable;
  const defCh = m.defaultChanged(cd);
  const onUpdateCh = isMy && (prev.onUpdate ?? '') !== (curr.onUpdate ?? '');
  const enumAdded = dialect === 'postgresql' && curr.type === 'ENUM' && prev.type === 'ENUM'
    ? (curr.enumValues ?? []).filter((v) => !(prev.enumValues ?? []).includes(v)) : [];
  for (const v of enumAdded) {
    out.push(`${kw('ALTER TYPE', up)} ${q(`${t.name}_${curr.name}_enum`, qs)} ${kw('ADD VALUE IF NOT EXISTS', up)} '${lit(v)}';`);
  }
  // MariaDB keeps a column's own CHECK in the column: MODIFY rewrites it
  const mariaCheck = dialect === 'mariadb' && m.checkChanged(cd) && (!curr.check || columnCheck(curr, t, dialect, qs)?.inline !== false);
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
      if (dialect === 'postgresql' && curr.type === 'ENUM' && prev.type !== 'ENUM') out.push(...m.enumTypes([{ ...t, columns: [curr] }]));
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
    const prevType = m.typeOf(prev, m.prevOf(td) ?? t, allPrev.length ? allPrev : [t]);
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
function sqliteRebuild(m: MigrationContext, prev: Table, curr: Table): string {
  const { dialect, qs, up, opts, allCurr } = m;
  const tmp = q(`_new_${curr.name}`, qs);
  const prevCols = new Map(prev.columns.map((c) => [c.id, c]));
  const kept = curr.columns.filter((c) => prevCols.has(c.id));
  return [
    `${kw('BEGIN TRANSACTION', up)};`,
    createTableSql({ ...curr, name: `_new_${curr.name}` }, dialect, opts, undefined, allCurr),
    `${kw('INSERT INTO', up)} ${tmp} (${kept.map((c) => q(c.name, qs)).join(', ')}) ${kw('SELECT', up)} ${kept.map((c) => q(prevCols.get(c.id)!.name, qs)).join(', ')} ${kw('FROM', up)} ${q(prev.name, qs)};`,
    `${kw('DROP TABLE', up)} ${q(prev.name, qs)};`,
    `${kw('ALTER TABLE', up)} ${tmp} ${kw('RENAME TO', up)} ${q(curr.name, qs)};`,
    ...(curr.indexes ?? []).map((idx) => m.createIndexSql(curr, idx.columnIds, idx.unique, idx.name)),
    `${kw('COMMIT', up)};`,
  ].join('\n');
}
