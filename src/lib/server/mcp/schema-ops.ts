import type { Column, ColumnDomain, ColumnLength, ColumnType, DbObject, ERDSchema, ForeignKey, Memo, ReferentialAction, Table, UniqueKey, TableIndex } from '#lib/types/erd.ts';
import { DOMAIN_FIELDS } from '#lib/types/erd.ts';
import { propagateWithHierarchy } from '#lib/utils/domain-hierarchy.ts';
import { generateId } from '#lib/utils/common.ts';
import { deleteTableOp, deleteTablesOp, duplicateTableOp } from '#lib/store/ops/table-ops.ts';
import { deleteColumnOp, moveColumnToIndexOp, updateColumnOp } from '#lib/store/ops/column-ops.ts';
import { addForeignKeyOp, addIndexOp, addUniqueKeyOp, deleteForeignKeyOp, deleteIndexOp, deleteUniqueKeyOp, updateFkLabelOp, updateFkNameOp, updateForeignKeyOp } from '#lib/store/ops/fk-ops.ts';
import { attachMemoOp, deleteMemoOp, detachMemoOp, updateMemoOp } from '#lib/store/ops/memo-ops.ts';
import { addDomainOp, deleteDomainOp, updateDomainOp } from '#lib/store/ops/domain-ops.ts';
import { addSchemaOp, deleteSchemaOp, renameSchemaOp } from '#lib/store/ops/schema-ns-ops.ts';
import { addDbObjectCategoryOp, addDbObjectOp, deleteDbObjectCategoryOp, deleteDbObjectOp, renameDbObjectCategoryOp, updateDbObjectOp } from '#lib/store/ops/db-object-ops.ts';
import { computeLayout, recommendLayout, type BaseLayoutType, type LayoutOptions, type LayoutType } from '#lib/utils/auto-layout.ts';
import { scopedLayoutOptions } from '#lib/utils/layout-scope.ts';
import { filterBySchema } from '#lib/utils/canvas-grid.ts';

/**
 * A store op (src/lib/store/ops) applied to a copy of the schema. The canvas, collaboration
 * and MCP share one implementation of each mutation; MCP hands back a new schema.
 */
function onCopy<R>(schema: ERDSchema, op: (draft: ERDSchema) => R): [ERDSchema, R] {
  const draft = structuredClone(schema);
  // schemas stored before these fields existed
  draft.memos ??= [];
  draft.domains ??= [];
  for (const t of draft.tables) {
    t.uniqueKeys ??= [];
    t.indexes ??= [];
  }
  const result = op(draft);
  return [draft, result];
}

function now(): string {
  return new Date().toISOString();
}

function getNextTableName(tables: Table[]): string {
  let i = 1;
  while (tables.some(t => t.name === `table_${i}`)) i++;
  return `table_${i}`;
}

function computeNewTablePosition(tables: Table[]): { x: number; y: number } {
  if (tables.length === 0) return { x: 0, y: 0 };

  let sumX = 0, sumY = 0;
  for (const t of tables) { sumX += t.position.x; sumY += t.position.y; }
  const cx = sumX / tables.length;
  const cy = sumY / tables.length;

  const W = 250, H = 200;
  const overlaps = (x: number, y: number) =>
    tables.some(t => Math.abs(t.position.x - x) < W && Math.abs(t.position.y - y) < H);

  for (let ring = 1; ring <= 10; ring++) {
    for (let dx = -ring; dx <= ring; dx++) {
      for (let dy = -ring; dy <= ring; dy++) {
        if (Math.abs(dx) !== ring && Math.abs(dy) !== ring) continue;
        const x = Math.round(cx) + dx * W;
        const y = Math.round(cy) + dy * H;
        if (!overlaps(x, y)) return { x, y };
      }
    }
  }
  return { x: Math.round(cx), y: Math.round(cy) + tables.length * H };
}

export function addTable(
  schema: ERDSchema,
  options?: { name?: string; comment?: string; color?: string; group?: string; withPk?: boolean; schema?: string },
): { schema: ERDSchema; tableId: string } {
  const name = options?.name || getNextTableName(schema.tables);
  const id = generateId();
  const columns: Column[] = [];

  if (options?.withPk !== false) {
    columns.push({
      id: generateId(),
      name: 'id',
      type: 'INT',
      nullable: false,
      primaryKey: true,
      unique: true,
      autoIncrement: true,
    });
  }

  const newTable: Table = {
    id,
    name,
    columns,
    foreignKeys: [],
    uniqueKeys: [],
    indexes: [],
    position: computeNewTablePosition(schema.tables),
    comment: options?.comment,
    color: options?.color,
    group: options?.group,
    ...(options?.schema ? { schema: options.schema } : {}),
  };

  return {
    schema: { ...schema, tables: [...schema.tables, newTable], updatedAt: now() },
    tableId: id,
  };
}

