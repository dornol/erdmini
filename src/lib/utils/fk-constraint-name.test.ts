import { describe, it, expect } from 'vitest';
import type { ERDSchema, Table } from '#lib/types/erd.ts';
import { importDDL, extractFkConstraintNames } from './ddl-import';
import { exportDDL } from './ddl-export';
import { diffSchemas } from './schema-diff';
import { generateMigrationSQL } from './migration-sql';
import { exportPrisma } from './prisma-export';
import { importPrisma } from './prisma-import';
import { exportDrizzle } from './drizzle-export';
import { exportDBML } from './dbml-export';
import { importDBML } from './dbml-import';
import { addForeignKey, updateForeignKey } from '#lib/server/mcp/schema-ops.ts';

const fkOf = (tables: Table[], name: string) => tables.find((t) => t.name === name)!.foreignKeys[0];

function schema(fkName?: string): ERDSchema {
  const users: Table = { id: 'u', name: 'users', columns: [{ id: 'u1', name: 'id', type: 'INT', nullable: false, primaryKey: true, unique: false, autoIncrement: false }], foreignKeys: [], uniqueKeys: [], indexes: [], position: { x: 0, y: 0 } };
  const posts: Table = {
    id: 'p', name: 'posts', position: { x: 0, y: 0 }, uniqueKeys: [], indexes: [],
    columns: [
      { id: 'p1', name: 'id', type: 'INT', nullable: false, primaryKey: true, unique: false, autoIncrement: false },
      { id: 'p2', name: 'author_id', type: 'INT', nullable: false, primaryKey: false, unique: false, autoIncrement: false },
    ],
    foreignKeys: [{ id: 'f', columnIds: ['p2'], referencedTableId: 'u', referencedColumnIds: ['u1'], onDelete: 'CASCADE', onUpdate: 'NO ACTION', ...(fkName ? { name: fkName } : {}) }],
  };
  return { version: '1', tables: [users, posts], domains: [], memos: [], createdAt: '', updatedAt: '' };
}

