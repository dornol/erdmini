import type { Column, ColumnLength, ColumnType, ReferentialAction, Table, UniqueKey, TableIndex } from '$lib/types/erd';
import { UNSIGNED_TYPES } from '$lib/types/erd';
import { supportsMaxLength } from './column-length';
import type { ImportResult } from '$lib/utils/ddl-import-types';
import { generateId } from '$lib/utils/common';
import { IMPORT_GRID_COLS, IMPORT_GRID_GAP_X, IMPORT_GRID_GAP_Y, IMPORT_GRID_OFFSET } from '$lib/constants/layout';

export interface DBMLImportMessages {
  noTables: () => string;
  noPkWarning: (params: { table: string }) => string;
  fkResolveFailed: (params: { detail: string }) => string;
}

const DEFAULT_MESSAGES: DBMLImportMessages = {
  noTables: () => 'No table definitions found.',
  noPkWarning: ({ table }) => `Table ${table} has no primary key.`,
  fkResolveFailed: ({ detail }) => `FK resolve failed: ${detail}`,
};

// DBML type → ERD ColumnType
const DBML_TYPE_MAP: Record<string, ColumnType> = {
  int: 'INT',
  integer: 'INT',
  bigint: 'BIGINT',
  smallint: 'SMALLINT',
  tinyint: 'TINYINT',
  mediumint: 'MEDIUMINT',
  int2: 'SMALLINT',
  int4: 'INT',
  int8: 'BIGINT',
  bit: 'BIT',
  time: 'TIME',
  varchar: 'VARCHAR',
  char: 'CHAR',
  text: 'TEXT',
  // names the DBML export writes for SQL Server-style types
  nvarchar: 'NVARCHAR',
  nchar: 'NCHAR',
  ntext: 'NTEXT',
  money: 'MONEY',
  datetimeoffset: 'DATETIMEOFFSET',
  year: 'YEAR',
  interval: 'INTERVAL',
  varbinary: 'VARBINARY',
  binary: 'BINARY',
  blob: 'BLOB',
  bytea: 'BLOB',
  bool: 'BOOLEAN',
  boolean: 'BOOLEAN',
  date: 'DATE',
  datetime: 'DATETIME',
  timestamp: 'TIMESTAMP',
  timestamptz: 'DATETIMEOFFSET',
  decimal: 'DECIMAL',
  numeric: 'NUMERIC',
  float: 'FLOAT',
  float4: 'REAL',
  float8: 'DOUBLE',
  real: 'REAL',
  double: 'DOUBLE',
  json: 'JSON',
  jsonb: 'JSONB',
  uuid: 'UUID',
  enum: 'ENUM',
  serial: 'INT',
  bigserial: 'BIGINT',
};

function normalizeType(raw: string): { type: ColumnType; length?: ColumnLength; scale?: number } {
  // Handle type(length), type(MAX) or type(precision,scale)
  const match = raw.match(/^(\w+)\s*(?:\((\d+|max)(?:\s*,\s*(\d+))?\))?$/i);
  if (!match) return { type: 'VARCHAR' };

  const typeName = match[1].toLowerCase();
  const mappedType = DBML_TYPE_MAP[typeName] ?? 'VARCHAR';
  const length: ColumnLength | undefined = !match[2] ? undefined
    : /^max$/i.test(match[2]) ? (supportsMaxLength(mappedType) ? 'MAX' : undefined)
    : parseInt(match[2]);
  const scale = match[3] ? parseInt(match[3]) : undefined;

  // serial/bigserial imply auto-increment (handled in column parsing)
  return { type: mappedType, length, scale };
}

interface ParsedRef {
  fromTable: string;
  fromColumns: string[];
  toTable: string;
  toColumns: string[];
  onDelete: ReferentialAction;
  onUpdate: ReferentialAction;
  name?: string;
}

interface TableAlias {
  name: string;
  alias: string;
}

/** A DBML name: a word or "a quoted name" (\" and \\ escaped). */
const QID = String.raw`(?:"(?:[^"\\]|\\.)*"|[\w$]+)`;
/** A name with its schema: name, schema.name, "a schema"."a name" */
const QNAME = String.raw`${QID}(?:\s*\.\s*${QID})*`;