export function updateTable(
  schema: ERDSchema,
  tableId: string,
  patch: { name?: string; comment?: string; color?: string; group?: string; schema?: string },
): ERDSchema {
  return {
    ...schema,
    tables: schema.tables.map(t => {
      if (t.id !== tableId) return t;
      return {
        ...t,
        name: patch.name ?? t.name,
        comment: patch.comment !== undefined ? (patch.comment || undefined) : t.comment,
        color: patch.color !== undefined ? (patch.color || undefined) : t.color,
        group: patch.group !== undefined ? (patch.group || undefined) : t.group,
        ...(patch.schema !== undefined ? (patch.schema ? { schema: patch.schema } : { schema: undefined }) : {}),
      };
    }),
    updatedAt: now(),
  };
}

export function deleteTable(schema: ERDSchema, tableId: string): ERDSchema {
  return onCopy(schema, (d) => deleteTableOp(d, tableId))[0];
}

export function addColumn(
  schema: ERDSchema,
  tableId: string,
  column?: {
    name?: string;
    type?: ColumnType;
    length?: ColumnLength;
    scale?: number;
    nullable?: boolean;
    primaryKey?: boolean;
    unique?: boolean;
    autoIncrement?: boolean;
    unsigned?: boolean;
    defaultValue?: string;
    onUpdate?: string;
    comment?: string;
    enumValues?: string[];
    check?: string;
    domainId?: string;
  },
): { schema: ERDSchema; columnId: string } | null {
  const table = schema.tables.find(t => t.id === tableId);
  if (!table) return null;

  const columnId = generateId();
  const newColumn: Column = {
    id: columnId,
    name: column?.name || `column_${table.columns.length + 1}`,
    type: column?.type || (schema.dialect === 'mssql' ? 'NVARCHAR' : 'VARCHAR'),
    length: column?.length,
    scale: column?.scale,
    nullable: column?.nullable ?? true,
    primaryKey: column?.primaryKey ?? false,
    unique: column?.unique ?? false,
    autoIncrement: column?.autoIncrement ?? false,
    ...(column?.unsigned ? { unsigned: true } : {}),
    defaultValue: column?.defaultValue,
    ...(column?.onUpdate ? { onUpdate: column.onUpdate } : {}),
    comment: column?.comment,
    enumValues: column?.enumValues,
    check: column?.check,
    domainId: column?.domainId || undefined,
  };

  // PK implies NOT NULL
  if (newColumn.primaryKey) newColumn.nullable = false;

  return {
    schema: {
      ...schema,
      tables: schema.tables.map(t =>
        t.id === tableId ? { ...t, columns: [...t.columns, newColumn] } : t
      ),
      updatedAt: now(),
    },
    columnId,
  };
}

export function updateColumn(
  schema: ERDSchema,
  tableId: string,
  columnId: string,
  patch: Partial<Omit<Column, 'id'>>,
): ERDSchema {
  // '' clears domainId / onUpdate (MCP input)
  const fields = { ...patch, ...(patch.domainId === '' ? { domainId: undefined } : {}), ...(patch.onUpdate === '' ? { onUpdate: undefined } : {}) };
  return onCopy(schema, (d) => updateColumnOp(d, tableId, columnId, fields))[0];
}

export function deleteColumn(schema: ERDSchema, tableId: string, columnId: string): ERDSchema {
  return onCopy(schema, (d) => deleteColumnOp(d, tableId, columnId))[0];
}

export function addForeignKey(
  schema: ERDSchema,
  tableId: string,
  fk: {
    columnIds: string[];
    referencedTableId: string;
    referencedColumnIds: string[];
    onDelete?: ReferentialAction;
    onUpdate?: ReferentialAction;
    name?: string;
  },
): { schema: ERDSchema; fkId: string } | null {
  if (!schema.tables.some(t => t.id === tableId) || !schema.tables.some(t => t.id === fk.referencedTableId)) return null;
  const [next, added] = onCopy(schema, (d) => {
    const created = addForeignKeyOp(d, tableId, fk.columnIds, fk.referencedTableId, fk.referencedColumnIds, fk.onDelete || 'RESTRICT', fk.onUpdate || 'RESTRICT');
    if (created && fk.name?.trim()) updateFkNameOp(d, tableId, created.id, fk.name);
    return created;
  });
  return added ? { schema: next, fkId: added.id } : null;
}

