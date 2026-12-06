import type { Column, ColumnType, ERDSchema } from '$lib/types/erd';
import { DIALECT_COLUMN_TYPES, UNSIGNED_TYPES } from '$lib/types/erd';
import type { EffectiveNamingRules, NamingConvention } from '$lib/types/naming-rules';
import { validateHierarchy } from '$lib/utils/domain-hierarchy';
import { defaultConstraintName, IDENTIFIER_LIMIT, isForeignDefaultSchema } from '$lib/utils/ddl-export';

// Naming convention matchers
const SNAKE_CASE_RE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
const CAMEL_CASE_RE = /^[a-z][a-zA-Z0-9]*$/;
const PASCAL_CASE_RE = /^[A-Z][a-zA-Z0-9]*$/;
const PASCAL_SNAKE_CASE_RE = /^[A-Z][a-zA-Z0-9]*(_[A-Z][a-zA-Z0-9]*)*$/;
const UPPER_SNAKE_CASE_RE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/;

export function matchesNamingConvention(name: string, convention: NamingConvention): boolean {
  switch (convention) {
    case 'snake_case': return SNAKE_CASE_RE.test(name);
    case 'camelCase': return CAMEL_CASE_RE.test(name);
    case 'PascalCase': return PASCAL_CASE_RE.test(name);
    case 'Pascal_Snake_Case': return PASCAL_SNAKE_CASE_RE.test(name);
    case 'UPPER_SNAKE_CASE': return UPPER_SNAKE_CASE_RE.test(name);
    default: return true;
  }
}

/** Split a name into words based on convention */
export function splitNameToWords(name: string): string[] {
  // Handle snake_case / UPPER_SNAKE_CASE
  if (name.includes('_')) {
    return name.split('_').filter(Boolean).map(w => w.toLowerCase());
  }
  // Handle camelCase / PascalCase
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').split('_').filter(Boolean).map(w => w.toLowerCase());
}

function stripAffixes(name: string, prefix?: string, suffix?: string): string {
  let core = name;
  if (prefix && core.startsWith(prefix)) core = core.slice(prefix.length);
  if (suffix && core.endsWith(suffix)) core = core.slice(0, -suffix.length);
  return core;
}

const TYPE_COMPAT_GROUP: Record<string, string> = {
  INT: 'integer', BIGINT: 'integer', SMALLINT: 'integer',
  VARCHAR: 'string', CHAR: 'string', TEXT: 'string',
  DECIMAL: 'numeric', FLOAT: 'numeric', DOUBLE: 'numeric',
  DATE: 'temporal', DATETIME: 'temporal', TIMESTAMP: 'temporal',
};

function typeGroup(t: ColumnType): string {
  return TYPE_COMPAT_GROUP[t] ?? t;
}

export interface LintIssue {
  id: string;
  severity: 'error' | 'warning' | 'info';
  ruleId: string;
  tableId?: string;
  columnId?: string;
  message: string;
}

let _issueCounter = 0;
function nextId(): string {
  return `lint_${++_issueCounter}`;
}

