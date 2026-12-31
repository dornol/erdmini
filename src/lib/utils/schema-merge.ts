import type { ERDSchema } from '#lib/types/erd.ts';
import { hasConstraintColumns, hasForeignKeyReferences } from '#lib/collab/constraint-references.ts';
import { orderByIds } from '#lib/collab/order-by-ids.ts';

type Obj = Record<string, unknown>;
type Item = Obj & { id: string };

const isObject = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);
const isItemList = (value: unknown): value is Item[] =>
  Array.isArray(value) && value.every((item) => isObject(item) && typeof item.id === 'string');

/** Same content, whatever the key order; an undefined value counts as absent, as it does in JSON. */
export function sameContent(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameContent(item, b[i]));
  if (!isObject(a) || !isObject(b)) return false;
  return Object.keys({ ...a, ...b }).every((key) => sameContent(a[key], b[key]));
}

/** `undefined` stands for "not there". Where both sides changed the same value, the local one wins. */
function mergeValue(base: unknown, local: unknown, remote: unknown): unknown {
  if (sameContent(local, remote) || sameContent(base, remote)) return local;
  if (sameContent(base, local)) return remote;
  // Deleted on one side and edited on the other: keep the edit, which is easier to delete again than to redo.
  if (local === undefined) return remote;
  if (remote === undefined) return local;
  if (isItemList(local) && isItemList(remote)) return mergeItems(isItemList(base) ? base : [], local, remote);
  if (isObject(local) && isObject(remote)) return mergeObject(isObject(base) ? base : {}, local, remote);
  return local;
}

function mergeObject(base: Obj, local: Obj, remote: Obj): Obj {
  const merged: Obj = {};
  for (const key of Object.keys({ ...local, ...remote })) {
    const value = mergeValue(base[key], local[key], remote[key]);
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

function mergeItems(base: Item[], local: Item[], remote: Item[]): Item[] {
  const byId = (items: Item[]) => new Map(items.map((item) => [item.id, item]));
  const [baseById, localById, remoteById] = [byId(base), byId(local), byId(remote)];
  const merged: Item[] = [];
  for (const id of new Set([...localById.keys(), ...remoteById.keys()])) {
    const item = mergeValue(baseById.get(id), localById.get(id), remoteById.get(id));
    if (item) merged.push(item as Item);
  }
  // The order is a value too: take the remote one if items were moved or inserted there but not moved here.
  const ids = (items: Item[], others?: Map<string, Item>) =>
    items.filter((item) => !others || others.has(item.id)).map((item) => item.id);
  const movedHere = !sameContent(ids(base, localById), ids(local, baseById));
  const changedThere = !sameContent(ids(base, remoteById), ids(remote));
  return changedThere && !movedHere ? orderByIds(merged, ids(remote)) : merged;
}

/** Name lists such as the schema namespaces: merged by name instead of as one value. */
function mergeNames(base: string[] = [], local: string[] = [], remote: string[] = []): string[] {
  const items = (names: string[]) => names.map((id) => ({ id }));
  return mergeItems(items(base), items(local), items(remote)).map((item) => item.id);
}

/** Drop references that point at something the other side deleted. */
function dropBrokenReferences(schema: ERDSchema, namespaces: ReadonlySet<string>) {
  const tableIds = new Set(schema.tables.map((table) => table.id));
  const domainIds = new Set(schema.domains.map((domain) => domain.id));
  for (const table of schema.tables) {
    table.foreignKeys = table.foreignKeys.filter((fk) => hasForeignKeyReferences(schema.tables, table.id, fk));
    table.uniqueKeys = table.uniqueKeys.filter((uk) => hasConstraintColumns(table, uk.columnIds));
    table.indexes = table.indexes.filter((index) => hasConstraintColumns(table, index.columnIds));
    for (const column of table.columns) if (column.domainId && !domainIds.has(column.domainId)) delete column.domainId;
  }
  for (const domain of schema.domains) if (domain.parentId && !domainIds.has(domain.parentId)) delete domain.parentId;
  for (const memo of schema.memos) if (memo.attachedTableId && !tableIds.has(memo.attachedTableId)) delete memo.attachedTableId;
  for (const item of [...schema.tables, ...schema.memos, ...(schema.dbObjects ?? [])]) {
    if (item.schema && namespaces.has(item.schema) && !schema.schemas?.includes(item.schema)) delete item.schema;
  }
}

/**
 * Three-way merge of two edits of the same schema: everything either side added,
 * changed or deleted since `base` is kept. All three must be normalized.
 */
export function mergeSchemas(base: ERDSchema, local: ERDSchema, remote: ERDSchema): ERDSchema {
  const merged = structuredClone(mergeObject({ ...base }, { ...local }, { ...remote })) as unknown as ERDSchema;
  if (local.schemas || remote.schemas) merged.schemas = mergeNames(base.schemas, local.schemas, remote.schemas);
  if (local.dbObjectCategories || remote.dbObjectCategories) {
    merged.dbObjectCategories = mergeNames(base.dbObjectCategories, local.dbObjectCategories, remote.dbObjectCategories);
  }
  dropBrokenReferences(merged, new Set([base, local, remote].flatMap((schema) => schema.schemas ?? [])));
  return merged;
}