export function deleteForeignKey(
  schema: ERDSchema,
  tableId: string,
  fkId: string,
): ERDSchema {
  return onCopy(schema, (d) => deleteForeignKeyOp(d, tableId, fkId))[0];
}

// ---- Memo operations ----

export function addMemo(
  schema: ERDSchema,
  options?: { content?: string; color?: string; x?: number; y?: number; width?: number; height?: number; schema?: string },
): { schema: ERDSchema; memoId: string } {
  const id = generateId();
  const memos = schema.memos ?? [];

  const newMemo: Memo = {
    id,
    content: options?.content ?? '',
    position: { x: options?.x ?? 0, y: options?.y ?? 0 },
    width: options?.width ?? 200,
    height: options?.height ?? 150,
    color: options?.color,
    ...(options?.schema ? { schema: options.schema } : {}),
  };

  return {
    schema: { ...schema, memos: [...memos, newMemo], updatedAt: now() },
    memoId: id,
  };
}

export function updateMemo(
  schema: ERDSchema,
  memoId: string,
  patch: { content?: string; color?: string; x?: number; y?: number; width?: number; height?: number; locked?: boolean },
): ERDSchema {
  return onCopy(schema, (d) => {
    const memo = d.memos.find(m => m.id === memoId);
    if (!memo) return;
    updateMemoOp(d, memoId, {
      ...(patch.content !== undefined && { content: patch.content }),
      ...(patch.color !== undefined && { color: patch.color || undefined }),
      ...(patch.x !== undefined || patch.y !== undefined
        ? { position: { x: patch.x ?? memo.position.x, y: patch.y ?? memo.position.y } }
        : {}),
      ...(patch.width !== undefined && { width: patch.width }),
      ...(patch.height !== undefined && { height: patch.height }),
      ...(patch.locked !== undefined && { locked: patch.locked || undefined }),
    });
  })[0];
}

export function deleteMemo(schema: ERDSchema, memoId: string): ERDSchema {
  return onCopy(schema, (d) => deleteMemoOp(d, memoId))[0];
}

// ---- Domain operations ----

export function addDomain(
  schema: ERDSchema,
  options: Omit<ColumnDomain, 'id'>,
): { schema: ERDSchema; domainId: string } {
  const [next, domain] = onCopy(schema, (d) => addDomainOp(d, options));
  return { schema: next, domainId: domain.id };
}

export function updateDomain(
  schema: ERDSchema,
  domainId: string,
  patch: Partial<Omit<ColumnDomain, 'id'>>,
): ERDSchema {
  return onCopy(schema, (d) => updateDomainOp(d, domainId, patch))[0];
}

export function deleteDomain(schema: ERDSchema, domainId: string): ERDSchema {
  return onCopy(schema, (d) => deleteDomainOp(d, domainId))[0];
}

export interface DomainSuggestion {
  suggestedName: string;
  type: ColumnType;
  length?: ColumnLength;
  scale?: number;
  columns: { tableName: string; columnName: string }[];
}

export function suggestDomains(schema: ERDSchema): DomainSuggestion[] {
  const linkedDomainIds = new Set((schema.domains ?? []).map(d => d.id));

  // Group unlinked columns by (type, length, scale, baseName)
  type Key = string;
  const groups = new Map<Key, { type: ColumnType; length?: ColumnLength; scale?: number; baseName: string; columns: { tableName: string; columnName: string }[] }>();

  for (const table of schema.tables) {
    for (const col of table.columns) {
      if (col.domainId && linkedDomainIds.has(col.domainId)) continue;

      // Normalize column name to a base name (strip table-specific prefix)
      const baseName = col.name.replace(/^(fk_|id_)/, '').toLowerCase();
      const key = `${col.type}|${col.length ?? ''}|${col.scale ?? ''}|${baseName}`;

      const existing = groups.get(key);
      if (existing) {
        existing.columns.push({ tableName: table.name, columnName: col.name });
      } else {
        groups.set(key, {
          type: col.type,
          length: col.length,
          scale: col.scale,
          baseName,
          columns: [{ tableName: table.name, columnName: col.name }],
        });
      }
    }
  }

  // Only suggest groups with 2+ columns
  return [...groups.values()]
    .filter(g => g.columns.length >= 2)
    .map(g => ({
      suggestedName: g.baseName,
      type: g.type,
      length: g.length,
      scale: g.scale,
      columns: g.columns,
    }))
    .sort((a, b) => b.columns.length - a.columns.length);
}

