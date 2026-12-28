// The node-sql-parser AST of a CREATE TABLE as an ERD table: types, defaults, inline and ALTER TABLE keys.
import type { Column, ColumnType, Dialect, ForeignKey, ReferentialAction, Table, UniqueKey } from '#lib/types/erd.ts';
import { COLUMN_TYPES, UNSIGNED_TYPES } from '#lib/types/erd.ts';
import { generateId } from '#lib/utils/common.ts';
import { parseRefAction } from './ddl-import-types';
import type { DDLImportMessages } from './ddl-import-types';
import { IMPORT_GRID_COLS, IMPORT_GRID_GAP_X, IMPORT_GRID_GAP_Y, IMPORT_GRID_OFFSET } from '#lib/constants/layout.ts';

// ─── Type normalization ──────────────────────────────────────────────

export function normalizeType(raw: string): ColumnType {
  return normalizeTypeInternal(raw).type;
}

function normalizeTypeInternal(raw: string): { type: ColumnType; warning?: { original: string; normalized: string } } {
  const upper = raw.toUpperCase().trim();

  // MSSQL (MAX) types
  if (upper.includes('(MAX)')) {
    if (upper.startsWith('NVARCHAR') || upper.startsWith('NCHAR')) return { type: 'NTEXT' };
    return { type: 'TEXT' };
  }

  const base = upper.replace(/\s*\([^)]*\)/, '').trim();

  // PostgreSQL arrays (text[], integer[][]) have no ERD equivalent: keep the element type
  if (/\[\s*\d*\s*\]$/.test(base)) {
    const element = normalizeTypeInternal(base.replace(/(\[\s*\d*\s*\])+$/, ''));
    return { type: element.type, warning: { original: raw.trim(), normalized: element.type } };
  }

  if (base === 'SERIAL') return { type: 'INT' };
  if (base === 'BIGSERIAL') return { type: 'BIGINT' };
  if (base === 'SMALLSERIAL') return { type: 'SMALLINT' };
  if (base === 'INTEGER') return { type: 'INT' };
  if (base === 'TINYTEXT' || base === 'MEDIUMTEXT' || base === 'LONGTEXT') return { type: 'TEXT' };
  if (base === 'TINYBLOB' || base === 'MEDIUMBLOB' || base === 'LONGBLOB') return { type: 'BLOB' };
  if (base === 'BOOL') return { type: 'BOOLEAN' };
  if (base === 'DATETIME') return { type: 'DATETIME' };
  if (base === 'TIMESTAMP' || base === 'DATETIME2') return { type: 'TIMESTAMP' };
  // PostgreSQL's timestamptz is TIMESTAMP WITH TIME ZONE
  if (base === 'TIMESTAMPTZ') return { type: 'DATETIMEOFFSET' };
  if (base === 'DATETIMEOFFSET') return { type: 'DATETIMEOFFSET' };
  if (base === 'YEAR') return { type: 'YEAR' };
  if (base === 'INTERVAL' || base.startsWith('INTERVAL ')) return { type: 'INTERVAL' };
  if (base === 'MONEY' || base === 'SMALLMONEY') return { type: 'MONEY' };
  if (base === 'DOUBLE PRECISION') return { type: 'DOUBLE' };
  if (base === 'JSONB') return { type: 'JSONB' };
  if (base === 'IMAGE' || base === 'BYTEA') return { type: 'BLOB' };
  if (base === 'CHARACTER VARYING' || base === 'NVARCHAR2') return { type: 'VARCHAR' };
  if (base === 'VARCHAR2') return { type: 'VARCHAR' };
  if (base === 'NVARCHAR') return { type: 'NVARCHAR' };
  if (base === 'NCHAR') return { type: 'NCHAR' };
  if (base === 'NTEXT') return { type: 'NTEXT' };
  if (base === 'CHARACTER') return { type: 'CHAR' };
  if (base === 'UNIQUEIDENTIFIER') return { type: 'UUID' };
  if (base === 'NUMBER') return { type: 'DECIMAL' };
  if (base === 'CLOB' || base === 'NCLOB' || base === 'LONG') return { type: 'TEXT' };
  if (base === 'RAW') return { type: 'VARBINARY' };
  if (base === 'BINARY_DOUBLE') return { type: 'DOUBLE' };
  if (base === 'BINARY_FLOAT') return { type: 'FLOAT' };
  if (base === 'ENUM') return { type: 'ENUM' };

  if ((COLUMN_TYPES as readonly string[]).includes(base)) return { type: base as ColumnType };
  return { type: 'VARCHAR', warning: { original: raw.trim(), normalized: 'VARCHAR' } };
}

