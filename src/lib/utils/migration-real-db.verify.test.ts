/**
 * Writes the scripts scripts/verify-ddl.sh uses to check migration SQL on real
 * databases: per scenario and dialect, `<s>.<d>.v1.sql` (the schema before),
 * `<s>.<d>.mig.sql` (generateMigrationSQL from v1 to v2) and `<s>.<d>.v2.sql`
 * (the schema after, exported fresh). The database built from v1 + migration
 * must have the same catalog as the one built from v2.
 * Skipped unless MIGRATION_VERIFY_OUT names a directory.
 */
import { describe, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Column, ColumnType, Dialect, ERDSchema, ForeignKey, ReferentialAction, Table } from '#lib/types/erd.ts';
import { exportDDL } from './ddl-export';
import { diffSchemas } from './schema-diff';
import { generateMigrationSQL } from './migration-sql';

const OUT = process.env.MIGRATION_VERIFY_OUT;
const DIALECTS: Dialect[] = ['postgresql', 'mysql', 'mariadb', 'mssql', 'oracle', 'sqlite', 'h2'];

let n = 0;
const col = (name: string, type: ColumnType, p: Partial<Column> = {}): Column => ({ id: `c${n++}`, name, type, nullable: true, primaryKey: false, unique: false, autoIncrement: false, ...p });
const pk = (name = 'id') => col(name, 'INT', { primaryKey: true, nullable: false });
const tbl = (name: string, columns: Column[], p: Partial<Table> = {}): Table => ({ id: `t_${name}`, name, columns, foreignKeys: [], uniqueKeys: [], indexes: [], position: { x: 0, y: 0 }, ...p });
const schema = (...tables: Table[]): ERDSchema => ({ version: '1', domains: [], memos: [], createdAt: '', updatedAt: '', tables, schemas: [...new Set(tables.map((t) => t.schema).filter(Boolean))] as string[] });
const c = (t: Table, name: string) => t.columns.find((x) => x.name === name)!;
function fk(child: Table, cols: string[], parent: Table, refs: string[], onDelete: ReferentialAction = 'NO ACTION', onUpdate: ReferentialAction = 'NO ACTION'): ForeignKey {
  const f = { id: `f${n++}`, columnIds: cols.map((x) => c(child, x).id), referencedTableId: parent.id, referencedColumnIds: refs.map((x) => c(parent, x).id), onDelete, onUpdate };
  child.foreignKeys.push(f);
  return f;
}

/** A base everyone starts from: users ← orders ← order_lines, products. */
function base(): ERDSchema {
  const users = tbl('users', [pk(), col('email', 'VARCHAR', { length: 100, nullable: false, unique: true }), col('name', 'VARCHAR', { length: 50 }), col('active', 'BOOLEAN', { nullable: false, defaultValue: 'TRUE' }), col('score', 'INT', { defaultValue: '0' })]);
  const products = tbl('products', [pk(), col('sku', 'VARCHAR', { length: 30, nullable: false }), col('price', 'DECIMAL', { length: 10, scale: 2, nullable: false, defaultValue: '0', check: 'price >= 0' }), col('note', 'VARCHAR', { length: 200 }), col('kind', 'ENUM', { enumValues: ['basic', 'premium'], defaultValue: "'basic'" })]);
  products.uniqueKeys = [{ id: 'uk_sku', name: 'uq_products_sku_price', columnIds: [c(products, 'sku').id, c(products, 'price').id] }];
  products.indexes = [{ id: 'ix_note', name: 'ix_products_note', columnIds: [c(products, 'note').id], unique: false }];
  const orders = tbl('orders', [pk(), col('user_id', 'INT', { nullable: false }), col('placed', 'TIMESTAMP', { defaultValue: 'CURRENT_TIMESTAMP' }), col('status', 'VARCHAR', { length: 20, defaultValue: "'new'" })]);
  fk(orders, ['user_id'], users, ['id'], 'CASCADE');
  const lines = tbl('order_lines', [col('order_id', 'INT', { primaryKey: true, nullable: false }), col('line_no', 'INT', { primaryKey: true, nullable: false }), col('product_id', 'INT'), col('qty', 'INT', { nullable: false, defaultValue: '1' })]);
  fk(lines, ['order_id'], orders, ['id'], 'CASCADE');
  fk(lines, ['product_id'], products, ['id'], 'SET NULL');
  return schema(users, products, orders, lines);
}

const clone = (s: ERDSchema): ERDSchema => structuredClone(s);
const T = (s: ERDSchema, name: string) => s.tables.find((t) => t.name === name)!;

