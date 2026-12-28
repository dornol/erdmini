import type { Memo, Table } from '#lib/types/erd.ts';
import { filterBySchema } from './canvas-grid';
import { memosAsObstacles, tablesAsObstacles, type LayoutOptions } from './auto-layout';

/**
 * Placement options for arranging `movable` tables inside a view scope (the
 * "(all)" view or one schema tab), shared by the canvas menu and MCP.
 *
 * Every schema lives on the same canvas — a schema tab only hides the others —
 * so arranging one schema must not land on tables or memos of the others:
 * they become obstacles. A schema tab, like a partial (selection) layout, is
 * re-arranged where its tables already are rather than at the canvas origin.
 * Visible tables that are not being moved stay put and pull the block by FKs.
 */
export function scopedLayoutOptions(
  all: { tables: Table[]; memos: Memo[] },
  scope: string,
  movable: Table[],
  options: { partial?: boolean } & Pick<LayoutOptions, 'tableWidths' | 'columnDisplayMode'> = {},
): LayoutOptions {
  const { partial = false, ...sizing } = options;
  const visible = filterBySchema(all.tables, scope);
  const visibleIds = new Set(visible.map((t) => t.id));
  const moving = new Set(movable.map((t) => t.id));
  const inTab = scope !== '(all)';
  return {
    ...sizing,
    fixed: visible.filter((t) => !moving.has(t.id)),
    obstacles: [
      // in a tab, other schemas' memos are hidden but still occupy the canvas
      ...memosAsObstacles(inTab ? all.memos : filterBySchema(all.memos, scope)),
      ...tablesAsObstacles(all.tables.filter((t) => !visibleIds.has(t.id)), sizing),
    ],
    origin:
      (partial || inTab) && movable.length > 0
        ? { x: Math.min(...movable.map((t) => t.position.x)), y: Math.min(...movable.map((t) => t.position.y)) }
        : undefined,
  };
}