/** A name as written, without its quotes. */
function unquote(raw: string): string {
  const t = raw.trim();
  return /^"[\s\S]*"$/.test(t) ? t.slice(1, -1).replace(/\\(.)/g, '$1') : t;
}

/**
 * Split on a separator outside strings, quoted names, `expressions` and parentheses.
 * ("a.b"."c" on '.', (x, "y,z") on ',')
 */
function splitOutside(text: string, sep: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += text[j] === '\\' && ch !== '`' ? 2 : 1;
      current += text.slice(i, j + 1);
      i = j;
    } else if (ch === '(') { depth++; current += ch; }
    else if (ch === ')') { depth--; current += ch; }
    else if (ch === sep && depth === 0) { parts.push(current); current = ''; }
    else current += ch;
  }
  parts.push(current);
  return parts;
}

/** The [settings] that end a line, found outside strings: [note: 'a ] b'] */
function trailingSettings(line: string): { before: string; settings: string } {
  const t = line.trim();
  if (!t.endsWith(']')) return { before: t, settings: '' };
  let depth = 0;
  for (let i = t.length - 1; i >= 0; i--) {
    const ch = t[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i - 1;
      while (j >= 0 && !(t[j] === ch && t[j - 1] !== '\\')) j--;
      i = j;
    } else if (ch === ']') depth++;
    else if (ch === '[' && --depth === 0) return { before: t.slice(0, i).trim(), settings: t.slice(i + 1, -1) };
  }
  return { before: t, settings: '' };
}

/** DBML without its // and /* *\/ comments; strings, '''notes''' and quoted names kept. */
function stripDbmlComments(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    if (source.startsWith("'''", i)) {
      const end = source.indexOf("'''", i + 3);
      const stop = end === -1 ? source.length : end + 3;
      out += source.slice(i, stop);
      i = stop;
    } else if (source[i] === "'" || source[i] === '"' || source[i] === '`') {
      const q = source[i];
      let j = i + 1;
      while (j < source.length && source[j] !== q && source[j] !== '\n') j += source[j] === '\\' && q !== '`' ? 2 : 1;
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (source.startsWith('//', i)) {
      const end = source.indexOf('\n', i);
      i = end === -1 ? source.length : end;
    } else if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
    } else {
      out += source[i++];
    }
  }
  return out;
}

/** "schema"."table" → its parts, unquoted. */
const nameParts = (raw: string) => splitOutside(raw.trim(), '.').map(unquote);

/**
 * Import DBML source into ERD tables.
 *
 * Supports:
 * - Table definitions with schema prefix
 * - Column settings [pk, not null, unique, increment, default, note, ref]
 * - Enum blocks
 * - Ref statements (standalone and inline)
 * - Indexes blocks
 * - Table aliases
 * - Single-line comments (//)
 * - Table groups (Table ... [headercolor: ...])
 */