export function lintSchema(schema: ERDSchema, namingRules?: EffectiveNamingRules, dictionaryWords?: Set<string>): LintIssue[] {
  _issueCounter = 0;
  const issues: LintIssue[] = [];
  const tableById = new Map(schema.tables.map((t) => [t.id, t]));

  // Rule 1: no-pk — Table has no primary key
  for (const table of schema.tables) {
    if (!table.columns.some((c) => c.primaryKey)) {
      issues.push({
        id: nextId(),
        severity: 'warning',
        ruleId: 'no-pk',
        tableId: table.id,
        message: `${table.name}`,
      });
    }
  }

  // Rule 2: fk-target-missing — FK references missing table/column
  for (const table of schema.tables) {
    for (const fk of table.foreignKeys) {
      const refTable = tableById.get(fk.referencedTableId);
      if (!refTable) {
        issues.push({
          id: nextId(),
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
            id: nextId(),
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

  // Rule 3: set-null-not-nullable — FK SET NULL on NOT NULL column
  for (const table of schema.tables) {
    for (const fk of table.foreignKeys) {
      if (fk.onDelete !== 'SET NULL' && fk.onUpdate !== 'SET NULL') continue;
      const colById = new Map(table.columns.map((c) => [c.id, c]));
      for (const colId of fk.columnIds) {
        const col = colById.get(colId);
        if (col && !col.nullable) {
          issues.push({
            id: nextId(),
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

  // Rule 4: duplicate-column-name — Same table has duplicate column names
  for (const table of schema.tables) {
    const seen = new Set<string>();
    for (const col of table.columns) {
      const lower = col.name.toLowerCase();
      if (seen.has(lower)) {
        issues.push({
          id: nextId(),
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

  // Rule 5: duplicate-table-name — Schema has duplicate table names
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
          id: nextId(),
          severity: 'error',
          ruleId: 'duplicate-table-name',
          tableId: id,
          message: `${t.name}`,
        });
      }
    }
  }

  // Rule 6: duplicate-index — Same columnIds in multiple indexes
  for (const table of schema.tables) {
    const seen = new Set<string>();
    for (const idx of table.indexes ?? []) {
      const key = [...idx.columnIds].sort().join(',');
      if (seen.has(key)) {
        issues.push({
          id: nextId(),
          severity: 'warning',
          ruleId: 'duplicate-index',
          tableId: table.id,
          message: `${table.name}`,
        });
      }
      seen.add(key);
    }
  }

  // Rule 7: circular-fk — FK reference cycle detection (DFS)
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
        id: nextId(),
        severity: 'warning',
        ruleId: 'circular-fk',
        tableId: id,
        message: `${t.name}`,
      });
    }
  }

  // Rule 8: empty-table — Table has no columns
  for (const table of schema.tables) {
    if (table.columns.length === 0) {
      issues.push({
        id: nextId(),
        severity: 'info',
        ruleId: 'empty-table',
        tableId: table.id,
        message: `${table.name}`,
      });
    }
  }

  // Rule 10: nullable-pk — PK column that is nullable
  for (const table of schema.tables) {
    for (const col of table.columns) {
      if (col.primaryKey && col.nullable) {
        issues.push({
          id: nextId(),
          severity: 'warning',
          ruleId: 'nullable-pk',
          tableId: table.id,
          columnId: col.id,
          message: `${table.name}.${col.name}`,
        });
      }
    }
  }

  // Rule 11: fk-column-count-mismatch — FK columnIds and referencedColumnIds have different lengths
  for (const table of schema.tables) {
    for (const fk of table.foreignKeys) {
      if (fk.columnIds.length !== fk.referencedColumnIds.length) {
        const refTable = tableById.get(fk.referencedTableId);
        issues.push({
          id: nextId(),
          severity: 'error',
          ruleId: 'fk-column-count-mismatch',
          tableId: table.id,
          message: `${table.name} → ${refTable?.name ?? '?'} (${fk.columnIds.length} vs ${fk.referencedColumnIds.length})`,
        });
      }
    }
  }

  // Rule 12: fk-references-non-unique — FK references columns that are not PK or unique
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
        id: nextId(),
        severity: 'warning',
        ruleId: 'fk-references-non-unique',
        tableId: table.id,
        message: `${table.name} → ${refTable.name}(${refColNames})`,
      });
    }
  }

  // Rule 13: fk-type-mismatch — FK column type incompatible with referenced column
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
            id: nextId(),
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

  // duplicate-fk-name — two FK constraints of one schema with the same name
  // (MySQL, MariaDB, Oracle, SQL Server and H2 refuse it). Unnamed FKs get fk_<table>_<columns>.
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
        id: nextId(),
        severity: 'warning',
        ruleId: 'duplicate-fk-name',
        tableId: use.tableId,
        message: `${use.name}: ${uses.map((u) => u.table).join(', ')}`,
      });
    }
  }

  // Naming convention rules (server mode, admin-configured)
  if (namingRules) {
    const tablePrefix = namingRules.tablePrefix;
    const tableSuffix = namingRules.tableSuffix;
    const columnPrefix = namingRules.columnPrefix;
    const columnSuffix = namingRules.columnSuffix;

    // Rule 14: naming-table-case — Table name violates case convention
    const tableCase = namingRules.tableCase;
    if (tableCase) {
      for (const table of schema.tables) {
        const nameCore = stripAffixes(table.name, tablePrefix?.value, tableSuffix?.value);
        if (!matchesNamingConvention(nameCore, tableCase.value as NamingConvention)) {
          issues.push({
            id: nextId(),
            severity: 'warning',
            ruleId: 'naming-table-case',
            tableId: table.id,
            message: `${table.name} (${tableCase.value})`,
          });
        }
      }
    }

    // Rule 15: naming-column-case — Column name violates case convention
    const columnCase = namingRules.columnCase;
    if (columnCase) {
      for (const table of schema.tables) {
        for (const col of table.columns) {
          const nameCore = stripAffixes(col.name, columnPrefix?.value, columnSuffix?.value);
          if (!matchesNamingConvention(nameCore, columnCase.value as NamingConvention)) {
            issues.push({
              id: nextId(),
              severity: 'warning',
              ruleId: 'naming-column-case',
              tableId: table.id,
              columnId: col.id,
              message: `${table.name}.${col.name} (${columnCase.value})`,
            });
          }
        }
      }
    }

    // Rule 16: naming-table-prefix — Table name missing required prefix
    if (tablePrefix && tablePrefix.value) {
      for (const table of schema.tables) {
        if (!table.name.startsWith(tablePrefix.value)) {
          issues.push({
            id: nextId(),
            severity: 'warning',
            ruleId: 'naming-table-prefix',
            tableId: table.id,
            message: `${table.name} (${tablePrefix.value}*)`,
          });
        }
      }
    }

    // Rule 17: naming-table-suffix — Table name missing required suffix
    if (tableSuffix && tableSuffix.value) {
      for (const table of schema.tables) {
        if (!table.name.endsWith(tableSuffix.value)) {
          issues.push({
            id: nextId(),
            severity: 'warning',
            ruleId: 'naming-table-suffix',
            tableId: table.id,
            message: `${table.name} (*${tableSuffix.value})`,
          });
        }
      }
    }

    // Rule 18: naming-column-prefix — Column name missing required prefix
    if (columnPrefix && columnPrefix.value) {
      for (const table of schema.tables) {
        for (const col of table.columns) {
          if (!col.name.startsWith(columnPrefix.value)) {
            issues.push({
              id: nextId(),
              severity: 'warning',
              ruleId: 'naming-column-prefix',
              tableId: table.id,
              columnId: col.id,
              message: `${table.name}.${col.name} (${columnPrefix.value}*)`,
            });
          }
        }
      }
    }

    // Rule 19: naming-column-suffix — Column name missing required suffix
    if (columnSuffix && columnSuffix.value) {
      for (const table of schema.tables) {
        for (const col of table.columns) {
          if (!col.name.endsWith(columnSuffix.value)) {
            issues.push({
              id: nextId(),
              severity: 'warning',
              ruleId: 'naming-column-suffix',
              tableId: table.id,
              columnId: col.id,
              message: `${table.name}.${col.name} (*${columnSuffix.value})`,
            });
          }
        }
      }
    }

    // Rule 20: naming-dictionary — Name contains words not in dictionary
    const dictCheck = namingRules.dictionaryCheck;
    if (dictCheck && dictionaryWords && dictionaryWords.size > 0) {
      const target = dictCheck.value as 'table' | 'column' | 'both';
      if (target === 'table' || target === 'both') {
        for (const table of schema.tables) {
          const words = splitNameToWords(stripAffixes(table.name, tablePrefix?.value, tableSuffix?.value));
          const unknown = words.filter(w => !dictionaryWords.has(w));
          if (unknown.length > 0) {
            issues.push({
              id: nextId(),
              severity: 'info',
              ruleId: 'naming-dictionary',
              tableId: table.id,
              message: `${table.name}: ${unknown.join(', ')}`,
            });
          }
        }
      }
      if (target === 'column' || target === 'both') {
        for (const table of schema.tables) {
          for (const col of table.columns) {
            const words = splitNameToWords(stripAffixes(col.name, columnPrefix?.value, columnSuffix?.value));
            const unknown = words.filter(w => !dictionaryWords.has(w));
            if (unknown.length > 0) {
              issues.push({
                id: nextId(),
                severity: 'info',
                ruleId: 'naming-dictionary',
                tableId: table.id,
                columnId: col.id,
                message: `${table.name}.${col.name}: ${unknown.join(', ')}`,
              });
            }
          }
        }
      }
    }
  }

  // Rule 9: domain-circular-hierarchy — Domain hierarchy has circular references
  if (schema.domains && schema.domains.length > 0) {
    const hierarchy = validateHierarchy(schema.domains);
    for (const cycle of hierarchy.cycles) {
      const domainNames = cycle.map(id => {
        const d = schema.domains.find(dom => dom.id === id);
        return d?.name ?? id;
      });
      issues.push({
        id: nextId(),
        severity: 'error',
        ruleId: 'domain-circular-hierarchy',
        message: domainNames.join(' → '),
      });
    }
  }

  // identifier-too-long — a name the model gives is longer than the dialect takes
  // (names the export makes up are shortened to fit; these are written as they are)
  if (schema.dialect) {
    const limit = IDENTIFIER_LIMIT[schema.dialect];
    const label = schema.dialect === 'mssql' ? 'SQL Server' : schema.dialect === 'postgresql' ? 'PostgreSQL' : schema.dialect === 'mariadb' ? 'MariaDB' : schema.dialect === 'mysql' ? 'MySQL' : schema.dialect.toUpperCase();
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    for (const table of schema.tables) {
      const named: { what: string; name: string; columnId?: string }[] = [
        { what: 'table', name: table.name },
        ...table.columns.map((c) => ({ what: 'column', name: c.name, columnId: c.id })),
        ...table.foreignKeys.flatMap((fk) => (fk.name ? [{ what: 'FK', name: fk.name }] : [])),
        ...(table.uniqueKeys ?? []).flatMap((k) => (k.name ? [{ what: 'unique key', name: k.name }] : [])),
        ...(table.indexes ?? []).flatMap((k) => (k.name ? [{ what: 'index', name: k.name }] : [])),
      ];
      for (const n of named) {
        if (bytes(n.name) <= limit) continue;
        issues.push({
          id: nextId(),
          severity: 'warning',
          ruleId: 'identifier-too-long',
          tableId: table.id,
          ...(n.columnId ? { columnId: n.columnId } : {}),
          message: `${table.name}: ${n.what} ${n.name} is ${bytes(n.name)} bytes; ${label} takes at most ${limit}`,
        });
      }
    }
  }

  // mysql-unqualified-fk-target — MySQL looks an unqualified referenced table up in the
  // referencing table's database, so an FK from a table with a schema to one without fails
  if (schema.dialect === 'mysql' || schema.dialect === 'mariadb') {
    const dialect = schema.dialect;
    const named = (t: { schema?: string }) => !!t.schema && !isForeignDefaultSchema(t.schema, dialect);
    const byId = new Map(schema.tables.map((t) => [t.id, t]));
    for (const table of schema.tables) {
      if (!named(table)) continue;
      for (const fk of table.foreignKeys) {
        const ref = byId.get(fk.referencedTableId);
        if (!ref || named(ref)) continue;
        issues.push({
          id: nextId(),
          severity: 'warning',
          ruleId: 'mysql-unqualified-fk-target',
          tableId: table.id,
          message: `${table.schema}.${table.name} → ${ref.name}: ${dialect === 'mysql' ? 'MySQL' : 'MariaDB'} looks ${ref.name} up in ${table.schema}; put ${ref.name} in a schema`,
        });
      }
    }
  }

  // Rule: dialect-type-mismatch — Column type not native to selected DBMS
  if (schema.dialect) {
    const dialectTypes = new Set<string>(DIALECT_COLUMN_TYPES[schema.dialect]);
    for (const table of schema.tables) {
      for (const col of table.columns) {
        if (!dialectTypes.has(col.type)) {
          issues.push({
            id: nextId(),
            severity: 'warning',
            ruleId: 'dialect-type-mismatch',
            tableId: table.id,
            columnId: col.id,
            message: `${table.name}.${col.name}: ${col.type} is not native to ${schema.dialect.toUpperCase()}`,
          });
        }
      }
    }
  }

  return issues;
}
