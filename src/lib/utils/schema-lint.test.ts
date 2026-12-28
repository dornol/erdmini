import { describe, it, expect, beforeEach } from 'vitest';
import { lintSchema, matchesNamingConvention, splitNameToWords } from './schema-lint';
import type { EffectiveNamingRules } from '#lib/types/naming-rules.ts';
import type { Dialect as ERDSchemaDialect } from '#lib/types/erd.ts';
import { makeColumn, makeTable, makeSchema, resetIdCounter } from './test-helpers';

beforeEach(() => resetIdCounter());

describe('lintSchema', () => {
  it('returns empty array for valid schema', () => {
    const t = makeTable({
      name: 'users',
      columns: [
        makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        makeColumn({ name: 'name', type: 'VARCHAR' }),
      ],
    });
    const issues = lintSchema(makeSchema([t]));
    expect(issues).toHaveLength(0);
  });

  describe('no-pk', () => {
    it('warns when table has no primary key', () => {
      const t = makeTable({
        name: 'logs',
        columns: [
          makeColumn({ name: 'msg', type: 'TEXT' }),
        ],
      });
      const issues = lintSchema(makeSchema([t]));
      const noPk = issues.filter((i) => i.ruleId === 'no-pk');
      expect(noPk).toHaveLength(1);
      expect(noPk[0].severity).toBe('warning');
      expect(noPk[0].tableId).toBe(t.id);
    });

    it('does not warn when table has a primary key', () => {
      const t = makeTable({
        name: 'users',
        columns: [
          makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        ],
      });
      const issues = lintSchema(makeSchema([t]));
      expect(issues.filter((i) => i.ruleId === 'no-pk')).toHaveLength(0);
    });
  });

  describe('fk-target-missing', () => {
    it('errors when FK references non-existent table', () => {
      const t = makeTable({
        name: 'orders',
        columns: [
          makeColumn({ id: 'c1', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'c2', name: 'user_id', type: 'INT', nullable: false }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['c2'],
          referencedTableId: 'nonexistent',
          referencedColumnIds: ['x'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([t]));
      const fkMissing = issues.filter((i) => i.ruleId === 'fk-target-missing');
      expect(fkMissing).toHaveLength(1);
      expect(fkMissing[0].severity).toBe('error');
    });

    it('errors when FK references non-existent column', () => {
      const users = makeTable({
        id: 'users_id',
        name: 'users',
        columns: [
          makeColumn({ id: 'u_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        ],
      });
      const orders = makeTable({
        name: 'orders',
        columns: [
          makeColumn({ id: 'o_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'o_uid', name: 'user_id', type: 'INT', nullable: false }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['o_uid'],
          referencedTableId: 'users_id',
          referencedColumnIds: ['nonexistent_col'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([users, orders]));
      const fkMissing = issues.filter((i) => i.ruleId === 'fk-target-missing');
      expect(fkMissing).toHaveLength(1);
    });
  });

  describe('set-null-not-nullable', () => {
    it('warns when SET NULL on NOT NULL column (onDelete)', () => {
      const users = makeTable({
        id: 'users_id',
        name: 'users',
        columns: [
          makeColumn({ id: 'u_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        ],
      });
      const orders = makeTable({
        name: 'orders',
        columns: [
          makeColumn({ id: 'o_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'o_uid', name: 'user_id', type: 'INT', nullable: false }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['o_uid'],
          referencedTableId: 'users_id',
          referencedColumnIds: ['u_id'],
          onDelete: 'SET NULL',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([users, orders]));
      const setNull = issues.filter((i) => i.ruleId === 'set-null-not-nullable');
      expect(setNull).toHaveLength(1);
      expect(setNull[0].severity).toBe('warning');
      expect(setNull[0].columnId).toBe('o_uid');
    });

    it('does not warn when SET NULL on nullable column', () => {
      const users = makeTable({
        id: 'users_id',
        name: 'users',
        columns: [
          makeColumn({ id: 'u_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        ],
      });
      const orders = makeTable({
        name: 'orders',
        columns: [
          makeColumn({ id: 'o_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'o_uid', name: 'user_id', type: 'INT', nullable: true }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['o_uid'],
          referencedTableId: 'users_id',
          referencedColumnIds: ['u_id'],
          onDelete: 'SET NULL',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([users, orders]));
      expect(issues.filter((i) => i.ruleId === 'set-null-not-nullable')).toHaveLength(0);
    });
  });

  describe('duplicate-column-name', () => {
    it('errors when table has duplicate column names', () => {
      const t = makeTable({
        name: 'users',
        columns: [
          makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ name: 'name', type: 'VARCHAR' }),
          makeColumn({ name: 'name', type: 'TEXT' }),
        ],
      });
      const issues = lintSchema(makeSchema([t]));
      const dups = issues.filter((i) => i.ruleId === 'duplicate-column-name');
      expect(dups).toHaveLength(1);
      expect(dups[0].severity).toBe('error');
    });

    it('is case-insensitive', () => {
      const t = makeTable({
        name: 'users',
        columns: [
          makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ name: 'Name', type: 'VARCHAR' }),
          makeColumn({ name: 'name', type: 'TEXT' }),
        ],
      });
      const issues = lintSchema(makeSchema([t]));
      expect(issues.filter((i) => i.ruleId === 'duplicate-column-name')).toHaveLength(1);
    });
  });

  describe('duplicate-table-name', () => {
    it('errors when schema has duplicate table names', () => {
      const t1 = makeTable({
        name: 'users',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const t2 = makeTable({
        name: 'users',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const issues = lintSchema(makeSchema([t1, t2]));
      const dups = issues.filter((i) => i.ruleId === 'duplicate-table-name');
      expect(dups).toHaveLength(2); // both tables flagged
      expect(dups[0].severity).toBe('error');
    });

    it('is case-insensitive', () => {
      const t1 = makeTable({
        name: 'Users',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const t2 = makeTable({
        name: 'users',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const issues = lintSchema(makeSchema([t1, t2]));
      expect(issues.filter((i) => i.ruleId === 'duplicate-table-name')).toHaveLength(2);
    });
  });

  describe('duplicate-index', () => {
    it('warns when table has duplicate indexes', () => {
      const t = makeTable({
        name: 'users',
        columns: [
          makeColumn({ id: 'c1', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'c2', name: 'email', type: 'VARCHAR' }),
        ],
        indexes: [
          { id: 'idx1', columnIds: ['c1', 'c2'], unique: false },
          { id: 'idx2', columnIds: ['c2', 'c1'], unique: true },
        ],
      });
      const issues = lintSchema(makeSchema([t]));
      const dups = issues.filter((i) => i.ruleId === 'duplicate-index');
      expect(dups).toHaveLength(1);
      expect(dups[0].severity).toBe('warning');
    });
  });

  describe('circular-fk', () => {
    it('warns when there is a circular FK reference', () => {
      const a = makeTable({
        id: 'a',
        name: 'A',
        columns: [
          makeColumn({ id: 'a_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'a_bid', name: 'b_id', type: 'INT' }),
        ],
        foreignKeys: [{
          id: 'fk_a',
          columnIds: ['a_bid'],
          referencedTableId: 'b',
          referencedColumnIds: ['b_id'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const b = makeTable({
        id: 'b',
        name: 'B',
        columns: [
          makeColumn({ id: 'b_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'b_aid', name: 'a_id', type: 'INT' }),
        ],
        foreignKeys: [{
          id: 'fk_b',
          columnIds: ['b_aid'],
          referencedTableId: 'a',
          referencedColumnIds: ['a_id'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([a, b]));
      const circular = issues.filter((i) => i.ruleId === 'circular-fk');
      expect(circular.length).toBeGreaterThanOrEqual(2);
      expect(circular[0].severity).toBe('warning');
    });

    it('does not warn for self-referencing FK', () => {
      const t = makeTable({
        id: 't1',
        name: 'categories',
        columns: [
          makeColumn({ id: 'c1', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'c2', name: 'parent_id', type: 'INT' }),
        ],
        foreignKeys: [{
          id: 'fk_self',
          columnIds: ['c2'],
          referencedTableId: 't1',
          referencedColumnIds: ['c1'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([t]));
      expect(issues.filter((i) => i.ruleId === 'circular-fk')).toHaveLength(0);
    });

    it('detects 3-node cycle', () => {
      const a = makeTable({
        id: 'a', name: 'A',
        columns: [
          makeColumn({ id: 'a1', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'a2', name: 'b_id', type: 'INT' }),
        ],
        foreignKeys: [{ id: 'fk1', columnIds: ['a2'], referencedTableId: 'b', referencedColumnIds: ['b1'], onDelete: 'CASCADE', onUpdate: 'CASCADE' }],
      });
      const b = makeTable({
        id: 'b', name: 'B',
        columns: [
          makeColumn({ id: 'b1', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'b2', name: 'c_id', type: 'INT' }),
        ],
        foreignKeys: [{ id: 'fk2', columnIds: ['b2'], referencedTableId: 'c', referencedColumnIds: ['c1'], onDelete: 'CASCADE', onUpdate: 'CASCADE' }],
      });
      const c = makeTable({
        id: 'c', name: 'C',
        columns: [
          makeColumn({ id: 'c1', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'c2', name: 'a_id', type: 'INT' }),
        ],
        foreignKeys: [{ id: 'fk3', columnIds: ['c2'], referencedTableId: 'a', referencedColumnIds: ['a1'], onDelete: 'CASCADE', onUpdate: 'CASCADE' }],
      });
      const issues = lintSchema(makeSchema([a, b, c]));
      const circular = issues.filter((i) => i.ruleId === 'circular-fk');
      expect(circular).toHaveLength(3);
    });
  });

  describe('empty-table', () => {
    it('reports info when table has no columns', () => {
      const t = makeTable({ name: 'empty', columns: [] });
      const issues = lintSchema(makeSchema([t]));
      const empty = issues.filter((i) => i.ruleId === 'empty-table');
      expect(empty).toHaveLength(1);
      expect(empty[0].severity).toBe('info');
    });

    it('does not report when table has columns', () => {
      const t = makeTable({
        name: 'users',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const issues = lintSchema(makeSchema([t]));
      expect(issues.filter((i) => i.ruleId === 'empty-table')).toHaveLength(0);
    });
  });

  describe('fk-type-mismatch', () => {
    it('warns when FK column type is incompatible with referenced column', () => {
      const users = makeTable({
        id: 'users_id',
        name: 'users',
        columns: [
          makeColumn({ id: 'u_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        ],
      });
      const orders = makeTable({
        name: 'orders',
        columns: [
          makeColumn({ id: 'o_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'o_uid', name: 'user_id', type: 'VARCHAR' }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['o_uid'],
          referencedTableId: 'users_id',
          referencedColumnIds: ['u_id'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([users, orders]));
      const mismatch = issues.filter((i) => i.ruleId === 'fk-type-mismatch');
      expect(mismatch).toHaveLength(1);
      expect(mismatch[0].severity).toBe('warning');
      expect(mismatch[0].message).toContain('VARCHAR');
      expect(mismatch[0].message).toContain('INT');
    });

    it('does not warn when types are in same compat group (INT vs BIGINT)', () => {
      const users = makeTable({
        id: 'users_id',
        name: 'users',
        columns: [
          makeColumn({ id: 'u_id', name: 'id', type: 'BIGINT', primaryKey: true, nullable: false }),
        ],
      });
      const orders = makeTable({
        name: 'orders',
        columns: [
          makeColumn({ id: 'o_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'o_uid', name: 'user_id', type: 'INT' }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['o_uid'],
          referencedTableId: 'users_id',
          referencedColumnIds: ['u_id'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([users, orders]));
      expect(issues.filter((i) => i.ruleId === 'fk-type-mismatch')).toHaveLength(0);
    });

    it('does not warn when types match exactly', () => {
      const users = makeTable({
        id: 'users_id',
        name: 'users',
        columns: [
          makeColumn({ id: 'u_id', name: 'id', type: 'UUID', primaryKey: true, nullable: false }),
        ],
      });
      const orders = makeTable({
        name: 'orders',
        columns: [
          makeColumn({ id: 'o_id', name: 'id', type: 'UUID', primaryKey: true, nullable: false }),
          makeColumn({ id: 'o_uid', name: 'user_id', type: 'UUID' }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['o_uid'],
          referencedTableId: 'users_id',
          referencedColumnIds: ['u_id'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([users, orders]));
      expect(issues.filter((i) => i.ruleId === 'fk-type-mismatch')).toHaveLength(0);
    });

    it('skips when referenced table is missing', () => {
      const orders = makeTable({
        name: 'orders',
        columns: [
          makeColumn({ id: 'o_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'o_uid', name: 'user_id', type: 'VARCHAR' }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['o_uid'],
          referencedTableId: 'nonexistent',
          referencedColumnIds: ['x'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([orders]));
      expect(issues.filter((i) => i.ruleId === 'fk-type-mismatch')).toHaveLength(0);
    });
  });

  describe('nullable-pk', () => {
    it('warns when PK column is nullable', () => {
      const t = makeTable({
        name: 'users',
        columns: [
          makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: true }),
        ],
      });
      const issues = lintSchema(makeSchema([t]));
      const npk = issues.filter((i) => i.ruleId === 'nullable-pk');
      expect(npk).toHaveLength(1);
      expect(npk[0].severity).toBe('warning');
      expect(npk[0].message).toBe('users.id');
    });

    it('does not warn when PK is NOT NULL', () => {
      const t = makeTable({
        name: 'users',
        columns: [
          makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        ],
      });
      const issues = lintSchema(makeSchema([t]));
      expect(issues.filter((i) => i.ruleId === 'nullable-pk')).toHaveLength(0);
    });
  });

  describe('fk-column-count-mismatch', () => {
    it('errors when FK columnIds and referencedColumnIds have different lengths', () => {
      const users = makeTable({
        id: 'users_id',
        name: 'users',
        columns: [
          makeColumn({ id: 'u_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        ],
      });
      const orders = makeTable({
        name: 'orders',
        columns: [
          makeColumn({ id: 'o_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'o_uid', name: 'user_id', type: 'INT' }),
          makeColumn({ id: 'o_extra', name: 'extra', type: 'INT' }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['o_uid', 'o_extra'],
          referencedTableId: 'users_id',
          referencedColumnIds: ['u_id'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([users, orders]));
      const mismatch = issues.filter((i) => i.ruleId === 'fk-column-count-mismatch');
      expect(mismatch).toHaveLength(1);
      expect(mismatch[0].severity).toBe('error');
      expect(mismatch[0].message).toContain('2 vs 1');
    });

    it('does not error when counts match', () => {
      const users = makeTable({
        id: 'users_id',
        name: 'users',
        columns: [
          makeColumn({ id: 'u_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        ],
      });
      const orders = makeTable({
        name: 'orders',
        columns: [
          makeColumn({ id: 'o_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'o_uid', name: 'user_id', type: 'INT' }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['o_uid'],
          referencedTableId: 'users_id',
          referencedColumnIds: ['u_id'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([users, orders]));
      expect(issues.filter((i) => i.ruleId === 'fk-column-count-mismatch')).toHaveLength(0);
    });
  });

  describe('fk-references-non-unique', () => {
    it('warns when FK references a non-PK, non-unique column', () => {
      const users = makeTable({
        id: 'users_id',
        name: 'users',
        columns: [
          makeColumn({ id: 'u_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'u_email', name: 'email', type: 'VARCHAR' }),
        ],
      });
      const logs = makeTable({
        name: 'logs',
        columns: [
          makeColumn({ id: 'l_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'l_email', name: 'user_email', type: 'VARCHAR' }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['l_email'],
          referencedTableId: 'users_id',
          referencedColumnIds: ['u_email'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([users, logs]));
      const nonUnique = issues.filter((i) => i.ruleId === 'fk-references-non-unique');
      expect(nonUnique).toHaveLength(1);
      expect(nonUnique[0].severity).toBe('warning');
    });

    it('does not warn when FK references PK column', () => {
      const users = makeTable({
        id: 'users_id',
        name: 'users',
        columns: [
          makeColumn({ id: 'u_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
        ],
      });
      const orders = makeTable({
        name: 'orders',
        columns: [
          makeColumn({ id: 'o_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'o_uid', name: 'user_id', type: 'INT' }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['o_uid'],
          referencedTableId: 'users_id',
          referencedColumnIds: ['u_id'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([users, orders]));
      expect(issues.filter((i) => i.ruleId === 'fk-references-non-unique')).toHaveLength(0);
    });

    it('does not warn when FK references unique column', () => {
      const users = makeTable({
        id: 'users_id',
        name: 'users',
        columns: [
          makeColumn({ id: 'u_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'u_email', name: 'email', type: 'VARCHAR', unique: true }),
        ],
      });
      const logs = makeTable({
        name: 'logs',
        columns: [
          makeColumn({ id: 'l_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'l_email', name: 'user_email', type: 'VARCHAR' }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['l_email'],
          referencedTableId: 'users_id',
          referencedColumnIds: ['u_email'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([users, logs]));
      expect(issues.filter((i) => i.ruleId === 'fk-references-non-unique')).toHaveLength(0);
    });

    it('does not warn when FK references columns matching a unique key', () => {
      const users = makeTable({
        id: 'users_id',
        name: 'users',
        columns: [
          makeColumn({ id: 'u_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'u_a', name: 'a', type: 'INT' }),
          makeColumn({ id: 'u_b', name: 'b', type: 'INT' }),
        ],
        uniqueKeys: [{ id: 'uk1', columnIds: ['u_a', 'u_b'] }],
      });
      const orders = makeTable({
        name: 'orders',
        columns: [
          makeColumn({ id: 'o_id', name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ id: 'o_a', name: 'a', type: 'INT' }),
          makeColumn({ id: 'o_b', name: 'b', type: 'INT' }),
        ],
        foreignKeys: [{
          id: 'fk1',
          columnIds: ['o_a', 'o_b'],
          referencedTableId: 'users_id',
          referencedColumnIds: ['u_a', 'u_b'],
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        }],
      });
      const issues = lintSchema(makeSchema([users, orders]));
      expect(issues.filter((i) => i.ruleId === 'fk-references-non-unique')).toHaveLength(0);
    });
  });

  describe('multiple rules combined', () => {
    it('reports multiple issues from different rules', () => {
      const t = makeTable({
        name: 'bad_table',
        columns: [],
      });
      const issues = lintSchema(makeSchema([t]));
      const ruleIds = new Set(issues.map((i) => i.ruleId));
      expect(ruleIds.has('no-pk')).toBe(true);
      expect(ruleIds.has('empty-table')).toBe(true);
    });
  });

  describe('naming-table-case', () => {
    it('warns when table name violates snake_case', () => {
      const t = makeTable({
        name: 'UserAccounts',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const rules: EffectiveNamingRules = { tableCase: { value: 'snake_case', source: 'admin' } };
      const issues = lintSchema(makeSchema([t]), rules);
      const naming = issues.filter((i) => i.ruleId === 'naming-table-case');
      expect(naming).toHaveLength(1);
      expect(naming[0].severity).toBe('warning');
    });

    it('does not warn when table name matches snake_case', () => {
      const t = makeTable({
        name: 'user_accounts',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const rules: EffectiveNamingRules = { tableCase: { value: 'snake_case', source: 'admin' } };
      const issues = lintSchema(makeSchema([t]), rules);
      expect(issues.filter((i) => i.ruleId === 'naming-table-case')).toHaveLength(0);
    });

    it('does not check when no naming rules passed', () => {
      const t = makeTable({
        name: 'UserAccounts',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const issues = lintSchema(makeSchema([t]));
      expect(issues.filter((i) => i.ruleId === 'naming-table-case')).toHaveLength(0);
    });

    it('checks PascalCase after removing configured table affixes', () => {
      const coupon = makeTable({
        name: 'tCoupon',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const ebookHistory = makeTable({
        name: 'tEbookHistory',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const rules: EffectiveNamingRules = {
        tableCase: { value: 'PascalCase', source: 'admin' },
        tablePrefix: { value: 't', source: 'admin' },
      };
      const issues = lintSchema(makeSchema([coupon, ebookHistory]), rules);

      expect(issues.filter((i) => i.ruleId === 'naming-table-case')).toHaveLength(0);
      expect(issues.filter((i) => i.ruleId === 'naming-table-prefix')).toHaveLength(0);
    });

    it('checks table case after removing both prefix and suffix', () => {
      const t = makeTable({
        name: 'tCouponTbl',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const rules: EffectiveNamingRules = {
        tableCase: { value: 'PascalCase', source: 'admin' },
        tablePrefix: { value: 't', source: 'admin' },
        tableSuffix: { value: 'Tbl', source: 'admin' },
      };
      const issues = lintSchema(makeSchema([t]), rules);

      expect(issues.filter((i) => i.ruleId === 'naming-table-case')).toHaveLength(0);
      expect(issues.filter((i) => i.ruleId === 'naming-table-prefix')).toHaveLength(0);
      expect(issues.filter((i) => i.ruleId === 'naming-table-suffix')).toHaveLength(0);
    });

    it('keeps reporting case violations in the table core after affix removal', () => {
      const t = makeTable({
        name: 'tcouponTbl',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const rules: EffectiveNamingRules = {
        tableCase: { value: 'PascalCase', source: 'admin' },
        tablePrefix: { value: 't', source: 'admin' },
        tableSuffix: { value: 'Tbl', source: 'admin' },
      };
      const issues = lintSchema(makeSchema([t]), rules);

      expect(issues.filter((i) => i.ruleId === 'naming-table-case')).toHaveLength(1);
      expect(issues.filter((i) => i.ruleId === 'naming-table-prefix')).toHaveLength(0);
      expect(issues.filter((i) => i.ruleId === 'naming-table-suffix')).toHaveLength(0);
    });

    it('checks snake_case after removing a snake_case table prefix', () => {
      const t = makeTable({
        name: 'tbl_user_accounts',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const rules: EffectiveNamingRules = {
        tableCase: { value: 'snake_case', source: 'admin' },
        tablePrefix: { value: 'tbl_', source: 'admin' },
      };
      const issues = lintSchema(makeSchema([t]), rules);

      expect(issues.filter((i) => i.ruleId === 'naming-table-case')).toHaveLength(0);
      expect(issues.filter((i) => i.ruleId === 'naming-table-prefix')).toHaveLength(0);
    });

    it('warns when affix removal leaves an empty table core', () => {
      const t = makeTable({
        name: 't',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const rules: EffectiveNamingRules = {
        tableCase: { value: 'PascalCase', source: 'admin' },
        tablePrefix: { value: 't', source: 'admin' },
      };
      const issues = lintSchema(makeSchema([t]), rules);

      expect(issues.filter((i) => i.ruleId === 'naming-table-case')).toHaveLength(1);
      expect(issues.filter((i) => i.ruleId === 'naming-table-prefix')).toHaveLength(0);
    });
  });

  describe('naming-column-case', () => {
    it('warns when column name violates camelCase', () => {
      const t = makeTable({
        name: 'users',
        columns: [
          makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ name: 'user_name', type: 'VARCHAR' }),
        ],
      });
      const rules: EffectiveNamingRules = { columnCase: { value: 'camelCase', source: 'admin' } };
      const issues = lintSchema(makeSchema([t]), rules);
      const naming = issues.filter((i) => i.ruleId === 'naming-column-case');
      expect(naming).toHaveLength(1);
      expect(naming[0].message).toContain('user_name');
    });

    it('does not warn when column names match camelCase', () => {
      const t = makeTable({
        name: 'users',
        columns: [
          makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false }),
          makeColumn({ name: 'userName', type: 'VARCHAR' }),
        ],
      });
      const rules: EffectiveNamingRules = { columnCase: { value: 'camelCase', source: 'admin' } };
      const issues = lintSchema(makeSchema([t]), rules);
      expect(issues.filter((i) => i.ruleId === 'naming-column-case')).toHaveLength(0);
    });

    it('checks column case after removing configured column affixes', () => {
      const t = makeTable({
        name: 'users',
        columns: [
          makeColumn({ name: 'cUserNameCol', type: 'VARCHAR' }),
        ],
      });
      const rules: EffectiveNamingRules = {
        columnCase: { value: 'PascalCase', source: 'admin' },
        columnPrefix: { value: 'c', source: 'admin' },
        columnSuffix: { value: 'Col', source: 'admin' },
      };
      const issues = lintSchema(makeSchema([t]), rules);

      expect(issues.filter((i) => i.ruleId === 'naming-column-case')).toHaveLength(0);
      expect(issues.filter((i) => i.ruleId === 'naming-column-prefix')).toHaveLength(0);
      expect(issues.filter((i) => i.ruleId === 'naming-column-suffix')).toHaveLength(0);
    });

    it('keeps reporting column core case violations after affix removal', () => {
      const t = makeTable({
        name: 'users',
        columns: [
          makeColumn({ name: 'cuserNameCol', type: 'VARCHAR' }),
        ],
      });
      const rules: EffectiveNamingRules = {
        columnCase: { value: 'PascalCase', source: 'admin' },
        columnPrefix: { value: 'c', source: 'admin' },
        columnSuffix: { value: 'Col', source: 'admin' },
      };
      const issues = lintSchema(makeSchema([t]), rules);

      expect(issues.filter((i) => i.ruleId === 'naming-column-case')).toHaveLength(1);
      expect(issues.filter((i) => i.ruleId === 'naming-column-prefix')).toHaveLength(0);
      expect(issues.filter((i) => i.ruleId === 'naming-column-suffix')).toHaveLength(0);
    });
  });

  describe('naming-prefix-suffix', () => {
    it('warns when table missing required prefix', () => {
      const t = makeTable({
        name: 'users',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const rules: EffectiveNamingRules = { tablePrefix: { value: 'tbl_', source: 'admin' } };
      const issues = lintSchema(makeSchema([t]), rules);
      expect(issues.filter(i => i.ruleId === 'naming-table-prefix')).toHaveLength(1);
    });

    it('does not warn when table has required prefix', () => {
      const t = makeTable({
        name: 'tbl_users',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const rules: EffectiveNamingRules = { tablePrefix: { value: 'tbl_', source: 'admin' } };
      const issues = lintSchema(makeSchema([t]), rules);
      expect(issues.filter(i => i.ruleId === 'naming-table-prefix')).toHaveLength(0);
    });

    it('warns when column missing required suffix', () => {
      const t = makeTable({
        name: 'users',
        columns: [makeColumn({ name: 'user_name', type: 'VARCHAR' })],
      });
      const rules: EffectiveNamingRules = { columnSuffix: { value: '_col', source: 'admin' } };
      const issues = lintSchema(makeSchema([t]), rules);
      expect(issues.filter(i => i.ruleId === 'naming-column-suffix')).toHaveLength(1);
    });
  });

  describe('naming-dictionary', () => {
    it('warns when table name has words not in dictionary', () => {
      const t = makeTable({
        name: 'user_accounts',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const rules: EffectiveNamingRules = { dictionaryCheck: { value: 'table', source: 'admin' } };
      const dict = new Set(['user']);
      const issues = lintSchema(makeSchema([t]), rules, dict);
      const naming = issues.filter(i => i.ruleId === 'naming-dictionary');
      expect(naming).toHaveLength(1);
      expect(naming[0].message).toContain('accounts');
    });

    it('does not warn when all words in dictionary', () => {
      const t = makeTable({
        name: 'user_accounts',
        columns: [makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false })],
      });
      const rules: EffectiveNamingRules = { dictionaryCheck: { value: 'table', source: 'admin' } };
      const dict = new Set(['user', 'accounts']);
      const issues = lintSchema(makeSchema([t]), rules, dict);
      expect(issues.filter(i => i.ruleId === 'naming-dictionary')).toHaveLength(0);
    });

    it('checks dictionary words after removing configured affixes', () => {
      const t = makeTable({
        name: 'tEbookHistoryTbl',
        columns: [makeColumn({ name: 'cCouponCodeCol', type: 'VARCHAR' })],
      });
      const rules: EffectiveNamingRules = {
        tablePrefix: { value: 't', source: 'admin' },
        tableSuffix: { value: 'Tbl', source: 'admin' },
        columnPrefix: { value: 'c', source: 'admin' },
        columnSuffix: { value: 'Col', source: 'admin' },
        dictionaryCheck: { value: 'both', source: 'admin' },
      };
      const dict = new Set(['ebook', 'history', 'coupon', 'code']);
      const issues = lintSchema(makeSchema([t]), rules, dict);

      expect(issues.filter(i => i.ruleId === 'naming-dictionary')).toHaveLength(0);
    });

    it('still reports unknown dictionary words in the core after affix removal', () => {
      const t = makeTable({
        name: 'tUnknownHistoryTbl',
        columns: [makeColumn({ name: 'cCouponMysteryCol', type: 'VARCHAR' })],
      });
      const rules: EffectiveNamingRules = {
        tablePrefix: { value: 't', source: 'admin' },
        tableSuffix: { value: 'Tbl', source: 'admin' },
        columnPrefix: { value: 'c', source: 'admin' },
        columnSuffix: { value: 'Col', source: 'admin' },
        dictionaryCheck: { value: 'both', source: 'admin' },
      };
      const dict = new Set(['history', 'coupon']);
      const issues = lintSchema(makeSchema([t]), rules, dict);
      const naming = issues.filter(i => i.ruleId === 'naming-dictionary');

      expect(naming).toHaveLength(2);
      expect(naming[0].message).toContain('unknown');
      expect(naming[1].message).toContain('mystery');
    });

    it('checks both table and column when target is both', () => {
      const t = makeTable({
        name: 'user_table',
        columns: [makeColumn({ name: 'unknown_col', type: 'VARCHAR' })],
      });
      const rules: EffectiveNamingRules = { dictionaryCheck: { value: 'both', source: 'admin' } };
      const dict = new Set(['user', 'table']);
      const issues = lintSchema(makeSchema([t]), rules, dict);
      const naming = issues.filter(i => i.ruleId === 'naming-dictionary');
      expect(naming).toHaveLength(1); // unknown_col has 'unknown' and 'col' not in dict
      expect(naming[0].columnId).toBeDefined();
    });
  });
});

describe('splitNameToWords', () => {
  it.each([
    ['user_accounts', ['user', 'accounts']],
    ['USER_ACCOUNTS', ['user', 'accounts']],
    ['userAccounts', ['user', 'accounts']],
    ['UserAccounts', ['user', 'accounts']],
    ['id', ['id']],
    ['user_id', ['user', 'id']],
    ['userId', ['user', 'id']],
  ])('%s → %j', (name, expected) => {
    expect(splitNameToWords(name)).toEqual(expected);
  });
});

describe('matchesNamingConvention', () => {
  describe('snake_case', () => {
    it.each([
      ['user_accounts', true],
      ['id', true],
      ['user_id', true],
      ['a1_b2', true],
      ['UserAccounts', false],
      ['userAccounts', false],
      ['USER_ACCOUNTS', false],
      ['_leading', false],
      ['trailing_', false],
      ['double__under', false],
    ])('%s → %s', (name, expected) => {
      expect(matchesNamingConvention(name, 'snake_case')).toBe(expected);
    });
  });

  describe('camelCase', () => {
    it.each([
      ['userAccounts', true],
      ['id', true],
      ['userId', true],
      ['user_accounts', false],
      ['UserAccounts', false],
      ['USER_ACCOUNTS', false],
    ])('%s → %s', (name, expected) => {
      expect(matchesNamingConvention(name, 'camelCase')).toBe(expected);
    });
  });

  describe('PascalCase', () => {
    it.each([
      ['UserAccounts', true],
      ['Id', true],
      ['UserId', true],
      ['user_accounts', false],
      ['userAccounts', false],
      ['USER_ACCOUNTS', false],
    ])('%s → %s', (name, expected) => {
      expect(matchesNamingConvention(name, 'PascalCase')).toBe(expected);
    });
  });

  describe('Pascal_Snake_Case', () => {
    it.each([
      ['Coupon_No', true],
      ['PAYT_User_Limit_Type', true],
      ['User_Limit_Type', true],
      ['USER_LIMIT_TYPE', true],
      ['coupon_No', false],
      ['Coupon_no', false],
      ['Coupon__No', false],
      ['Coupon_', false],
      ['_Coupon', false],
      ['couponNo', false],
    ])('%s → %s', (name, expected) => {
      expect(matchesNamingConvention(name, 'Pascal_Snake_Case')).toBe(expected);
    });
  });

  describe('UPPER_SNAKE_CASE', () => {
    it.each([
      ['USER_ACCOUNTS', true],
      ['ID', true],
      ['USER_ID', true],
      ['A1_B2', true],
      ['user_accounts', false],
      ['UserAccounts', false],
      ['userAccounts', false],
    ])('%s → %s', (name, expected) => {
      expect(matchesNamingConvention(name, 'UPPER_SNAKE_CASE')).toBe(expected);
    });
  });
});

describe('mysql-unqualified-fk-target', () => {
  function crossing(dialect: ERDSchemaDialect, fromSchema?: string, toSchema?: string) {
    const id = makeColumn({ name: 'id', type: 'INT', primaryKey: true, nullable: false });
    const users = makeTable({ name: 'users', columns: [id], schema: toSchema });
    const ref = makeColumn({ name: 'user_id', type: 'INT' });
    const invoices = makeTable({ name: 'invoices', columns: [ref], schema: fromSchema, foreignKeys: [
      { id: 'fk1', columnIds: [ref.id], referencedTableId: users.id, referencedColumnIds: [id.id], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' },
    ] });
    const s = makeSchema([users, invoices]);
    s.dialect = dialect;
    return lintSchema(s).filter((i) => i.ruleId === 'mysql-unqualified-fk-target');
  }

  it('warns on MySQL and MariaDB when a table with a schema references one without', () => {
    expect(crossing('mysql', 'sales').map((i) => i.message)).toEqual(['sales.invoices → users: MySQL looks users up in sales; put users in a schema']);
    expect(crossing('mariadb', 'sales')).toHaveLength(1);
  });

  it('is quiet when both or neither have a schema, for other dialects, and for another database\'s default schema', () => {
    expect(crossing('mysql', 'sales', 'app')).toEqual([]);
    expect(crossing('mysql')).toEqual([]);
    expect(crossing('mysql', undefined, 'app')).toEqual([]);
    expect(crossing('postgresql', 'sales')).toEqual([]);
    // public / dbo are written unqualified on MySQL, so both sides are unqualified
    expect(crossing('mysql', 'public')).toEqual([]);
  });
});