describe('FK constraint names — DDL import', () => {
  it('finds names in CREATE TABLE bodies and ALTER TABLE, with any quoting', () => {
    const names = extractFkConstraintNames(`
      CREATE TABLE "app"."posts" (id int, author_id int, CONSTRAINT "posts_author" FOREIGN KEY (author_id) REFERENCES "app"."users" (id));
      ALTER TABLE ONLY public.comments ADD CONSTRAINT comments_post_ref FOREIGN KEY (post_id, tenant) REFERENCES public.posts(id, tenant);
      ALTER TABLE [dbo].[likes] WITH CHECK ADD CONSTRAINT [likes_user] FOREIGN KEY([user_id]) REFERENCES [dbo].[users] ([id]);
    `);
    expect(names).toEqual([
      { table: 'posts', columns: ['author_id'], refTable: 'users', name: 'posts_author' },
      { table: 'comments', columns: ['post_id', 'tenant'], refTable: 'posts', name: 'comments_post_ref' },
      { table: 'likes', columns: ['user_id'], refTable: 'users', name: 'likes_user' },
    ]);
  });

  it.each(['postgresql', 'mysql', 'mssql', 'oracle', 'sqlite', 'h2', 'mariadb'] as const)('%s: keeps a chosen name through export and import', async (d) => {
    const r = await importDDL(exportDDL(schema('posts_written_by'), d), d);
    expect(r.errors).toEqual([]);
    expect(fkOf(r.tables, 'posts').name).toBe('posts_written_by');
  });

  it.each(['postgresql', 'mysql', 'mssql', 'oracle', 'sqlite', 'h2', 'mariadb'] as const)('%s: the default name is not kept', async (d) => {
    const r = await importDDL(exportDDL(schema(), d), d);
    expect(fkOf(r.tables, 'posts').name).toBeUndefined();
  });

  it('reads a schema-qualified name (H2 SCRIPT)', async () => {
    const r = await importDDL(`CREATE MEMORY TABLE "PUBLIC"."users"("id" INTEGER NOT NULL, CONSTRAINT "PUBLIC"."PK_U" PRIMARY KEY("id"));
CREATE MEMORY TABLE "PUBLIC"."posts"("id" INTEGER NOT NULL, "author_id" INTEGER);
ALTER TABLE "PUBLIC"."posts" ADD CONSTRAINT "PUBLIC"."posts_written_by" FOREIGN KEY("author_id") REFERENCES "PUBLIC"."users"("id") ON DELETE CASCADE NOCHECK;`, 'h2');
    expect(fkOf(r.tables, 'posts').name).toBe('posts_written_by');
  });

  it('drops names the database made up', async () => {
    for (const [sql, d] of [
      ['CREATE TABLE users (id int PRIMARY KEY); CREATE TABLE posts (id int, author_id int, CONSTRAINT posts_ibfk_1 FOREIGN KEY (author_id) REFERENCES users (id));', 'mysql'],
      ['CREATE TABLE users (id int PRIMARY KEY); CREATE TABLE posts (id int, author_id int); ALTER TABLE ONLY posts ADD CONSTRAINT posts_author_id_fkey FOREIGN KEY (author_id) REFERENCES users(id);', 'postgresql'],
      ['CREATE TABLE users (id int PRIMARY KEY); CREATE TABLE posts (id int, author_id int); ALTER TABLE posts ADD CONSTRAINT FK__posts__author_id__3B75D760 FOREIGN KEY (author_id) REFERENCES users (id);', 'mssql'],
      ['CREATE TABLE users (id NUMBER PRIMARY KEY); CREATE TABLE posts (id NUMBER, author_id NUMBER, CONSTRAINT SYS_C008123 FOREIGN KEY (author_id) REFERENCES users (id));', 'oracle'],
    ] as const) {
      const r = await importDDL(sql, d);
      expect(fkOf(r.tables, 'posts').name, d).toBeUndefined();
    }
  });
});

describe('FK constraint names — export and migration', () => {
  it('DDL export writes the name', () => {
    expect(exportDDL(schema('posts_written_by'), 'postgresql')).toContain('ADD CONSTRAINT "posts_written_by"\n  FOREIGN KEY');
    expect(exportDDL(schema(), 'postgresql')).toContain('ADD CONSTRAINT "fk_posts_author_id"\n  FOREIGN KEY');
  });

  it('a rename drops the old constraint and adds the new one', () => {
    const next = schema('posts_written_by');
    const sql = generateMigrationSQL(diffSchemas(schema(), next), 'h2', undefined, next.tables);
    expect(sql).toContain('DROP CONSTRAINT "fk_posts_author_id"');
    expect(sql).toContain('ADD CONSTRAINT "posts_written_by"');
  });

  it('dropping a named FK drops it by its name', () => {
    const next = schema();
    next.tables[1].foreignKeys = [];
    // H2 drops by name; the other databases look the constraint up by its columns
    const sql = generateMigrationSQL(diffSchemas(schema('posts_written_by'), next), 'h2', undefined, next.tables);
    expect(sql).toContain('DROP CONSTRAINT "posts_written_by"');
    expect(sql).not.toContain('fk_posts_author_id');
  });
});

