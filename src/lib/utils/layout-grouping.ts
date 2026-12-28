import type { Table } from '#lib/types/erd.ts';
import { arrangeSubLayouts, orderGroupsByLinks, type Pos, type SubLayout } from './layout-shared';

export function buildAdjacency(tables: Table[]): Map<string, Set<string>> {
  const tableIds = new Set(tables.map((t) => t.id));
  const adj = new Map<string, Set<string>>();
  for (const t of tables) adj.set(t.id, new Set());
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      if (!tableIds.has(fk.referencedTableId)) continue;
      adj.get(t.id)!.add(fk.referencedTableId);
      adj.get(fk.referencedTableId)!.add(t.id);
    }
  }
  return adj;
}

export function bfsOrder(tables: Table[]): Table[] {
  if (tables.length === 0) return [];
  const adj = buildAdjacency(tables);
  const byId = new Map(tables.map((t) => [t.id, t]));

  const incomingCount = new Map<string, number>();
  for (const t of tables) incomingCount.set(t.id, 0);
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      if (incomingCount.has(fk.referencedTableId)) {
        incomingCount.set(fk.referencedTableId, (incomingCount.get(fk.referencedTableId) ?? 0) + 1);
      }
    }
  }

  const candidates = [...tables].sort((a, b) => {
    const aOut = a.foreignKeys.filter((fk) => byId.has(fk.referencedTableId)).length;
    const bOut = b.foreignKeys.filter((fk) => byId.has(fk.referencedTableId)).length;
    if (aOut !== bOut) return aOut - bOut;
    const aIn = incomingCount.get(a.id) ?? 0;
    const bIn = incomingCount.get(b.id) ?? 0;
    if (aIn !== bIn) return bIn - aIn;
    return a.name.localeCompare(b.name);
  });

  const visited = new Set<string>();
  const result: Table[] = [];

  for (const start of candidates) {
    if (visited.has(start.id)) continue;
    const queue = [start.id];
    visited.add(start.id);
    while (queue.length > 0) {
      const id = queue.shift()!;
      result.push(byId.get(id)!);
      const neighbors = [...(adj.get(id) ?? [])].sort((a, b) =>
        (byId.get(a)?.name ?? '').localeCompare(byId.get(b)?.name ?? ''),
      );
      for (const nid of neighbors) {
        if (!visited.has(nid)) {
          visited.add(nid);
          queue.push(nid);
        }
      }
    }
  }

  return result;
}

function partitionByGroup(tables: Table[]): Map<string, Table[]> {
  const groups = new Map<string, Table[]>();
  for (const t of tables) {
    const g = t.group ?? '';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(t);
  }
  return groups;
}

export function hasGroups(tables: Table[]): boolean {
  return tables.some((t) => t.group && t.group.length > 0);
}

/** Sort group names: named groups alphabetically, ungrouped ('') last */
function sortedGroupNames(groups: Map<string, Table[]>): string[] {
  return [...groups.keys()].sort((a, b) => {
    if (a === '' && b !== '') return 1;
    if (a !== '' && b === '') return -1;
    return a.localeCompare(b);
  });
}

/** Generic grouped layout: partition → run layoutFn per group → meta-grid */
export function withGroupClustering(
  tables: Table[],
  layoutFn: (groupTables: Table[]) => SubLayout,
): Map<string, Pos> {
  const groups = partitionByGroup(tables);
  const names = sortedGroupNames(groups);
  const subs = new Map(names.map((name) => [name, layoutFn(groups.get(name)!)]));
  return arrangeSubLayouts(orderGroupsByLinks(tables, names, subs).map((name) => subs.get(name)!));
}
