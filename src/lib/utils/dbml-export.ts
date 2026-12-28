import type { ERDSchema, Column, Table, ReferentialAction } from '#lib/types/erd.ts';
import { UNSIGNED_TYPES } from '#lib/types/erd.ts';

export interface DBMLExportOptions {
  includeComments: boolean;
  includeForeignKeys: boolean;
  includeIndexes: boolean;
}

const DEFAULT_OPTIONS: DBMLExportOptions = {
  includeComments: true,
  includeForeignKeys: true,
  includeIndexes: true,
};

/** Map ERD ColumnType to DBML type string */
/** The DBML type name: one per model type, read back by the DBML import. */
function toDbmlType(col: Column): string {
  const n = col.length === 'MAX' ? 'MAX' : col.length;
  const sized = (name: string) => (n !== undefined ? `${name}(${n})` : name);
  switch (col.type) {
    case 'INT': return 'int';
    case 'BIGINT': return 'bigint';
    case 'SMALLINT': return 'smallint';
    case 'TINYINT': return 'tinyint';
    case 'MEDIUMINT': return 'mediumint';
    case 'VARCHAR': return sized('varchar');
    case 'NVARCHAR': return sized('nvarchar');
    case 'CHAR': return sized('char');
    case 'NCHAR': return sized('nchar');
    case 'TEXT': return 'text';
    case 'NTEXT': return 'ntext';
    case 'BOOLEAN': return 'boolean';
    case 'BIT': return 'bit';
    case 'DATE': return 'date';
    case 'TIME': return sized('time');
    case 'DATETIME': return sized('datetime');
    case 'TIMESTAMP': return sized('timestamp');
    // the PostgreSQL name: DBML tools (dbdiagram) read it
    case 'DATETIMEOFFSET': return sized('timestamptz');
    case 'YEAR': return 'year';
    case 'INTERVAL': return 'interval';
    case 'DECIMAL':
    case 'NUMERIC': {
      const name = col.type.toLowerCase();
      if (col.length && col.scale) return `${name}(${col.length},${col.scale})`;
      return col.length ? `${name}(${col.length})` : name;
    }
    case 'FLOAT': return 'float';
    case 'DOUBLE': return 'double';
    case 'REAL': return 'real';
    case 'MONEY': return 'money';
    case 'BINARY': return sized('binary');
    case 'VARBINARY': return sized('varbinary');
    case 'BLOB': return 'blob';
    case 'JSON': return 'json';
    case 'JSONB': return 'jsonb';
    case 'UUID': return 'uuid';
    default: return 'varchar';
  }
}

function formatRefAction(action: ReferentialAction): string {
  switch (action) {
    case 'CASCADE': return 'cascade';
    case 'SET NULL': return 'set null';
    case 'RESTRICT': return 'restrict';
    case 'NO ACTION': return 'no action';
    default: return 'no action';
  }
}

/** A DBML name: bare when a plain word, else in double quotes. */
const ident = (name: string) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
/** A DBML string: single quotes, \ and ' escaped. */
const dbmlString = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;

function qualifiedName(table: Table): string {
  return table.schema ? `${ident(table.schema)}.${ident(table.name)}` : ident(table.name);
}

/**
 * A model default in DBML: numbers, true/false/null bare; a SQL string
 * literal ('x', '' doubled) or bare text a DBML string; a function call or
 * keyword an expression in backticks.
 */
function dbmlDefault(dv: string): string {
  if (/^-?\d+(\.\d+)?$/.test(dv) || /^(true|false|null)$/i.test(dv)) return dv;
  if (/^'(?:[^']|'')*'$/.test(dv)) return dbmlString(dv.slice(1, -1).replace(/''/g, "'"));
  // a function call or a keyword (CURRENT_TIMESTAMP, SYSDATE …) is evaluated; any other bare text is a string
  if (/\(|^(?:current_\w+|localtime\w*|sysdate|systimestamp)$/i.test(dv)) return `\`${dv.replace(/`/g, '')}\``;
  return dbmlString(dv);
}

