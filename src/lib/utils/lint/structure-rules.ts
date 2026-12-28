/** Rules about tables, columns, keys and domains on their own. */
import { validateHierarchy } from '#lib/utils/domain-hierarchy.ts';
import type { LintRule, Issue } from './types';

/** no-pk — Table has no primary key */
export const noPk: LintRule = ({ schema }) => {
  const issues: Issue[] = [];
  for (const table of schema.tables) {
    if (!table.columns.some((c) => c.primaryKey)) {
      issues.push({
        severity: 'warning',
        ruleId: 'no-pk',
        tableId: table.id,
        message: `${table.name}`,
      });
    }
  }
  return issues;
};

/** duplicate-column-name — Same table has duplicate column names */
export const duplicateColumnName: LintRule = ({ schema }) => {
  const issues: Issue[] = [];
  for (const table of schema.tables) {
    const seen = new Set<string>();
    for (const col of table.columns) {
      const lower = col.name.toLowerCase();
      if (seen.has(lower)) {
        issues.push({
          severity: 'error',
          ruleId: 'duplicate-column-name',
          tableId: table.id,
          columnId: col.id,
          message: `${table.name}.${col.name}`,
        });
      }
      seen.add(lower);
    }
  }
  return issues;
};

/** duplicate-table-name — Schema has duplicate table names */
export const duplicateTableName: LintRule = ({ schema, tableById }) => {
  const issues: Issue[] = [];
  const tableNameCount = new Map<string, string[]>();
  for (const table of schema.tables) {
    const lower = table.name.toLowerCase();
    const list = tableNameCount.get(lower) ?? [];
    list.push(table.id);
    tableNameCount.set(lower, list);
  }
  for (const [, ids] of tableNameCount) {
    if (ids.length > 1) {
      for (const id of ids) {
        const t = tableById.get(id)!;
        issues.push({
          severity: 'error',
          ruleId: 'duplicate-table-name',
          tableId: id,
          message: `${t.name}`,
        });
      }
    }
  }
  return issues;
};

/** duplicate-index — Same columnIds in multiple indexes */
export const duplicateIndex: LintRule = ({ schema }) => {
  const issues: Issue[] = [];
  for (const table of schema.tables) {
    const seen = new Set<string>();
    for (const idx of table.indexes ?? []) {
      const key = [...idx.columnIds].sort().join(',');
      if (seen.has(key)) {
        issues.push({
          severity: 'warning',
          ruleId: 'duplicate-index',
          tableId: table.id,
          message: `${table.name}`,
        });
      }
      seen.add(key);
    }
  }
  return issues;
};

/** empty-table — Table has no columns */
export const emptyTable: LintRule = ({ schema }) => {
  const issues: Issue[] = [];
  for (const table of schema.tables) {
    if (table.columns.length === 0) {
      issues.push({
        severity: 'info',
        ruleId: 'empty-table',
        tableId: table.id,
        message: `${table.name}`,
      });
    }
  }
  return issues;
};

/** nullable-pk — PK column that is nullable */
export const nullablePk: LintRule = ({ schema }) => {
  const issues: Issue[] = [];
  for (const table of schema.tables) {
    for (const col of table.columns) {
      if (col.primaryKey && col.nullable) {
        issues.push({
          severity: 'warning',
          ruleId: 'nullable-pk',
          tableId: table.id,
          columnId: col.id,
          message: `${table.name}.${col.name}`,
        });
      }
    }
  }
  return issues;
};

/** domain-circular-hierarchy — Domain hierarchy has circular references */
export const domainCircularHierarchy: LintRule = ({ schema }) => {
  const issues: Issue[] = [];
  if (schema.domains && schema.domains.length > 0) {
    const hierarchy = validateHierarchy(schema.domains);
    for (const cycle of hierarchy.cycles) {
      const domainNames = cycle.map(id => {
        const d = schema.domains.find(dom => dom.id === id);
        return d?.name ?? id;
      });
      issues.push({
        severity: 'error',
        ruleId: 'domain-circular-hierarchy',
        message: domainNames.join(' → '),
      });
    }
  }
  return issues;
};