// ─── AST helpers ─────────────────────────────────────────────────────

function extractColumnName(col: any): string {
  if (typeof col === 'string') return col;
  if (col?.expr?.value) return col.expr.value;
  if (col?.value) return col.value;
  return String(col);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractDefaultValue(def: any): string | undefined {
  if (!def) return undefined;
  const val = def.value;
  if (!val) return undefined;
  if (val.type === 'number') return String(val.value);
  if (val.type === 'single_quote_string') return `'${val.value}'`;
  // DEFAULT NULL is what a nullable column has anyway (mysqldump writes it on every one)
  if (val.type === 'null') return undefined;
  if (val.type === 'bool') return val.value ? 'TRUE' : 'FALSE';
  // bare keyword such as Oracle SYSDATE / CURRENT_USER parsed as a column reference
  if (val.type === 'column_ref' && !val.table) {
    const name = val.column?.expr?.value ?? val.column;
    if (typeof name === 'string') return name;
  }
  // PostgreSQL casts: '{}'::jsonb, 'new'::order_status → keep the value
  if (val.type === 'cast' && val.expr) return extractDefaultValue({ value: val.expr });
  if (val.type === 'function') {
    // e.g. getdate(), CURRENT_TIMESTAMP(), NOW()
    const funcName = val.name?.name?.[0]?.value ?? val.name?.value ?? 'UNKNOWN';
    const args = val.args?.value;
    if (args && args.length > 0) {
      return `${funcName}(${args.map((a: any) => extractDefaultValue({ value: a }) ?? a.value ?? a).join(', ')})`;
    }
    // SQL-standard niladic functions are written without parentheses
    // (PostgreSQL and SQLite reject CURRENT_TIMESTAMP())
    if (/^(?:current_timestamp|current_date|current_time|localtimestamp|localtime)$/i.test(funcName)) return funcName.toUpperCase();
    return `${funcName}()`;
  }
  if (typeof val.value === 'string') return val.value;
  if (typeof val.value === 'number') return String(val.value);
  // Fallback: avoid [object Object]
  if (val.value !== undefined && val.value !== null) return String(val.value);
  return undefined;
}

function getUniqueName(name: string, existing: string[]): string {
  if (!existing.includes(name)) return name;
  let i = 1;
  while (existing.includes(`${name}_${i}`)) i++;
  return `${name}_${i}`;
}

export interface ParsedFK {
  columnNames: string[];
  refTableName: string;
  refColumnNames: string[];
  onDelete: ReferentialAction;
  onUpdate: ReferentialAction;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractFKFromRefDef(refDef: any, fkColumns: any[]): ParsedFK | null {
  if (!refDef) return null;
  // Skip ON UPDATE CURRENT_TIMESTAMP() — parser puts it in reference_definition
  // but without a table reference, it's not a real FK
  if (!refDef.table?.[0]?.table) return null;
  const refTable = refDef.table[0].table;
  const refCols = refDef.definition ?? [];
  let onDelete: ReferentialAction = 'NO ACTION';
  let onUpdate: ReferentialAction = 'NO ACTION';
  if (refDef.on_action) {
    for (const act of refDef.on_action) {
      const val = act.value?.value ?? '';
      if (act.type === 'on delete') onDelete = parseRefAction(val);
      if (act.type === 'on update') onUpdate = parseRefAction(val);
    }
  }
  const columnNames: string[] = [];
  const refColumnNames: string[] = [];
  for (let i = 0; i < fkColumns.length; i++) {
    columnNames.push(extractColumnName(fkColumns[i]?.column ?? fkColumns[i]));
    refColumnNames.push(extractColumnName(refCols[i]?.column ?? refCols[i]));
  }
  return { columnNames, refTableName: refTable, refColumnNames, onDelete, onUpdate };
}

// ─── Step 2: Collect ALTER TABLE FK/UQ and COMMENT ON ────────────────

interface AlterConstraints {
  alterFKMap: Map<string, ParsedFK[]>;
  alterUQMap: Map<string, { columns: string[]; name?: string }[]>;
  tableComments: Map<string, string>;
  colComments: Map<string, Map<string, string>>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function collectAlterConstraints(stmts: any[]): AlterConstraints {
  const alterFKMap = new Map<string, ParsedFK[]>();
  const alterUQMap = new Map<string, { columns: string[]; name?: string }[]>();
  const tableComments = new Map<string, string>();
  const colComments = new Map<string, Map<string, string>>();

  for (const stmt of stmts) {
    // ALTER TABLE ... ADD CONSTRAINT FOREIGN KEY / UNIQUE
    if (stmt.type === 'alter' && (stmt.keyword === 'table' || stmt.table)) {
      const tName = stmt.table?.[0]?.table ?? '';
      if (stmt.expr) {
        for (const expr of stmt.expr) {
          const ct = expr.create_definitions?.constraint_type?.toUpperCase() ?? '';
          if (expr.action === 'add' && ct === 'FOREIGN KEY') {
            const fkDefs = expr.create_definitions.definition ?? [];
            const fk = extractFKFromRefDef(expr.create_definitions.reference_definition, fkDefs);
            if (fk) {
              const existing = alterFKMap.get(tName) ?? [];
              existing.push(fk);
              alterFKMap.set(tName, existing);
            }
          } else if (expr.action === 'add' && ct.includes('UNIQUE')) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const uqCols = (expr.create_definitions.definition ?? []).map((d: any) => extractColumnName(d.column));
            const uqName = expr.create_definitions.constraint?.length > 0 ? expr.create_definitions.constraint : undefined;
            if (uqCols.length >= 2) {
              const existing = alterUQMap.get(tName) ?? [];
              existing.push({ columns: uqCols, name: uqName });
              alterUQMap.set(tName, existing);
            }
          }
        }
      }
    }

    // COMMENT ON TABLE / COMMENT ON COLUMN (PostgreSQL)
    if (stmt.type === 'comment') {
      const target = stmt.target;
      const commentVal = String(stmt.expr?.expr?.value ?? '').replace(/''/g, "'");
      if (target?.type === 'table') {
        const tName = target.name?.table ?? '';
        if (tName) tableComments.set(tName, commentVal);
      } else if (target?.type === 'column') {
        const tName = target.name?.table ?? '';
        const cName = extractColumnName(target.name?.column);
        if (tName && cName) {
          if (!colComments.has(tName)) colComments.set(tName, new Map());
          colComments.get(tName)!.set(cName, commentVal);
        }
      }
    }
  }

  return { alterFKMap, alterUQMap, tableComments, colComments };
}

// ─── Step 3: Build Table from CREATE TABLE AST ──────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function buildTableFromCreateStmt(
  stmt: any,
  dialect: Dialect,
  tableIdx: number,
  existingNames: string[],
  alterConstraints: AlterConstraints,
  checkConstraints: Map<string, Map<string, string>>,
  warnings: string[],
): Table & { _parsedFKs?: ParsedFK[] } {
  const rawTableName = stmt.table?.[0]?.table ?? 'unknown';
  let rawSchemaName: string | undefined = stmt.table?.[0]?.db || undefined;
  if (dialect === 'sqlite' && rawSchemaName === 'main') rawSchemaName = undefined;
  const tableName = getUniqueName(rawTableName, existingNames);
  existingNames.push(tableName);

  const columns: Column[] = [];
  const primaryKeys: string[] = [];
  const uniqueColumns: string[] = [];
  const compositeUniqueGroups: { columns: string[]; name?: string }[] = [];
  const foreignKeys: ParsedFK[] = [];
  const defs = stmt.create_definitions ?? [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const def of defs) {
    if (def.resource === 'column') {
      const colName = extractColumnName(def.column?.column);
      if (/^(unique|primary|foreign|constraint|check|index|references)$/i.test(colName)) continue;
      // 'key' without a real data type is a MySQL KEY index — skip it
      if (/^key$/i.test(colName) && !def.definition?.dataType) continue;
      const rawType = def.definition?.dataType ?? 'VARCHAR';
      const length = def.definition?.length ?? undefined;
      const scale = def.definition?.scale ?? undefined;
      const normalized = normalizeTypeInternal(rawType);
      const withTimeZone = rawType.toUpperCase() === 'TIMESTAMP' && def.definition?.suffix?.join(' ').toUpperCase() === 'WITH TIME ZONE';
      const { warning } = normalized;
      const type = withTimeZone ? 'DATETIMEOFFSET' : normalized.type;
      if (warning) {
        warnings.push(`Type: ${warning.original} → ${warning.normalized} (${tableName}.${colName})`);
      }
      const nullable = def.nullable?.type !== 'not null';
      const isPK = !!def.primary_key;
      const isUnique = !!def.unique;
      const autoInc = !!def.auto_increment || !!def.identity ||
        rawType.toUpperCase() === 'SERIAL' ||
        rawType.toUpperCase() === 'BIGSERIAL' ||
        rawType.toUpperCase() === 'SMALLSERIAL';
      const defaultValue = extractDefaultValue(def.default_val);

      let comment: string | undefined;
      if (def.comment?.value?.value) {
        comment = String(def.comment.value.value).replace(/''/g, "'");
      }

      if (isPK) primaryKeys.push(colName);

      const col: Column = {
        id: generateId(),
        name: colName,
        type,
        nullable: isPK ? false : nullable,
        primaryKey: isPK,
        unique: isUnique,
        autoIncrement: autoInc,
      };
      if (type === 'ENUM') {
        col.enumValues = def.definition?.expr?.value?.map((entry: { value: string }) => entry.value.replace(/''/g, "'"));
      }
      if (length !== undefined) col.length = length;
      if (scale !== undefined) col.scale = scale;
      // MySQL / MariaDB: INT UNSIGNED [ZEROFILL]
      if (def.definition?.suffix?.some((x: unknown) => String(x).toUpperCase() === 'UNSIGNED') && UNSIGNED_TYPES.has(type)) col.unsigned = true;
      if (defaultValue !== undefined) col.defaultValue = defaultValue;
      if (comment) col.comment = comment;

      columns.push(col);

      // Inline REFERENCES (SQLite)
      if (def.reference_definition) {
        const fk = extractFKFromRefDef(def.reference_definition, [{ column: colName }]);
        if (fk) foreignKeys.push(fk);
      }
    } else if (def.resource === 'constraint') {
      const ct = def.constraint_type?.toUpperCase() ?? '';
      if (ct === 'PRIMARY KEY') {
        for (const d of def.definition ?? []) {
          primaryKeys.push(extractColumnName(d.column));
        }
      } else if (ct.includes('UNIQUE')) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const uqCols = (def.definition ?? []).map((d: any) => extractColumnName(d.column));
        const uqName = def.constraint?.length > 0 ? def.constraint : undefined;
        if (uqCols.length >= 2) {
          compositeUniqueGroups.push({ columns: uqCols, name: uqName });
        } else {
          for (const c of uqCols) {
            uniqueColumns.push(c);
          }
        }
      } else if (ct === 'FOREIGN KEY') {
        const fkCols = def.definition ?? [];
        const fk = extractFKFromRefDef(def.reference_definition, fkCols);
        if (fk) foreignKeys.push(fk);
      }
    }
  }

  // Apply table-level PK/UNIQUE to columns
  for (const col of columns) {
    if (primaryKeys.includes(col.name)) {
      col.primaryKey = true;
      col.nullable = false;
    }
    if (uniqueColumns.includes(col.name)) col.unique = true;
  }

  // Table comment from table_options (MySQL/MariaDB)
  let tableComment: string | undefined;
  if (stmt.table_options) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const opt of stmt.table_options) {
      if (opt.keyword === 'comment' && opt.value) {
        tableComment = opt.value.replace(/^'|'$/g, '').replace(/''/g, "'");
      }
    }
  }

  // PostgreSQL COMMENT ON TABLE override
  if (alterConstraints.tableComments.has(rawTableName)) {
    tableComment = alterConstraints.tableComments.get(rawTableName);
  }

  // PostgreSQL COMMENT ON COLUMN
  const colCmts = alterConstraints.colComments.get(rawTableName);
  if (colCmts) {
    for (const col of columns) {
      const c = colCmts.get(col.name);
      if (c) col.comment = c;
    }
  }

  // Apply CHECK constraints extracted from raw SQL
  const colChecks = checkConstraints.get(rawTableName);
  if (colChecks) {
    for (const col of columns) {
      const check = colChecks.get(col.name);
      if (check) col.check = check;
    }
  }

  // Merge ALTER TABLE FKs
  const alterFKs = alterConstraints.alterFKMap.get(rawTableName) ?? [];
  foreignKeys.push(...alterFKs);

  // Merge ALTER TABLE UQs
  const alterUQs = alterConstraints.alterUQMap.get(rawTableName) ?? [];
  compositeUniqueGroups.push(...alterUQs);

  const gridCol = tableIdx % IMPORT_GRID_COLS;
  const gridRow = Math.floor(tableIdx / IMPORT_GRID_COLS);

  // Resolve composite unique keys (deduplicate by sorted column set)
  const uniqueKeys: UniqueKey[] = [];
  const seenUQColSets = new Set<string>();
  for (const group of compositeUniqueGroups) {
    const colIds = group.columns
      .map((name) => columns.find((c) => c.name === name)?.id)
      .filter((id): id is string => !!id);
    if (colIds.length >= 2) {
      const key = [...colIds].sort().join(',');
      if (seenUQColSets.has(key)) continue;
      seenUQColSets.add(key);
      uniqueKeys.push({
        id: generateId(),
        columnIds: colIds,
        name: group.name,
      });
    }
  }

  return {
    id: generateId(),
    name: tableName,
    columns,
    foreignKeys: [],
    uniqueKeys,
    indexes: [],
    position: { x: IMPORT_GRID_OFFSET + gridCol * IMPORT_GRID_GAP_X, y: IMPORT_GRID_OFFSET + gridRow * IMPORT_GRID_GAP_Y },
    comment: tableComment,
    ...(rawSchemaName ? { schema: rawSchemaName } : {}),
    _parsedFKs: foreignKeys,
  };
}