export function exportDBML(
  schema: ERDSchema,
  options?: Partial<DBMLExportOptions>,
): string {
  const opts: DBMLExportOptions = { ...DEFAULT_OPTIONS, ...options };
  const lines: string[] = [];
  const tableById = new Map<string, Table>();
  for (const t of schema.tables) tableById.set(t.id, t);

  // One enum per ENUM column, named after table and column (two tables' status columns differ)
  const enumNameOf = new Map<string, string>();
  const takenEnums = new Set<string>();
  for (const table of schema.tables) {
    for (const col of table.columns) {
      if (col.type !== 'ENUM' || !col.enumValues?.length) continue;
      let name = `${table.name}_${col.name}_enum`;
      for (let i = 2; takenEnums.has(name.toLowerCase()); i++) name = `${table.name}_${col.name}_enum${i}`;
      takenEnums.add(name.toLowerCase());
      enumNameOf.set(col.id, name);
      lines.push(`Enum ${ident(name)} {`);
      for (const v of new Set(col.enumValues)) lines.push(`  ${/^[A-Za-z_][A-Za-z0-9_]*$/.test(v) ? v : `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`}`);
      lines.push('}');
      lines.push('');
    }
  }

  // Output tables
  for (const table of schema.tables) {
    const qName = qualifiedName(table);
    lines.push(`Table ${qName} {`);

    for (const col of table.columns) {
      const settings: string[] = [];
      if (col.primaryKey) settings.push('pk');
      if (!col.nullable && !col.primaryKey) settings.push('not null');
      if (col.unique) settings.push('unique');
      if (col.autoIncrement) settings.push('increment');
      if (col.defaultValue !== undefined && col.defaultValue !== '') settings.push(`default: ${dbmlDefault(col.defaultValue)}`);
      if (opts.includeComments && col.comment) settings.push(`note: ${dbmlString(col.comment)}`);

      // Determine type
      let typeName: string;
      if (enumNameOf.has(col.id)) {
        typeName = ident(enumNameOf.get(col.id)!);
      } else {
        typeName = toDbmlType(col);
        // MySQL's UNSIGNED: a type of two words, quoted
        if (col.unsigned && UNSIGNED_TYPES.has(col.type)) typeName = `"${typeName} unsigned"`;
      }

      const settingsStr = settings.length > 0 ? ` [${settings.join(', ')}]` : '';
      lines.push(`  ${ident(col.name)} ${typeName}${settingsStr}`);
    }

    // Indexes
    if (opts.includeIndexes) {
      const hasIndexes =
        (table.uniqueKeys && table.uniqueKeys.length > 0) ||
        (table.indexes && table.indexes.length > 0);
      if (hasIndexes) {
        lines.push('');
        lines.push('  Indexes {');

        for (const uk of table.uniqueKeys || []) {
          const colNames = uk.columnIds
            .map((id) => table.columns.find((c) => c.id === id)?.name)
            .filter((n): n is string => !!n)
            .map(ident);
          if (colNames.length === 0) continue;

          const colStr = colNames.length === 1 ? colNames[0] : `(${colNames.join(', ')})`;
          const settings: string[] = ['unique'];
          if (uk.name) settings.push(`name: ${dbmlString(uk.name)}`);
          lines.push(`    ${colStr} [${settings.join(', ')}]`);
        }

        for (const idx of table.indexes || []) {
          const colNames = idx.columnIds
            .map((id) => table.columns.find((c) => c.id === id)?.name)
            .filter((n): n is string => !!n)
            .map(ident);
          if (colNames.length === 0) continue;

          const colStr = colNames.length === 1 ? colNames[0] : `(${colNames.join(', ')})`;
          const settings: string[] = [];
          if (idx.unique) settings.push('unique');
          if (idx.name) settings.push(`name: ${dbmlString(idx.name)}`);
          if (settings.length > 0) {
            lines.push(`    ${colStr} [${settings.join(', ')}]`);
          } else {
            lines.push(`    ${colStr}`);
          }
        }

        lines.push('  }');
      }
    }

    // the table's comment: a Note, which DBML tools show and the import reads back
    if (opts.includeComments && table.comment) lines.push(`  Note: ${dbmlString(table.comment)}`);
    lines.push('}');
    lines.push('');
  }

  // Output Ref statements
  if (opts.includeForeignKeys) {
    for (const table of schema.tables) {
      for (const fk of table.foreignKeys) {
        const refTable = tableById.get(fk.referencedTableId);
        if (!refTable) continue;

        const fromCols = fk.columnIds
          .map((id) => table.columns.find((c) => c.id === id)?.name)
          .filter((n): n is string => !!n)
          .map(ident);
        const toCols = fk.referencedColumnIds
          .map((id) => refTable.columns.find((c) => c.id === id)?.name)
          .filter((n): n is string => !!n)
          .map(ident);

        if (fromCols.length === 0 || toCols.length === 0) continue;

        const fromStr = fromCols.length === 1
          ? `${qualifiedName(table)}.${fromCols[0]}`
          : `${qualifiedName(table)}.(${fromCols.join(', ')})`;
        const toStr = toCols.length === 1
          ? `${qualifiedName(refTable)}.${toCols[0]}`
          : `${qualifiedName(refTable)}.(${toCols.join(', ')})`;

        const settings: string[] = [];
        if (fk.onDelete !== 'NO ACTION') settings.push(`delete: ${formatRefAction(fk.onDelete)}`);
        if (fk.onUpdate !== 'NO ACTION') settings.push(`update: ${formatRefAction(fk.onUpdate)}`);

        const settingsStr = settings.length > 0 ? ` [${settings.join(', ')}]` : '';
        lines.push(`Ref${fk.name ? ` ${ident(fk.name)}` : ''}: ${fromStr} > ${toStr}${settingsStr}`);
      }
    }
  }

  return lines.join('\n').trim() + '\n';
}