export function importDBML(
  source: string,
  messages?: Partial<DBMLImportMessages>,
): ImportResult {
  const msg: DBMLImportMessages = { ...DEFAULT_MESSAGES, ...messages };
  const errors: string[] = [];
  const warnings: string[] = [];

  // Strip single-line comments and multi-line comments
  const cleaned = stripDbmlComments(source);

  // Collect enums: Enum name { val1\n val2 }
  const enums = new Map<string, string[]>();
  const enumRegex = new RegExp(String.raw`Enum\s+(${QNAME})\s*\{([^}]*)\}`, 'gi');
  let enumMatch;
  while ((enumMatch = enumRegex.exec(cleaned)) !== null) {
    const enumName = nameParts(enumMatch[1]).join('.');
    const body = enumMatch[2];
    const values: string[] = [];
    for (const line of body.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // Value can be: val [note: 'text']
      const valMatch = trimmed.match(new RegExp(`^${QID}`));
      if (valMatch) values.push(unquote(valMatch[0]));
    }
    enums.set(enumName, values);
    enums.set(enumName.toLowerCase(), values);
  }

  // Collect table aliases
  const aliases: TableAlias[] = [];

  // Parse tables
  const tables: Table[] = [];
  const tableByName = new Map<string, Table>();
  const pendingRefs: ParsedRef[] = [];

  // Match Table blocks: Table schema.name as alias { ... }
  // Use a manual approach for nested braces
  const tableStarts: { fullName: string; alias?: string; bodyStart: number }[] = [];
  // Table schema.name as alias [headercolor: #abc] {
  const tableRegex = new RegExp(String.raw`\bTable\s+(${QNAME})(?:\s+as\s+(${QID}))?\s*(?:\[[^\]]*\])?\s*\{`, 'gi');
  let tMatch;
  while ((tMatch = tableRegex.exec(cleaned)) !== null) {
    tableStarts.push({
      fullName: tMatch[1],
      alias: tMatch[2] && unquote(tMatch[2]),
      bodyStart: tMatch.index + tMatch[0].length,
    });
  }

  for (const ts of tableStarts) {
    const body = extractBlock(cleaned, ts.bodyStart);
    if (body === null) {
      errors.push(`Failed to parse table block for ${ts.fullName}`);
      continue;
    }

    // Parse schema.name
    let schema: string | undefined;
    let tableName: string;
    const parts = nameParts(ts.fullName);
    if (parts.length > 1) {
      schema = parts[0];
      tableName = parts.slice(1).join('.');
    } else {
      tableName = parts[0];
    }

    if (ts.alias) {
      aliases.push({ name: tableName, alias: ts.alias });
    }

    const tableId = generateId();
    const columns: Column[] = [];
    const uniqueKeys: UniqueKey[] = [];
    const indexes: TableIndex[] = [];
    let tableNote: string | undefined;

    // Split body into sections: columns before Indexes/Note blocks
    const sections = splitTableBody(body);

    // Parse columns
    const serialColIds: string[] = [];
    for (const line of sections.columnLines) {
      const parsed = parseColumnLine(line, enums, tableId, tableName, pendingRefs, warnings);
      if (parsed) {
        columns.push(parsed.column);
        if (parsed.isSerial) serialColIds.push(parsed.column.id);
      }
    }

    // Parse indexes block
    if (sections.indexesBody) {
      parseIndexesBlock(sections.indexesBody, columns, uniqueKeys, indexes);
    }

    // Parse note
    if (sections.noteBody) {
      tableNote = sections.noteBody;
    }

    // Serial columns: auto-promote to PK if no explicit PK exists
    if (serialColIds.length > 0 && !columns.some((c) => c.primaryKey)) {
      for (const col of columns) {
        if (serialColIds.includes(col.id)) {
          col.primaryKey = true;
          col.nullable = false;
        }
      }
    }

    if (!columns.some((c) => c.primaryKey) && columns.length > 0) {
      warnings.push(msg.noPkWarning({ table: tableName }));
    }

    const idx = tables.length;
    const table: Table = {
      id: tableId,
      name: tableName,
      columns,
      foreignKeys: [],
      uniqueKeys,
      indexes,
      position: {
        x: (idx % IMPORT_GRID_COLS) * IMPORT_GRID_GAP_X + IMPORT_GRID_OFFSET,
        y: Math.floor(idx / IMPORT_GRID_COLS) * IMPORT_GRID_GAP_Y + IMPORT_GRID_OFFSET,
      },
      ...(schema ? { schema } : {}),
      ...(tableNote ? { comment: tableNote } : {}),
    };

    tables.push(table);
    tableByName.set(tableName.toLowerCase(), table);
    if (ts.alias) {
      tableByName.set(ts.alias.toLowerCase(), table);
    }
    if (schema) {
      tableByName.set(`${schema}.${tableName}`.toLowerCase(), table);
    }
  }

  // Parse standalone Ref statements
  const refRegex = /Ref(?:\s+(\w+|"(?:[^"\\]|\\.)*"))?\s*:\s*([^\n{]+?)(?:\s*\[([^\]]*)\])?\s*(?:\n|$)/gi;
  let rMatch;
  while ((rMatch = refRegex.exec(cleaned)) !== null) {
    const refBody = rMatch[2].trim();
    const settings = rMatch[3] || '';
    const parsed = parseRefExpression(refBody, settings);
    if (parsed) {
      const name = rMatch[1]?.replace(/^"|"$/g, '').replace(/\\(.)/g, '$1');
      if (name) parsed.name = name;
      pendingRefs.push(parsed);
    }
  }

  // Resolve FKs
  for (const ref of pendingRefs) {
    const fromTable = resolveTable(ref.fromTable, tableByName, aliases);
    const toTable = resolveTable(ref.toTable, tableByName, aliases);

    if (!fromTable || !toTable) {
      warnings.push(
        msg.fkResolveFailed({
          detail: `${ref.fromTable}.${ref.fromColumns.join(',')} → ${ref.toTable}.${ref.toColumns.join(',')}`,
        }),
      );
      continue;
    }

    const fromColIds: string[] = [];
    const toColIds: string[] = [];
    let resolved = true;

    for (const colName of ref.fromColumns) {
      const col = fromTable.columns.find((c) => c.name.toLowerCase() === colName.toLowerCase());
      if (!col) {
        resolved = false;
        break;
      }
      fromColIds.push(col.id);
    }

    for (const colName of ref.toColumns) {
      const col = toTable.columns.find((c) => c.name.toLowerCase() === colName.toLowerCase());
      if (!col) {
        resolved = false;
        break;
      }
      toColIds.push(col.id);
    }

    if (!resolved) {
      warnings.push(
        msg.fkResolveFailed({
          detail: `${ref.fromTable}.${ref.fromColumns.join(',')} → ${ref.toTable}.${ref.toColumns.join(',')}`,
        }),
      );
      continue;
    }

    fromTable.foreignKeys.push({
      id: generateId(),
      columnIds: fromColIds,
      referencedTableId: toTable.id,
      referencedColumnIds: toColIds,
      onDelete: ref.onDelete,
      onUpdate: ref.onUpdate,
      ...(ref.name ? { name: ref.name } : {}),
    });
  }

  if (tables.length === 0) {
    errors.push(msg.noTables());
  }

  return { tables, errors, warnings };
}