// ─── Step 4: Resolve foreign keys (second pass) ─────────────────────

export function resolveParsedForeignKeys(tables: (Table & { _parsedFKs?: ParsedFK[] })[], errors: string[], msg: DDLImportMessages): void {
  for (const table of tables) {
    const parsedFKs = table._parsedFKs ?? [];
    delete table._parsedFKs;

    for (const fkDef of parsedFKs) {
      const refTable = tables.find((t) => t.name === fkDef.refTableName);
      if (!refTable) {
        errors.push(msg.fkResolveFailed({ detail: `${table.name}.(${fkDef.columnNames.join(', ')}) → ${fkDef.refTableName}` }));
        continue;
      }
      const columnIds: string[] = [];
      const referencedColumnIds: string[] = [];
      let valid = true;
      for (let i = 0; i < fkDef.columnNames.length; i++) {
        const srcCol = table.columns.find((c) => c.name === fkDef.columnNames[i]);
        const refCol = refTable.columns.find((c) => c.name === fkDef.refColumnNames[i]);
        if (!srcCol || !refCol) {
          errors.push(msg.fkResolveFailed({ detail: `${table.name}.${fkDef.columnNames[i]} → ${fkDef.refTableName}.${fkDef.refColumnNames[i]}` }));
          valid = false;
          break;
        }
        columnIds.push(srcCol.id);
        referencedColumnIds.push(refCol.id);
      }
      if (!valid) continue;
      const fk: ForeignKey = {
        id: generateId(),
        columnIds,
        referencedTableId: refTable.id,
        referencedColumnIds,
        onDelete: fkDef.onDelete,
        onUpdate: fkDef.onUpdate,
      };
      table.foreignKeys.push(fk);
    }
  }
}