// ---- FK update ----

export function updateForeignKey(
  schema: ERDSchema,
  tableId: string,
  fkId: string,
  patch: {
    columnIds?: string[];
    referencedTableId?: string;
    referencedColumnIds?: string[];
    onDelete?: ReferentialAction;
    onUpdate?: ReferentialAction;
    label?: string;
    /** '' clears the name: the exports name the constraint fk_<table>_<columns> again */
    name?: string;
  },
): ERDSchema | null {
  const fk = schema.tables.find(t => t.id === tableId)?.foreignKeys.find(f => f.id === fkId);
  if (!fk) return null;
  if (patch.referencedTableId && !schema.tables.find(t => t.id === patch.referencedTableId)) return null;
  return onCopy(schema, (d) => {
    const m = { ...fk, ...patch };
    updateForeignKeyOp(d, tableId, fkId, m.columnIds, m.referencedTableId, m.referencedColumnIds, m.onDelete, m.onUpdate);
    if (patch.label !== undefined) updateFkLabelOp(d, tableId, fkId, patch.label);
    if (patch.name !== undefined) updateFkNameOp(d, tableId, fkId, patch.name);
  })[0];
}

// ---- Unique Key operations ----

export function addUniqueKey(
  schema: ERDSchema,
  tableId: string,
  columnIds: string[],
  name?: string,
): { schema: ERDSchema; ukId: string } | null {
  const [next, uk] = onCopy(schema, (d) => addUniqueKeyOp(d, tableId, columnIds, name));
  return uk ? { schema: next, ukId: uk.id } : null;
}

export function deleteUniqueKey(
  schema: ERDSchema,
  tableId: string,
  ukId: string,
): ERDSchema {
  return onCopy(schema, (d) => deleteUniqueKeyOp(d, tableId, ukId))[0];
}

// ---- Index operations ----

export function addIndex(
  schema: ERDSchema,
  tableId: string,
  columnIds: string[],
  unique: boolean,
  name?: string,
): { schema: ERDSchema; indexId: string } | null {
  const [next, idx] = onCopy(schema, (d) => addIndexOp(d, tableId, columnIds, unique, name));
  return idx ? { schema: next, indexId: idx.id } : null;
}

export function deleteIndex(
  schema: ERDSchema,
  tableId: string,
  indexId: string,
): ERDSchema {
  return onCopy(schema, (d) => deleteIndexOp(d, tableId, indexId))[0];
}

// ---- Column reorder ----

export function moveColumn(
  schema: ERDSchema,
  tableId: string,
  columnId: string,
  toIndex: number,
): ERDSchema | null {
  const table = schema.tables.find(t => t.id === tableId);
  if (!table || !table.columns.some(c => c.id === columnId)) return null;
  if (toIndex < 0 || toIndex >= table.columns.length) return null;
  return onCopy(schema, (d) => moveColumnToIndexOp(d, tableId, columnId, toIndex))[0];
}

// ---- Table duplicate ----

export function duplicateTable(
  schema: ERDSchema,
  tableId: string,
): { schema: ERDSchema; newTableId: string } | null {
  const [next, table] = onCopy(schema, (d) => duplicateTableOp(d, tableId));
  return table ? { schema: next, newTableId: table.id } : null;
}

// ---- Memo attach/detach ----

export function attachMemo(
  schema: ERDSchema,
  memoId: string,
  tableId: string,
): ERDSchema {
  return onCopy(schema, (d) => attachMemoOp(d, memoId, tableId))[0];
}

export function detachMemo(
  schema: ERDSchema,
  memoId: string,
): ERDSchema {
  return onCopy(schema, (d) => { detachMemoOp(d, memoId); })[0];
}

// ---- Rename group ----