const SCENARIOS: Record<string, (s: ERDSchema) => void> = {
  'add-table': (s) => {
    const t = tbl('reviews', [pk(), col('product_id', 'INT', { nullable: false }), col('body', 'TEXT'), col('stars', 'INT', { check: 'stars between 1 and 5' })]);
    fk(t, ['product_id'], T(s, 'products'), ['id'], 'CASCADE');
    s.tables.push(t);
  },
  'drop-table': (s) => {
    s.tables = s.tables.filter((t) => t.name !== 'order_lines');
  },
  'drop-referenced-table': (s) => {
    s.tables = s.tables.filter((t) => t.name !== 'products');
    const lines = T(s, 'order_lines');
    lines.foreignKeys = lines.foreignKeys.filter((f) => f.referencedTableId !== 't_products');
  },
  'rename-table': (s) => { T(s, 'products').name = 'items'; },
  'add-columns': (s) => {
    T(s, 'users').columns.push(col('nick', 'VARCHAR', { length: 30 }), col('level', 'INT', { nullable: false, defaultValue: '1' }), col('joined', 'DATE', { defaultValue: 'CURRENT_DATE' }),
      col('tier', 'ENUM', { enumValues: ['free', 'pro'] }), col('bio', 'TEXT'), col('rank', 'INT', { check: 'rank > 0' }));
  },
  'drop-columns': (s) => {
    const u = T(s, 'users');
    u.columns = u.columns.filter((x) => x.name !== 'score' && x.name !== 'active');
    const p = T(s, 'products');
    p.columns = p.columns.filter((x) => x.name !== 'note');
    p.indexes = [];
  },
  'rename-column': (s) => { c(T(s, 'users'), 'name').name = 'full_name'; c(T(s, 'orders'), 'user_id').name = 'customer_id'; },
  'change-type': (s) => { c(T(s, 'users'), 'name').length = 120; c(T(s, 'products'), 'note').type = 'TEXT'; c(T(s, 'products'), 'note').length = undefined; c(T(s, 'users'), 'score').type = 'BIGINT'; c(T(s, 'orders'), 'status').type = 'TEXT'; c(T(s, 'orders'), 'status').length = undefined; },
  'change-enum': (s) => { c(T(s, 'products'), 'kind').enumValues = ['basic', 'premium', 'enterprise']; },
  'change-nullable': (s) => { c(T(s, 'users'), 'name').nullable = false; c(T(s, 'orders'), 'status').nullable = false; c(T(s, 'products'), 'sku').nullable = true; },
  'change-default': (s) => {
    c(T(s, 'users'), 'score').defaultValue = '10';
    c(T(s, 'users'), 'active').defaultValue = undefined;
    c(T(s, 'users'), 'name').defaultValue = "'anon'";
    c(T(s, 'orders'), 'status').defaultValue = "'open'";
  },
  'change-unique': (s) => { c(T(s, 'users'), 'email').unique = false; c(T(s, 'users'), 'name').unique = true; },
  'change-keys': (s) => {
    const p = T(s, 'products');
    p.uniqueKeys = [{ id: 'uk2', name: 'uq_products_sku_note', columnIds: [c(p, 'sku').id, c(p, 'note').id] }];
    p.indexes = [{ id: 'ix2', name: 'ix_products_sku', columnIds: [c(p, 'sku').id], unique: false }];
    const u = T(s, 'users');
    u.indexes = [{ id: 'ix3', columnIds: [c(u, 'name').id], unique: false }];
  },
  'change-fks': (s) => {
    const lines = T(s, 'order_lines');
    lines.foreignKeys = lines.foreignKeys.filter((f) => f.referencedTableId !== 't_products');
    fk(lines, ['product_id'], T(s, 'products'), ['id'], 'CASCADE');
    const o = T(s, 'orders');
    o.foreignKeys = [];
  },
  'add-fk': (s) => {
    const p = T(s, 'products');
    p.columns.push(col('owner_id', 'INT'));
    fk(p, ['owner_id'], T(s, 'users'), ['id'], 'SET NULL');
  },
  'change-pk': (s) => {
    const p = T(s, 'products');
    c(p, 'sku').primaryKey = true;
    c(p, 'sku').nullable = false;
    c(p, 'id').primaryKey = false;
    T(s, 'order_lines').foreignKeys = T(s, 'order_lines').foreignKeys.filter((f) => f.referencedTableId !== 't_products');
  },
  'change-check': (s) => { c(T(s, 'products'), 'price').check = 'price > 0'; c(T(s, 'users'), 'score').check = 'score >= 0'; },
  'combined': (s) => {
    SCENARIOS['rename-table'](s);
    SCENARIOS['add-columns'](s);
    SCENARIOS['change-default'](s);
    SCENARIOS['rename-column'](s);
  },
};

describe.skipIf(!OUT)('migration SQL for real-database verification', () => it('writes v1 / migration / v2 per scenario and dialect', () => {
  const out = OUT!;
  mkdirSync(out, { recursive: true });
  for (const [name, mutate] of Object.entries(SCENARIOS)) {
    const v1 = base();
    const v2 = clone(v1);
    mutate(v2);
    const diff = diffSchemas(v1, v2);
    for (const d of DIALECTS) {
      writeFileSync(`${out}/${name}.${d}.v1.sql`, exportDDL(v1, d));
      writeFileSync(`${out}/${name}.${d}.mig.sql`, generateMigrationSQL(diff, d, undefined, v2.tables));
      writeFileSync(`${out}/${name}.${d}.v2.sql`, exportDDL(v2, d));
    }
  }
}));
