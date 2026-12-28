/** Rules for the DBMS the project targets: only with a dialect selected. */
import { DIALECT_COLUMN_TYPES } from '#lib/types/erd.ts';
import { IDENTIFIER_LIMIT, isForeignDefaultSchema } from '#lib/utils/ddl-export.ts';
import type { LintRule, Issue } from './types';

/** identifier-too-long — a name the model gives is longer than the dialect takes (names the export makes up are shortened to fit; these are written as they are) */
export const identifierTooLong: LintRule = ({ schema }) => {
  const issues: Issue[] = [];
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
          severity: 'warning',
          ruleId: 'identifier-too-long',
          tableId: table.id,
          ...(n.columnId ? { columnId: n.columnId } : {}),
          message: `${table.name}: ${n.what} ${n.name} is ${bytes(n.name)} bytes; ${label} takes at most ${limit}`,
        });
      }
    }
  }
  return issues;
};

/** mysql-unqualified-fk-target — MySQL looks an unqualified referenced table up in the referencing table's database, so an FK from a table with a schema to one without fails */
export const mysqlUnqualifiedFkTarget: LintRule = ({ schema }) => {
  const issues: Issue[] = [];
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
          severity: 'warning',
          ruleId: 'mysql-unqualified-fk-target',
          tableId: table.id,
          message: `${table.schema}.${table.name} → ${ref.name}: ${dialect === 'mysql' ? 'MySQL' : 'MariaDB'} looks ${ref.name} up in ${table.schema}; put ${ref.name} in a schema`,
        });
      }
    }
  }
  return issues;
};

/** dialect-type-mismatch — Column type not native to selected DBMS */
export const dialectTypeMismatch: LintRule = ({ schema }) => {
  const issues: Issue[] = [];
  if (schema.dialect) {
    const dialectTypes = new Set<string>(DIALECT_COLUMN_TYPES[schema.dialect]);
    for (const table of schema.tables) {
      for (const col of table.columns) {
        if (!dialectTypes.has(col.type)) {
          issues.push({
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
};