export function renameGroup(
  schema: ERDSchema,
  oldName: string,
  newName: string,
): ERDSchema {
  if (oldName === newName) return { ...schema, updatedAt: now() };

  const tables = schema.tables.map(t =>
    t.group === oldName ? { ...t, group: newName } : t
  );

  const groupColors = { ...(schema.groupColors ?? {}) };
  if (oldName in groupColors) {
    groupColors[newName] = groupColors[oldName];
    delete groupColors[oldName];
  }

  return { ...schema, tables, groupColors, updatedAt: now() };
}

// ---- Bulk update tables ----

export function bulkUpdateTables(
  schema: ERDSchema,
  updates: { tableId: string; name?: string; comment?: string; color?: string; group?: string; schema?: string }[],
): { schema: ERDSchema; updated: number; notFound: string[] } {
  const tableIds = new Set(schema.tables.map(t => t.id));
  const notFound: string[] = [];
  let s = schema;
  let updated = 0;

  for (const { tableId, ...patch } of updates) {
    if (!tableIds.has(tableId)) {
      notFound.push(tableId);
      continue;
    }
    s = updateTable(s, tableId, patch);
    updated++;
  }

  return { schema: s, updated, notFound };
}

// ---- Bulk update columns ----

export function bulkUpdateColumns(
  schema: ERDSchema,
  updates: { tableId: string; columnId: string; [key: string]: unknown }[],
): { schema: ERDSchema; updated: number; notFound: string[] } {
  const notFound: string[] = [];
  let s = schema;
  let updated = 0;

  for (const { tableId, columnId, ...patch } of updates) {
    const table = s.tables.find(t => t.id === tableId);
    if (!table || !table.columns.find(c => c.id === columnId)) {
      notFound.push(`${tableId}/${columnId}`);
      continue;
    }
    s = updateColumn(s, tableId, columnId, patch as Partial<Omit<Column, 'id'>>);
    updated++;
  }

  return { schema: s, updated, notFound };
}

// ---- Bulk assign domain ----

export function bulkAssignDomainByName(
  schema: ERDSchema,
  domainId: string,
  columnName: string,
  maxCount = 1000,
): { schema: ERDSchema; updated: number } {
  const patch = { domainId: domainId || undefined };
  let s = schema;
  let updated = 0;

  for (const table of s.tables) {
    for (const col of table.columns) {
      if (col.name === columnName) {
        s = updateColumn(s, table.id, col.id, patch);
        updated++;
        if (updated >= maxCount) return { schema: s, updated };
      }
    }
  }

  return { schema: s, updated };
}

export function bulkAssignDomainByPattern(
  schema: ERDSchema,
  domainId: string,
  pattern: RegExp,
  maxCount = 1000,
): { schema: ERDSchema; updated: number } {
  const patch = { domainId: domainId || undefined };
  let s = schema;
  let updated = 0;

  for (const table of s.tables) {
    for (const col of table.columns) {
      if (pattern.test(col.name)) {
        s = updateColumn(s, table.id, col.id, patch);
        updated++;
        if (updated >= maxCount) return { schema: s, updated };
      }
    }
  }

  return { schema: s, updated };
}

export function bulkAssignDomainByList(
  schema: ERDSchema,
  domainId: string,
  columns: { tableId: string; columnId: string }[],
): { schema: ERDSchema; updated: number } {
  const patch = { domainId: domainId || undefined };
  let s = schema;
  let updated = 0;

  const visited = new Set<string>();
  for (const { tableId, columnId } of columns) {
    const key = JSON.stringify([tableId, columnId]);
    if (visited.has(key)) continue;
    visited.add(key);
    const table = s.tables.find(t => t.id === tableId);
    if (!table || !table.columns.find(c => c.id === columnId)) continue;
    s = updateColumn(s, tableId, columnId, patch);
    updated++;
  }

  return { schema: s, updated };
}

// ---- Delete multiple tables ----

export function deleteTables(schema: ERDSchema, tableIds: string[]): ERDSchema {
  return onCopy(schema, (d) => deleteTablesOp(d, tableIds))[0];
}

// ---- Schema namespace CRUD ----

export function addSchemaNamespace(
  schema: ERDSchema,
  name: string,
): ERDSchema | null {
  const [next, added] = onCopy(schema, (d) => addSchemaOp(d, name));
  return added ? next : null;
}

export function deleteSchemaNamespace(
  schema: ERDSchema,
  name: string,
): ERDSchema {
  return onCopy(schema, (d) => deleteSchemaOp(d, name))[0];
}

// ---- Rename schema namespace ----

