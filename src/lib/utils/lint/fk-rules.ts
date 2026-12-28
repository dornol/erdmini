/** Rules about foreign keys. */
import type { Column, ColumnType } from '#lib/types/erd.ts';
import { UNSIGNED_TYPES } from '#lib/types/erd.ts';
import { defaultConstraintName } from '#lib/utils/ddl-export.ts';
import type { LintRule, Issue } from './types';

const TYPE_COMPAT_GROUP: Record<string, string> = {
  INT: 'integer', BIGINT: 'integer', SMALLINT: 'integer',
  VARCHAR: 'string', CHAR: 'string', TEXT: 'string',
  DECIMAL: 'numeric', FLOAT: 'numeric', DOUBLE: 'numeric',
  DATE: 'temporal', DATETIME: 'temporal', TIMESTAMP: 'temporal',
};

function typeGroup(t: ColumnType): string {
  return TYPE_COMPAT_GROUP[t] ?? t;
}

/** fk-target-missing — FK references missing table/column */
export const fkTargetMissing: LintRule = ({ schema, tableById }) => {
  const issues: Issue[] = [];
  for (const table of schema.tables) {
    for (const fk of table.foreignKeys) {
      const refTable = tableById.get(fk.referencedTableId);
      if (!refTable) {
        issues.push({
          severity: 'error',
          ruleId: 'fk-target-missing',
          tableId: table.id,
          message: `${table.name} → ?`,
        });
        continue;
      }
      const refColIds = new Set(refTable.columns.map((c) => c.id));
      for (const colId of fk.referencedColumnIds) {
        if (!refColIds.has(colId)) {
          issues.push({
            severity: 'error',
            ruleId: 'fk-target-missing',
            tableId: table.id,
            message: `${table.name} → ${refTable.name}`,
          });
          break;
        }
      }
    }
  }
  return issues;
};

/** set-null-not-nullable — FK SET NULL on NOT NULL column */
export const setNullNotNullable: LintRule = ({ schema }) => {
  const issues: Issue[] = [];
  for (const table of schema.tables) {
    for (const fk of table.foreignKeys) {
      if (fk.onDelete !== 'SET NULL' && fk.onUpdate !== 'SET NULL') continue;
      const colById = new Map(table.columns.map((c) => [c.id, c]));
      for (const colId of fk.columnIds) {
        const col = colById.get(colId);
        if (col && !col.nullable) {
          issues.push({
            severity: 'warning',
            ruleId: 'set-null-not-nullable',
            tableId: table.id,
            columnId: colId,
            message: `${table.name}.${col.name}`,
          });
        }
      }
    }
  }
  return issues;
};

/** circular-fk — FK reference cycle detection (DFS) */
export const circularFk: LintRule = ({ schema, tableById }) => {
  const issues: Issue[] = [];
  const adj = new Map<string, Set<string>>();
  for (const table of schema.tables) {
    if (!adj.has(table.id)) adj.set(table.id, new Set());
    for (const fk of table.foreignKeys) {
      if (fk.referencedTableId !== table.id) {
        adj.get(table.id)!.add(fk.referencedTableId);
      }
    }
  }

  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map<string, number>();
  for (const id of adj.keys()) color.set(id, WHITE);

  const cycleNodes = new Set<string>();

  function dfs(u: string, path: string[]): boolean {
    color.set(u, GRAY);
    path.push(u);
    for (const v of adj.get(u) ?? []) {
      const c = color.get(v);
      if (c === GRAY) {
        // Found cycle — collect all nodes in cycle
        const cycleStart = path.indexOf(v);
        for (let i = cycleStart; i < path.length; i++) {
          cycleNodes.add(path[i]);
        }
        return true;
      }
      if (c === WHITE) {
        dfs(v, path);
      }
    }
    path.pop();
    color.set(u, BLACK);
    return false;
  }

  for (const id of adj.keys()) {
    if (color.get(id) === WHITE) {
      dfs(id, []);
    }
  }

  for (const id of cycleNodes) {
    const t = tableById.get(id);
    if (t) {
      issues.push({
        severity: 'warning',
        ruleId: 'circular-fk',
        tableId: id,
        message: `${t.name}`,
      });
    }
  }
  return issues;
};

/** fk-column-count-mismatch — FK columnIds and referencedColumnIds have different lengths */
export const fkColumnCountMismatch: LintRule = ({ schema, tableById }) => {
  const issues: Issue[] = [];
  for (const table of schema.tables) {
    for (const fk of table.foreignKeys) {
      if (fk.columnIds.length !== fk.referencedColumnIds.length) {
        const refTable = tableById.get(fk.referencedTableId);
        issues.push({
          severity: 'error',
          ruleId: 'fk-column-count-mismatch',
          tableId: table.id,
          message: `${table.name} → ${refTable?.name ?? '?'} (${fk.columnIds.length} vs ${fk.referencedColumnIds.length})`,
        });
      }
    }
  }
  return issues;
};

