import { describe, expect, it } from 'vitest';
import type { Dialect, Table } from '$lib/types/erd';
import { importDDL } from './ddl-import';
import * as D from './ddl-import-real-dumps.fixtures';

async function load(sql: string, dialect: Dialect) {
  const r = await importDDL(sql, dialect);
  const table = (name: string) => {
    const t = r.tables.find((x) => x.name === name);
    if (!t) throw new Error(`table ${name} missing; got ${r.tables.map((x) => x.name).join(', ')}`);
    return t;
  };
  return { ...r, table };
}
const col = (t: Table, name: string) => {
  const c = t.columns.find((x) => x.name === name);
  if (!c) throw new Error(`column ${t.name}.${name} missing`);
  return c;
};
const pk = (t: Table) => t.columns.filter((c) => c.primaryKey).map((c) => c.name);
const names = (t: Table, ids: string[]) => ids.map((id) => t.columns.find((c) => c.id === id)?.name);
function fk(tables: Table[], from: Table, cols: string[]) {
  const f = from.foreignKeys.find((x) => names(from, x.columnIds).join() === cols.join());
  if (!f) throw new Error(`FK ${from.name}(${cols}) missing`);
  const to = tables.find((t) => t.id === f.referencedTableId)!;
  return { to: to.name, toCols: names(to, f.referencedColumnIds), onDelete: f.onDelete, onUpdate: f.onUpdate };
}
const index = (t: Table, name: string) => {
  const i = t.indexes.find((x) => x.name === name);
  if (!i) throw new Error(`index ${t.name}.${name} missing; got ${t.indexes.map((x) => x.name).join(', ')}`);
  return { cols: names(t, i.columnIds), unique: i.unique };
};

