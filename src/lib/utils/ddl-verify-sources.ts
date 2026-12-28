/**
 * Schemas the real-database checks (scripts/verify-ddl.sh) run through every
 * dialect: a synthetic one (every type, defaults, composite keys, all FK
 * actions, reserved names, a named schema) and the real-dump fixtures
 * re-imported. Test support only.
 */
import type { Column, ColumnType, ERDSchema, ReferentialAction, Table } from '#lib/types/erd.ts';
import { COLUMN_TYPES } from '#lib/types/erd.ts';
import { importDDL } from './ddl-import';
import * as F from './ddl-import-real-dumps.fixtures';

let n = 0;
const col = (name: string, type: ColumnType, p: Partial<Column> = {}): Column => ({ id: `c${n++}`, name, type, nullable: true, primaryKey: false, unique: false, autoIncrement: false, ...p });
const tbl = (id: string, name: string, columns: Column[], p: Partial<Table> = {}): Table => ({ id, name, columns, foreignKeys: [], uniqueKeys: [], indexes: [], position: { x: 0, y: 0 }, ...p });

export function synthetic(): ERDSchema {
  const len: Partial<Record<ColumnType, Partial<Column>>> = {
    VARCHAR: { length: 100 }, CHAR: { length: 2 }, NVARCHAR: { length: 50 }, NCHAR: { length: 3 }, DECIMAL: { length: 12, scale: 2 }, NUMERIC: { length: 8, scale: 3 },
    BINARY: { length: 16 }, VARBINARY: { length: 64 }, ENUM: { enumValues: ['draft', "it's", 'done'] }, TIME: { length: 3 }, DATETIME: { length: 3 }, BIT: {},
  };
  const allTypes = tbl('all', 'all_types', [col('id', 'BIGINT', { primaryKey: true, nullable: false, autoIncrement: true }), ...COLUMN_TYPES.map((t) => col(`c_${t.toLowerCase()}`, t, len[t] ?? {}))], { comment: "every type — it's here" });
  const defaults = tbl('def', 'defaults', [
    col('id', 'INT', { primaryKey: true, nullable: false, autoIncrement: true }),
    col('n', 'INT', { nullable: false, defaultValue: '0' }),
    col('s', 'VARCHAR', { length: 20, defaultValue: "'new'" }),
    col('s2', 'VARCHAR', { length: 20, defaultValue: "'it''s'" }),
    col('b', 'BOOLEAN', { nullable: false, defaultValue: 'TRUE' }),
    col('b2', 'BOOLEAN', { defaultValue: 'FALSE' }),
    col('created', 'TIMESTAMP', { nullable: false, defaultValue: 'CURRENT_TIMESTAMP' }),
    col('updated', 'DATETIME', { length: 3, defaultValue: 'CURRENT_TIMESTAMP(3)', onUpdate: 'CURRENT_TIMESTAMP(3)' }),
    col('d', 'DATE', { defaultValue: 'CURRENT_DATE' }),
    col('dec', 'DECIMAL', { length: 10, scale: 2, defaultValue: '1.50' }),
    col('neg', 'INT', { defaultValue: '-1' }),
    col('st', 'ENUM', { enumValues: ['a', 'b'], defaultValue: "'a'" }),
    col('chk', 'INT', { check: 'chk >= 0' }),
    col('body', 'NVARCHAR', { length: 'MAX' }),
    col('raw', 'VARBINARY', { length: 'MAX' }),
  ]);
  const p = tbl('p', 'parents', [col('id', 'INT', { primaryKey: true, nullable: false }), col('tenant', 'INT', { primaryKey: true, nullable: false }), col('code', 'VARCHAR', { length: 30, unique: true }), col('name', 'VARCHAR', { length: 50 })], {
    uniqueKeys: [{ id: 'uk', name: 'uq_parents_tenant_name', columnIds: [] }], indexes: [{ id: 'ix', name: 'ix_parents_name', columnIds: [], unique: false }], comment: 'composite PK',
  });
  p.uniqueKeys![0].columnIds = [p.columns[1].id, p.columns[3].id];
  p.indexes![0].columnIds = [p.columns[3].id];
  const actions: ReferentialAction[] = ['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION'];
  const c = tbl('c', 'children', [col('id', 'INT', { primaryKey: true, nullable: false, autoIncrement: true }), col('pid', 'INT'), col('ptenant', 'INT'), col('parent_child', 'INT', { comment: "self ref — child's parent" })]);
  c.foreignKeys = actions.map((a, i) => ({ id: `fk${i}`, columnIds: [c.columns[1].id, c.columns[2].id], referencedTableId: 'p', referencedColumnIds: [p.columns[0].id, p.columns[1].id], onDelete: a, onUpdate: actions[(i + 1) % 4] })).slice(0, 1);
  c.foreignKeys.push({ id: 'self', columnIds: [c.columns[3].id], referencedTableId: 'c', referencedColumnIds: [c.columns[0].id], onDelete: 'NO ACTION', onUpdate: 'NO ACTION', name: 'ref_children_parent' });
  const fkTables = actions.flatMap((d) => actions.map((u) => {
    const t = tbl(`fk_${d}_${u}`.replace(/ /g, '_'), `fk_${d}_${u}`.replace(/ /g, '_').toLowerCase(), [col('id', 'INT', { primaryKey: true, nullable: false }), col('pid', 'INT'), col('ptenant', 'INT')]);
    t.foreignKeys = [{ id: t.id + 'f', columnIds: [t.columns[1].id, t.columns[2].id], referencedTableId: 'p', referencedColumnIds: [p.columns[0].id, p.columns[1].id], onDelete: d, onUpdate: u }];
    return t;
  }));
  const reserved = tbl('r', 'order', [col('user', 'INT', { primaryKey: true, nullable: false }), col('select', 'VARCHAR', { length: 10 }), col('group', 'INT'), col('Mixed Case', 'INT'), col('desc', 'TEXT')]);
  const ns = tbl('ns', 'invoices', [col('id', 'INT', { primaryKey: true, nullable: false }), col('order_user', 'INT')], { schema: 'sales' });
  ns.foreignKeys = [{ id: 'nsf', columnIds: [ns.columns[1].id], referencedTableId: 'r', referencedColumnIds: [reserved.columns[0].id], onDelete: 'CASCADE', onUpdate: 'NO ACTION' }];
  // MySQL / MariaDB UNSIGNED, with an FK between unsigned columns (MySQL wants the same sign on both)
  const uns = tbl('uns', 'counters', [
    col('id', 'BIGINT', { primaryKey: true, nullable: false, autoIncrement: true, unsigned: true }),
    col('ti', 'TINYINT', { unsigned: true }), col('si', 'SMALLINT', { unsigned: true }), col('mi', 'MEDIUMINT', { unsigned: true }),
    col('i', 'INT', { unsigned: true, nullable: false, defaultValue: '0' }), col('amount', 'DECIMAL', { length: 10, scale: 2, unsigned: true }),
    col('parent_id', 'BIGINT', { unsigned: true }),
  ]);
  uns.foreignKeys = [{ id: 'unsf', columnIds: [uns.columns[6].id], referencedTableId: 'uns', referencedColumnIds: [uns.columns[0].id], onDelete: 'SET NULL', onUpdate: 'NO ACTION' }];
  // unnamed constraints whose default names pass MySQL's 64 and PostgreSQL's 63: shortened with a hash,
  // and the two FKs share their first 60 characters
  const lng = tbl('lng', 'customer_purchase_order_line_items_archive', [
    col('id', 'INT', { primaryKey: true, nullable: false }),
    col('author_user_identifier_column_one', 'INT'), col('author_user_identifier_column_two', 'INT'),
    col('reference_code_for_external_system', 'VARCHAR', { length: 20 }),
  ]);
  lng.foreignKeys = [1, 2].map((i) => ({ id: `lngf${i}`, columnIds: [lng.columns[i].id], referencedTableId: 'def', referencedColumnIds: [defaults.columns[0].id], onDelete: 'NO ACTION' as const, onUpdate: 'NO ACTION' as const }));
  lng.uniqueKeys = [{ id: 'lngu', columnIds: [lng.columns[1].id, lng.columns[3].id] }];
  lng.indexes = [{ id: 'lngi', columnIds: [lng.columns[3].id, lng.columns[2].id], unique: false }];
  return { version: '1', domains: [], memos: [], createdAt: '', updatedAt: '', schemas: ['sales'], tables: [allTypes, defaults, p, c, ...fkTables, reserved, ns, uns, lng] };
}


/** Every source by name. */
export async function verifySources(): Promise<[string, ERDSchema][]> {
  const sources: [string, ERDSchema][] = [['synthetic', synthetic()]];
  // the fixture's SET NULL on NOT NULL columns is refused by every database: not what is under test
  for (const [name, sql, d] of [['mysqldump', F.MYSQLDUMP.replace(/(CREATE TABLE `shipments`[\s\S]*?`order_id` bigint unsigned) NOT NULL(,\n  `line_no` smallint) NOT NULL/, '$1$2'), 'mysql'], ['pgdump', F.PGDUMP, 'postgresql'], ['mssql', F.MSSQL, 'mssql'], ['oracle', F.ORACLE, 'oracle'], ['sqlite', F.SQLITE, 'sqlite'], ['h2', F.H2, 'h2'], ['mariadb', F.MARIADB, 'mariadb']] as const) {
    const r = await importDDL(sql, d);
    sources.push([`dump-${name}`, { version: '1', domains: [], memos: [], createdAt: '', updatedAt: '', tables: r.tables, schemas: [...new Set(r.tables.map((t) => t.schema).filter(Boolean))] as string[] }]);
  }
  return sources;
}