export function renameSchema(
  schema: ERDSchema,
  oldName: string,
  newName: string,
): ERDSchema | null {
  if (!newName) return null;
  if (oldName === newName) return { ...schema, updatedAt: now() };
  const [next, renamed] = onCopy(schema, (d) => renameSchemaOp(d, oldName, newName));
  return renamed ? next : null;
}

// ── DB Object operations ──

export function addDbObject(
  schema: ERDSchema,
  category: string,
  options?: { name?: string; sql?: string; comment?: string; schema?: string; includeInDdl?: boolean },
): { schema: ERDSchema; objectId: string } {
  const [next, obj] = onCopy(schema, (d) => {
    const created = addDbObjectOp(d, category, options?.name);
    updateDbObjectOp(d, created.id, {
      ...(options?.sql !== undefined && { sql: options.sql }),
      ...(options?.comment && { comment: options.comment }),
      ...(options?.schema && { schema: options.schema }),
      ...(options?.includeInDdl && { includeInDdl: options.includeInDdl }),
    });
    return created;
  });
  return { schema: next, objectId: obj.id };
}

export function updateDbObject(
  schema: ERDSchema,
  objectId: string,
  patch: Partial<Pick<DbObject, 'name' | 'sql' | 'comment' | 'category' | 'schema' | 'includeInDdl'>>,
): ERDSchema {
  return onCopy(schema, (d) => updateDbObjectOp(d, objectId, patch))[0];
}

export function deleteDbObject(schema: ERDSchema, objectId: string): ERDSchema {
  return onCopy(schema, (d) => deleteDbObjectOp(d, objectId))[0];
}

export function addDbObjectCategory(schema: ERDSchema, category: string): ERDSchema {
  return onCopy(schema, (d) => addDbObjectCategoryOp(d, category))[0];
}

export function deleteDbObjectCategory(schema: ERDSchema, category: string): ERDSchema {
  return onCopy(schema, (d) => deleteDbObjectCategoryOp(d, category))[0];
}

/** null: no such category, or the new name is taken. */
export function renameDbObjectCategory(schema: ERDSchema, oldName: string, newName: string): ERDSchema | null {
  const [next, renamed] = onCopy(schema, (d) => renameDbObjectCategoryOp(d, oldName, newName));
  return renamed ? next : null;
}

/**
 * Auto-arrange tables the same way the canvas bottom bar does: locked tables
 * keep their positions and act as obstacles; with `namespace`, only that schema
 * namespace's tables are arranged (others are untouched). Memos attached to a
 * moved table move with it, as on the canvas (moveTableOp).
 */
export function applyAutoLayout(
  schema: ERDSchema,
  type: LayoutType,
  options: { groupByGroup?: boolean; namespace?: string; tableIds?: string[] } = {},
): { schema: ERDSchema; moved: number; type: BaseLayoutType } {
  const scope = filterBySchema(schema.tables, options.namespace ?? '(all)');
  const only = options.tableIds ? new Set(options.tableIds) : undefined;
  const movable = scope.filter((t) => !t.locked && (!only || only.has(t.id)));
  const resolved: BaseLayoutType = type === 'auto' ? 'grid' : type;
  if (movable.length === 0) return { schema, moved: 0, type: resolved };

  // A subset (tableIds) or one namespace is arranged where it was; the rest stays put
  const layoutOptions: LayoutOptions = {
    groupByGroup: options.groupByGroup,
    ...scopedLayoutOptions(schema, options.namespace ?? '(all)', movable, { partial: !!only }),
  };
  const { type: chosen, positions } =
    type === 'auto'
      ? recommendLayout(movable, layoutOptions)
      : { type, positions: computeLayout(movable, type, layoutOptions) };
  const deltas = new Map<string, { dx: number; dy: number }>();
  const tables = schema.tables.map((t) => {
    const pos = positions.get(t.id);
    if (!pos) return t;
    const position = { x: Math.round(pos.x), y: Math.round(pos.y) };
    deltas.set(t.id, { dx: position.x - t.position.x, dy: position.y - t.position.y });
    return { ...t, position };
  });
  const memos = schema.memos.map((m) => {
    const d = m.attachedTableId ? deltas.get(m.attachedTableId) : undefined;
    return d ? { ...m, position: { x: m.position.x + d.dx, y: m.position.y + d.dy } } : m;
  });
  return { schema: { ...schema, tables, memos, updatedAt: now() }, moved: positions.size, type: chosen };
}