function resolveTable(
  name: string,
  tableByName: Map<string, Table>,
  aliases: TableAlias[],
): Table | undefined {
  const lower = name.toLowerCase();
  if (tableByName.has(lower)) return tableByName.get(lower);

  // Try alias
  const alias = aliases.find((a) => a.alias.toLowerCase() === lower);
  if (alias) return tableByName.get(alias.name.toLowerCase());

  return undefined;
}

/** Extract a brace-delimited block starting after the opening brace. */
function extractBlock(source: string, start: number): string | null {
  let depth = 1;
  let i = start;
  while (i < source.length && depth > 0) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') depth--;
    i++;
  }
  if (depth !== 0) return null;
  return source.slice(start, i - 1);
}

interface TableBodySections {
  columnLines: string[];
  indexesBody?: string;
  noteBody?: string;
}

function splitTableBody(body: string): TableBodySections {
  const columnLines: string[] = [];
  let indexesBody: string | undefined;
  let noteBody: string | undefined;

  // Find Indexes { ... } block
  const indexesMatch = body.match(/Indexes\s*\{/i);
  let indexesStart = -1;
  let indexesEnd = -1;
  if (indexesMatch && indexesMatch.index !== undefined) {
    indexesStart = indexesMatch.index;
    const blockStart = indexesStart + indexesMatch[0].length;
    const block = extractBlock(body, blockStart);
    if (block !== null) {
      indexesBody = block;
      indexesEnd = blockStart + block.length + 1; // +1 for closing brace
    }
  }

  // Find Note: 'text' or Note { 'text' }
  // Note: 'text' / "text" / '''multi-line''', or Note { 'text' }
  const noteMatch = body.match(/(?:^|\n)\s*Note\s*(?::|\{)\s*('''[\s\S]*?'''|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")/i);
  if (noteMatch) {
    const raw = noteMatch[1];
    noteBody = raw.startsWith("'''") ? raw.slice(3, -3).replace(/^\n|\n\s*$/g, '') : unescapeDbmlString(raw);
  }

  // Extract column lines (everything outside Indexes/Note blocks)
  const lines = body.split('\n');
  let inIndexes = false;
  let indexDepth = 0;
  let inNote = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Skip Note lines
    if (/^Note\s*[:{\s]/i.test(trimmed)) {
      inNote = true;
      if (!trimmed.includes('{')) inNote = false;
      continue;
    }
    if (inNote) {
      if (trimmed.includes('}')) inNote = false;
      continue;
    }

    // Skip Indexes block lines
    if (/^Indexes\s*\{/i.test(trimmed)) {
      inIndexes = true;
      indexDepth = 1;
      continue;
    }
    if (inIndexes) {
      for (const ch of trimmed) {
        if (ch === '{') indexDepth++;
        else if (ch === '}') indexDepth--;
      }
      if (indexDepth <= 0) inIndexes = false;
      continue;
    }

    columnLines.push(trimmed);
  }

  return { columnLines, indexesBody, noteBody };
}

interface ParsedColumn {
  column: Column;
  isSerial: boolean;
}

/** A DBML string ('…' or "…", with \' \" \\ \n escapes) as plain text; anything else as is. */
function unescapeDbmlString(raw: string): string {
  const m = /^(['"])([\s\S]*)\1$/.exec(raw);
  return m ? m[2].replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c)) : raw.replace(/^`|`$/g, '');
}

/**
 * A DBML default as the model keeps defaults (SQL text): a string becomes a
 * SQL string literal, an `expression` its text, numbers and keywords stay.
 */
function dbmlDefaultToSql(raw: string): string {
  if (/^`[\s\S]*`$/.test(raw)) return raw.slice(1, -1);
  if (/^(['"])[\s\S]*\1$/.test(raw)) return `'${unescapeDbmlString(raw).replace(/'/g, "''")}'`;
  return raw;
}

function parseColumnLine(
  line: string,
  enums: Map<string, string[]>,
  tableId: string,
  tableName: string,
  pendingRefs: ParsedRef[],
  warnings: string[],
): ParsedColumn | null {
  // Column format: name type [settings]
  // Also handle: name type(length) [settings]

  const { before: beforeSettings, settings } = trailingSettings(line);

  // Split name and type — first token is name (a word or "a quoted name"), rest is type
  const tokens = beforeSettings.match(new RegExp(`^(${QID})\\s+(.+)$`));
  if (!tokens) return null;

  const colName = unquote(tokens[1]);
  let rawType = tokens[2].trim();
  // "int unsigned" (MySQL's UNSIGNED, quoted as the type has two words)
  let unsigned = false;
  const quoted = rawType.match(/^"(.*)"$/);
  if (quoted) {
    rawType = quoted[1].trim();
    if (/\s+unsigned$/i.test(rawType)) {
      rawType = rawType.replace(/\s+unsigned$/i, '');
      unsigned = true;
    }
  }

  // Check if this is an enum reference
  let enumValues: string[] | undefined;
  let typeInfo: { type: ColumnType; length?: ColumnLength; scale?: number };

  const enumVals = enums.get(rawType) || enums.get(rawType.toLowerCase());
  if (enumVals) {
    typeInfo = { type: 'ENUM' };
    enumValues = enumVals;
  } else {
    typeInfo = normalizeType(rawType);
  }

  const isSerial = rawType.toLowerCase() === 'serial' || rawType.toLowerCase() === 'bigserial';

  // Parse settings
  let pk = false;
  let nullable = true;
  let unique = false;
  let autoIncrement = isSerial;
  let defaultValue: string | undefined;
  let comment: string | undefined;

  if (settings) {
    const settingParts = splitSettings(settings);
    for (const part of settingParts) {
      const trimmed = part.trim();
      const lower = trimmed.toLowerCase();

      if (lower === 'pk' || lower === 'primary key') {
        pk = true;
        nullable = false;
      } else if (lower === 'not null') {
        nullable = false;
      } else if (lower === 'null') {
        nullable = true;
      } else if (lower === 'unique') {
        unique = true;
      } else if (lower === 'increment') {
        autoIncrement = true;
      } else if (lower.startsWith('default:')) {
        defaultValue = dbmlDefaultToSql(trimmed.slice('default:'.length).trim());
      } else if (lower.startsWith('note:')) {
        comment = unescapeDbmlString(trimmed.slice('note:'.length).trim());
      } else if (lower.startsWith('ref:')) {
        const refExpr = trimmed.slice('ref:'.length).trim();
        parseInlineRef(refExpr, tableName, colName, pendingRefs);
      }
    }
  }

  if (pk) nullable = false;

  return {
    column: {
      id: generateId(),
      name: colName,
      type: typeInfo.type,
      ...(typeInfo.length !== undefined ? { length: typeInfo.length } : {}),
      ...(typeInfo.scale !== undefined ? { scale: typeInfo.scale } : {}),
      nullable,
      primaryKey: pk,
      unique,
      autoIncrement,
      ...(unsigned && UNSIGNED_TYPES.has(typeInfo.type) ? { unsigned: true } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(comment ? { comment } : {}),
      ...(enumValues ? { enumValues } : {}),
    },
    isSerial: isSerial && !pk,
  };
}

/**
 * Split settings string by commas, respecting quoted strings and nested content.
 */
function splitSettings(settings: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inQuote = false;
  let quoteChar = '';
  let depth = 0;

  for (let i = 0; i < settings.length; i++) {
    const ch = settings[i];
    if (inQuote) {
      current += ch;
      if (ch === '\\' && quoteChar !== '`' && i + 1 < settings.length) current += settings[++i];
      else if (ch === quoteChar) inQuote = false;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      inQuote = true;
      quoteChar = ch;
      current += ch;
    } else if (ch === '(') {
      depth++;
      current += ch;
    } else if (ch === ')') {
      depth--;
      current += ch;
    } else if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function parseInlineRef(
  expr: string,
  fromTable: string,
  fromColumn: string,
  pendingRefs: ParsedRef[],
) {
  // Format: > table.col or < table.col or - table.col
  const match = expr.match(/^(<>|[><\-])\s*([\s\S]+)$/);
  // <> is many-to-many: a join table, not an FK
  if (!match || match[1] === '<>') return;
  const target = nameParts(match[2]);
  if (target.length < 2) return;

  const direction = match[1];
  const targetTable = target.slice(0, -1).join('.');
  const targetCol = target[target.length - 1];

  if (direction === '>') {
    // many-to-one: fromTable.fromColumn > targetTable.targetCol
    pendingRefs.push({
      fromTable,
      fromColumns: [fromColumn],
      toTable: targetTable,
      toColumns: [targetCol],
      onDelete: 'NO ACTION',
      onUpdate: 'NO ACTION',
    });
  } else if (direction === '<') {
    // one-to-many: reversed
    pendingRefs.push({
      fromTable: targetTable,
      fromColumns: [targetCol],
      toTable: fromTable,
      toColumns: [fromColumn],
      onDelete: 'NO ACTION',
      onUpdate: 'NO ACTION',
    });
  } else {
    // one-to-one: same as >
    pendingRefs.push({
      fromTable,
      fromColumns: [fromColumn],
      toTable: targetTable,
      toColumns: [targetCol],
      onDelete: 'NO ACTION',
      onUpdate: 'NO ACTION',
    });
  }
}

function parseRefExpression(expr: string, settings: string): ParsedRef | null {
  // Format: table1.col1 > table2.col2
  // Or: table1.(col1, col2) > table2.(col1, col2)
  // the operator, outside quoted names: >, <, - (<> is many-to-many: no FK)
  let at = -1;
  let op = '';
  for (const candidate of ['<>', '>', '<', '-']) {
    at = findOutside(expr, candidate);
    if (at !== -1) { op = candidate; break; }
  }
  if (at === -1 || op === '<>') return null;
  const left = parseRefSide(expr.slice(0, at));
  const right = parseRefSide(expr.slice(at + op.length));
  if (!left || !right) return null;

  const leftTable = left.table;
  const leftCols = left.columns;
  const direction = op;
  const rightTable = right.table;
  const rightCols = right.columns;

  // Parse settings [delete: cascade, update: no action]
  let onDelete: ReferentialAction = 'NO ACTION';
  let onUpdate: ReferentialAction = 'NO ACTION';

  if (settings) {
    const deleteMatch = settings.match(/delete\s*:\s*([\w\s]+?)(?:,|$)/i);
    if (deleteMatch) onDelete = parseRefAction(deleteMatch[1].trim());

    const updateMatch = settings.match(/update\s*:\s*([\w\s]+?)(?:,|$)/i);
    if (updateMatch) onUpdate = parseRefAction(updateMatch[1].trim());
  }

  if (direction === '>') {
    return { fromTable: leftTable, fromColumns: leftCols, toTable: rightTable, toColumns: rightCols, onDelete, onUpdate };
  } else if (direction === '<') {
    return { fromTable: rightTable, fromColumns: rightCols, toTable: leftTable, toColumns: leftCols, onDelete, onUpdate };
  } else {
    // one-to-one
    return { fromTable: leftTable, fromColumns: leftCols, toTable: rightTable, toColumns: rightCols, onDelete, onUpdate };
  }
}

function parseColumnList(raw: string): string[] {
  const t = raw.trim();
  if (t.startsWith('(') && t.endsWith(')')) {
    return splitOutside(t.slice(1, -1), ',').map(unquote);
  }
  return [unquote(t)];
}

/** Where a two-character operator first appears outside quotes, or -1. */
function findOutside(text: string, needle: string): number {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += text[j] === '\\' ? 2 : 1;
      i = j;
    } else if (text.startsWith(needle, i)) return i;
  }
  return -1;
}

/** One side of a Ref: schema.table.col or schema.table.(col1, col2), names maybe quoted. */
function parseRefSide(raw: string): { table: string; columns: string[] } | null {
  const t = raw.trim();
  if (t.endsWith(')')) {
    const open = t.lastIndexOf('.(');
    if (open === -1) return null;
    return { table: nameParts(t.slice(0, open)).join('.'), columns: parseColumnList(t.slice(open + 1)) };
  }
  const parts = nameParts(t);
  if (parts.length < 2) return null;
  return { table: parts.slice(0, -1).join('.'), columns: [parts[parts.length - 1]] };
}

function parseRefAction(raw: string): ReferentialAction {
  const lower = raw.toLowerCase().replace(/\s+/g, ' ');
  switch (lower) {
    case 'cascade': return 'CASCADE';
    case 'set null': return 'SET NULL';
    case 'restrict': return 'RESTRICT';
    case 'no action': return 'NO ACTION';
    default: return 'NO ACTION';
  }
}

function parseIndexesBlock(
  body: string,
  columns: Column[],
  uniqueKeys: UniqueKey[],
  indexes: TableIndex[],
) {
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Parse: col [unique, name: 'idx_name']
    // Or: (col1, col2) [unique, name: 'idx_name']
    const { before: beforeSettings, settings } = trailingSettings(trimmed);

    const colNames = parseColumnList(beforeSettings.trim());

    // Resolve column IDs
    const colIds: string[] = [];
    for (const name of colNames) {
      const col = columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
      if (col) colIds.push(col.id);
    }

    if (colIds.length === 0) continue;

    let isUnique = false;
    let idxName: string | undefined;

    if (settings) {
      for (const part of splitSettings(settings)) {
        const t = part.trim().toLowerCase();
        if (t === 'unique') {
          isUnique = true;
        } else if (t === 'pk' || t === 'primary key') {
          // Mark columns as PK
          for (const id of colIds) {
            const col = columns.find((c) => c.id === id);
            if (col) {
              col.primaryKey = true;
              col.nullable = false;
            }
          }
          continue;
        }
        const nameMatch = part.trim().match(/^name\s*:\s*([\s\S]+)$/i);
        if (nameMatch) idxName = unescapeDbmlString(nameMatch[1].trim());
      }
    }

    if (isUnique) {
      uniqueKeys.push({
        id: generateId(),
        columnIds: colIds,
        ...(idxName ? { name: idxName } : {}),
      });
    } else {
      indexes.push({
        id: generateId(),
        columnIds: colIds,
        unique: false,
        ...(idxName ? { name: idxName } : {}),
      });
    }
  }
}