/** fk-references-non-unique — FK references columns that are not PK or unique */
export const fkReferencesNonUnique: LintRule = ({ schema, tableById }) => {
  const issues: Issue[] = [];
  for (const table of schema.tables) {
    for (const fk of table.foreignKeys) {
      const refTable = tableById.get(fk.referencedTableId);
      if (!refTable) continue;
      if (fk.referencedColumnIds.length === 0) continue;
      const refColById = new Map(refTable.columns.map((c) => [c.id, c]));

      // Check if referenced columns are all PK
      const allPk = fk.referencedColumnIds.every((id) => refColById.get(id)?.primaryKey);
      if (allPk) continue;

      // Check if referenced columns form a single-column unique
      if (fk.referencedColumnIds.length === 1) {
        const refCol = refColById.get(fk.referencedColumnIds[0]);
        if (refCol?.unique) continue;
      }

      // Check if referenced columns match a unique key
      const refColSet = new Set(fk.referencedColumnIds);
      const matchesUniqueKey = (refTable.uniqueKeys ?? []).some((uk) =>
        uk.columnIds.length === refColSet.size && uk.columnIds.every((id) => refColSet.has(id))
      );
      if (matchesUniqueKey) continue;

      const refColNames = fk.referencedColumnIds.map((id) => refColById.get(id)?.name ?? '?').join(', ');
      issues.push({
        severity: 'warning',
        ruleId: 'fk-references-non-unique',
        tableId: table.id,
        message: `${table.name} → ${refTable.name}(${refColNames})`,
      });
    }
  }
  return issues;
};

/** fk-type-mismatch — FK column type incompatible with referenced column */
export const fkTypeMismatch: LintRule = ({ schema, tableById }) => {
  const issues: Issue[] = [];
  for (const table of schema.tables) {
    const colById = new Map(table.columns.map((c) => [c.id, c]));
    for (const fk of table.foreignKeys) {
      const refTable = tableById.get(fk.referencedTableId);
      if (!refTable) continue;
      const refColById = new Map(refTable.columns.map((c) => [c.id, c]));
      for (let i = 0; i < fk.columnIds.length; i++) {
        const srcCol = colById.get(fk.columnIds[i]);
        const refCol = refColById.get(fk.referencedColumnIds[i]);
        // MySQL refuses an FK between a signed and an UNSIGNED column as well
        const sign = (c: Column) => (c.unsigned && UNSIGNED_TYPES.has(c.type) ? ' UNSIGNED' : '');
        if (srcCol && refCol && (typeGroup(srcCol.type) !== typeGroup(refCol.type) || sign(srcCol) !== sign(refCol))) {
          issues.push({
            severity: 'warning',
            ruleId: 'fk-type-mismatch',
            tableId: table.id,
            columnId: srcCol.id,
            message: `${table.name}.${srcCol.name}(${srcCol.type}${sign(srcCol)}) → ${refTable.name}.${refCol.name}(${refCol.type}${sign(refCol)})`,
          });
        }
      }
    }
  }
  return issues;
};

/** duplicate-fk-name — two FK constraints of one schema with the same name (MySQL, MariaDB, Oracle, SQL Server and H2 refuse it). Unnamed FKs get fk_<table>_<columns>. */
export const duplicateFkName: LintRule = ({ schema }) => {
  const issues: Issue[] = [];
  const fkNames = new Map<string, { table: string; tableId: string; name: string }[]>();
  for (const table of schema.tables) {
    for (const fk of table.foreignKeys) {
      const cols = fk.columnIds.map((id) => table.columns.find((c) => c.id === id)?.name ?? '');
      const name = fk.name || defaultConstraintName('fk', table.name, cols, schema.dialect);
      const key = `${(table.schema ?? '').toLowerCase()}|${name.toLowerCase()}`;
      fkNames.set(key, [...(fkNames.get(key) ?? []), { table: table.name, tableId: table.id, name }]);
    }
  }
  for (const uses of fkNames.values()) {
    if (uses.length < 2) continue;
    for (const use of uses) {
      issues.push({
        severity: 'warning',
        ruleId: 'duplicate-fk-name',
        tableId: use.tableId,
        message: `${use.name}: ${uses.map((u) => u.table).join(', ')}`,
      });
    }
  }
  return issues;
};