describe('real dumps — mysqldump', () => {
  it('reads tables, keys, indexes and checks', async () => {
    const r = await load(D.MYSQLDUMP, 'mysql');
    expect(r.errors).toEqual([]);
    expect(r.tables.map((t) => t.name)).toEqual(['users', 'orders', 'order_items', 'shipments']);
    const users = r.table('users');
    expect(users.comment).toBe('회원');
    expect(pk(users)).toEqual(['id']);
    expect(col(users, 'id').autoIncrement).toBe(true);
    expect(col(users, 'email').unique).toBe(true);
    expect(col(users, 'email').comment).toBe('로그인 이메일');
    expect(col(users, 'status').enumValues).toEqual(['active', 'pending', 'banned']);
    expect(col(users, 'balance')).toMatchObject({ type: 'DECIMAL', length: 12, scale: 2 });
    expect(index(users, 'idx_users_status_created')).toEqual({ cols: ['status', 'created_at'], unique: false });
    const orders = r.table('orders');
    expect(fk(r.tables, orders, ['user_id'])).toEqual({ to: 'users', toCols: ['id'], onDelete: 'CASCADE', onUpdate: 'CASCADE' });
    expect(col(orders, 'total').check).toMatch(/total`?\s*>=\s*0/);
    expect(index(orders, 'fk_orders_user').cols).toEqual(['user_id']);
    expect(pk(r.table('order_items'))).toEqual(['order_id', 'line_no']);
    expect(fk(r.tables, r.table('shipments'), ['order_id', 'line_no'])).toMatchObject({ to: 'order_items', toCols: ['order_id', 'line_no'], onDelete: 'SET NULL' });
  });

  it('MariaDB: plain KEY becomes an index; FULLTEXT is skipped', async () => {
    const r = await load(D.MARIADB, 'mariadb');
    expect(r.errors).toEqual([]);
    const posts = r.table('posts');
    expect(index(posts, 'author_id').cols).toEqual(['author_id']);
    expect(posts.indexes.map((i) => i.name)).not.toContain('ft_title');
    expect(col(posts, 'uuid').type).toBe('UUID');
  });
});

describe('real dumps — pg_dump', () => {
  it('applies primary keys, uniques, identity, enums and FKs added after the tables', async () => {
    const r = await load(D.PGDUMP, 'postgresql');
    expect(r.errors).toEqual([]);
    expect(r.tables.map((t) => t.name)).toEqual(['customers', 'orders', 'order_lines']);
    const customers = r.table('customers');
    expect(customers.schema).toBe('app');
    expect(customers.comment).toBe('고객');
    expect(pk(customers)).toEqual(['id']);
    expect(col(customers, 'id').autoIncrement).toBe(true); // nextval default
    expect(col(customers, 'email').unique).toBe(true);
    expect(col(customers, 'email').comment).toBe('이메일 주소');
    const orders = r.table('orders');
    expect(pk(orders)).toEqual(['id']);
    expect(col(orders, 'id').autoIncrement).toBe(true); // ADD GENERATED ... AS IDENTITY
    expect(col(orders, 'status').enumValues).toEqual(['new', 'paid', 'shipped']);
    expect(col(orders, 'amount').check).toMatch(/amount\s*>=/);
    expect(fk(r.tables, orders, ['customer_id'])).toMatchObject({ to: 'customers', toCols: ['id'], onDelete: 'RESTRICT' });
    expect(index(orders, 'idx_orders_customer').cols).toEqual(['customer_id']);
    const lines = r.table('order_lines');
    expect(pk(lines)).toEqual(['order_id', 'line_no']);
    expect(col(lines, 'product_code')).toMatchObject({ type: 'CHAR', length: 8 });
    expect(index(lines, 'uq_lines_product')).toEqual({ cols: ['order_id', 'product_code'], unique: true });
    expect(fk(r.tables, lines, ['order_id'])).toMatchObject({ to: 'orders', onDelete: 'CASCADE' });
  });
});

describe('real dumps — SSMS', () => {
  it('reads WITH CHECK FKs across schemas, bracketed types, ALTER defaults/checks and extended properties', async () => {
    const r = await load(D.MSSQL, 'mssql');
    expect(r.errors).toEqual([]);
    const customers = r.table('Customers');
    expect(customers.comment).toBe('고객 테이블');
    expect(col(customers, 'Email').comment).toBe('이메일');
    expect(col(customers, 'Email').unique).toBe(true);
    expect(col(customers, 'CustomerID')).toMatchObject({ primaryKey: true, autoIncrement: true });
    expect(col(customers, 'Credit').type).toBe('MONEY');
    expect(col(customers, 'CreatedAt')).toMatchObject({ type: 'DATETIME', length: 7, defaultValue: 'sysutcdatetime()' });
    expect(col(customers, 'RowGuid').defaultValue).toBe('newid()');
    expect(col(customers, 'IsActive').defaultValue).toBe('1');
    const orders = r.table('Orders');
    expect(orders.schema).toBe('sales');
    expect(col(orders, 'PlacedAt')).toMatchObject({ type: 'DATETIMEOFFSET', length: 3 });
    expect(col(orders, 'Total').check).toMatch(/Total\]?\s*>=/);
    expect(fk(r.tables, orders, ['CustomerID'])).toMatchObject({ to: 'Customers', toCols: ['CustomerID'], onDelete: 'CASCADE' });
    expect(index(orders, 'IX_Orders_PlacedAt').cols).toEqual(['PlacedAt']);
  });
});

describe('real dumps — Oracle SQL Developer', () => {
  it('reads BYTE lengths, identity options, USING INDEX clauses and ALTER constraints', async () => {
    const r = await load(D.ORACLE, 'oracle');
    expect(r.errors).toEqual([]);
    const dept = r.table('DEPARTMENTS');
    expect(dept.schema).toBe('HR');
    expect(dept.comment).toBe('부서');
    expect(pk(dept)).toEqual(['DEPARTMENT_ID']);
    expect(col(dept, 'DEPARTMENT_NAME')).toMatchObject({ type: 'VARCHAR', length: 30, nullable: false, comment: '부서명' });
    const emp = r.table('EMPLOYEES');
    expect(pk(emp)).toEqual(['EMPLOYEE_ID']);
    expect(col(emp, 'EMPLOYEE_ID').autoIncrement).toBe(true);
    expect(col(emp, 'EMAIL')).toMatchObject({ unique: true, nullable: false });
    expect(col(emp, 'HIRE_DATE').defaultValue).toBe('SYSDATE');
    expect(col(emp, 'SALARY').check).toMatch(/salary\s*>\s*0/i);
    expect(col(emp, 'BIO').type).toBe('TEXT');
    expect(fk(r.tables, emp, ['DEPARTMENT_ID'])).toMatchObject({ to: 'DEPARTMENTS', toCols: ['DEPARTMENT_ID'] });
    expect(fk(r.tables, dept, ['MANAGER_ID'])).toMatchObject({ to: 'EMPLOYEES', toCols: ['EMPLOYEE_ID'], onDelete: 'SET NULL' });
    expect(index(emp, 'EMP_NAME_IX').cols).toEqual(['FIRST_NAME']);
  });
});

describe('real dumps — SQLite', () => {
  it('reads DB Browser style tables, column checks and indexes', async () => {
    const r = await load(D.SQLITE, 'sqlite');
    expect(r.errors).toEqual([]);
    expect(r.tables.map((t) => t.name)).toEqual(['artists', 'albums', 'tracks']);
    const artists = r.table('artists');
    expect(pk(artists)).toEqual(['ArtistId']);
    expect(col(artists, 'ArtistId').autoIncrement).toBe(true);
    const albums = r.table('albums');
    expect(col(albums, 'AlbumId')).toMatchObject({ primaryKey: true, autoIncrement: true });
    expect(col(albums, 'Rating').check).toMatch(/Rating BETWEEN 1 AND 5/);
    expect(fk(r.tables, albums, ['ArtistId'])).toMatchObject({ to: 'artists', toCols: ['ArtistId'], onDelete: 'CASCADE' });
    expect(index(albums, 'ux_albums_title')).toEqual({ cols: ['ArtistId', 'Title'], unique: true });
    const tracks = r.table('tracks');
    expect(fk(r.tables, tracks, ['AlbumId'])).toMatchObject({ to: 'albums', onDelete: 'SET NULL', onUpdate: 'NO ACTION' });
    expect(col(tracks, 'Name').unique).toBe(true);
  });
});

describe('real dumps — H2 SCRIPT', () => {
  it('reads CACHED tables and schema-qualified constraint names', async () => {
    const r = await load(D.H2, 'h2');
    expect(r.errors).toEqual([]);
    const account = r.table('ACCOUNT');
    expect(pk(account)).toEqual(['ID']);
    expect(col(account, 'ID').autoIncrement).toBe(true);
    expect(col(account, 'USERNAME')).toMatchObject({ type: 'VARCHAR', length: 50, unique: true });
    const role = r.table('ROLE');
    expect(pk(role)).toEqual(['ID']);
    expect(fk(r.tables, role, ['ACCOUNT_ID'])).toMatchObject({ to: 'ACCOUNT', toCols: ['ID'], onDelete: 'CASCADE' });
  });
});