describe('FK constraint names — ORM formats', () => {
  it('Prisma: @relation(map:) both ways', () => {
    const prisma = exportPrisma(schema('posts_written_by'));
    expect(prisma).toContain('map: "posts_written_by"');
    expect(fkOf(importPrisma(prisma).tables, 'posts').name).toBe('posts_written_by');
    // Prisma refuses named foreign keys on SQLite
    expect(exportPrisma(schema('posts_written_by'), { provider: 'sqlite' })).not.toContain('map:');
  });

  it('Drizzle: a named self FK refers to its own columns through t', () => {
    const s = schema();
    const posts = s.tables[1];
    posts.columns.push({ id: 'p3', name: 'parent_id', type: 'INT', nullable: true, primaryKey: false, unique: false, autoIncrement: false });
    posts.foreignKeys.push({ id: 'g', columnIds: ['p3'], referencedTableId: 'p', referencedColumnIds: ['p1'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION', name: 'posts_parent' });
    expect(exportDrizzle(s, { dialect: 'postgresql' })).toContain(`foreignKey({ name: 'posts_parent', columns: [t.parent_id], foreignColumns: [t.id] })`);
  });

  it('Drizzle: a named FK goes to foreignKey({ name })', () => {
    const ts = exportDrizzle(schema('posts_written_by'), { dialect: 'postgresql' });
    expect(ts).toContain(`foreignKey({ name: 'posts_written_by', columns: [t.author_id], foreignColumns: [users.id] }).onDelete('cascade')`);
    expect(ts).not.toContain('.references(');
    expect(exportDrizzle(schema(), { dialect: 'postgresql' })).toContain('.references(');
  });

  it('DBML: Ref <name>: both ways, quoted when needed', () => {
    const dbml = exportDBML(schema('posts written by'));
    expect(dbml).toContain('Ref "posts written by": posts.author_id > users.id');
    expect(fkOf(importDBML(dbml).tables, 'posts').name).toBe('posts written by');
    expect(fkOf(importDBML(exportDBML(schema('posts_by'))).tables, 'posts').name).toBe('posts_by');
  });
});

describe('FK constraint names — MCP ops', () => {
  it('add_foreign_key takes a name; update_foreign_key changes or clears it', () => {
    const s = schema();
    s.tables[1].foreignKeys = [];
    const added = addForeignKey(s, 'p', { columnIds: ['p2'], referencedTableId: 'u', referencedColumnIds: ['u1'], name: ' posts_by ' })!;
    expect(fkOf(added.schema.tables, 'posts').name).toBe('posts_by');
    const renamed = updateForeignKey(added.schema, 'p', added.fkId, { name: 'posts_author' })!;
    expect(fkOf(renamed.tables, 'posts').name).toBe('posts_author');
    const cleared = updateForeignKey(renamed, 'p', added.fkId, { name: '' })!;
    expect('name' in fkOf(cleared.tables, 'posts')).toBe(false);
  });
});

describe('FK constraint names — lint', () => {
  it('duplicate-fk-name: the same name twice in one schema, named or by default', async () => {
    const { lintSchema } = await import('./schema-lint');
    const s = schema('fk_shared');
    const comments: Table = { id: 'c', name: 'comments', position: { x: 0, y: 0 }, uniqueKeys: [], indexes: [],
      columns: [{ id: 'c1', name: 'id', type: 'INT', nullable: false, primaryKey: true, unique: false, autoIncrement: false }, { id: 'c2', name: 'user_id', type: 'INT', nullable: true, primaryKey: false, unique: false, autoIncrement: false }],
      foreignKeys: [{ id: 'g', columnIds: ['c2'], referencedTableId: 'u', referencedColumnIds: ['u1'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION', name: 'FK_SHARED' }] };
    s.tables.push(comments);
    const dup = (x: ERDSchema) => lintSchema(x).filter((i) => i.ruleId === 'duplicate-fk-name');
    expect(dup(s).map((i) => i.message)).toEqual(['fk_shared: posts, comments', 'FK_SHARED: posts, comments']);
    // another schema is another namespace
    comments.schema = 'other';
    expect(dup(s)).toEqual([]);
    // a name that is some other FK's default name
    comments.schema = undefined;
    comments.foreignKeys[0].name = 'fk_posts_author_id';
    expect(dup(schema()).length).toBe(0);
    const s2 = schema();
    s2.tables.push(comments);
    expect(dup(s2).map((i) => i.message)).toEqual(['fk_posts_author_id: posts, comments', 'fk_posts_author_id: posts, comments']);
  });
});
