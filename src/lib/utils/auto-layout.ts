import type { Memo, Table } from '#lib/types/erd.ts';
import type { ColumnDisplayMode } from '#lib/store/canvas.svelte.ts';
import { getFilteredColumnCount, getFilteredColumns } from './column-filter';
import { TABLE_W, HEADER_H, COMMENT_H, ROW_H, BOTTOM_PAD } from '#lib/constants/layout.ts';
import { MARGIN, packGrid, type Pos, type SubLayout, type TableSizer } from './layout-shared';
import { hierarchicalLayout, type LayerDirection } from './layout-hierarchical';
import { hubLayout } from './layout-hub';
import { layoutScore, measureLayout, fkPairs } from './layout-score';
import { bfsOrder, hasGroups, withGroupClustering } from './layout-grouping';
import { radialLayoutFlat, radialLayoutSingle, radialTreeLayoutFlat, radialTreeLayoutSingle } from './layout-radial';
import { smartLayoutFlat } from './layout-smart';
import { placeBlock, type LayoutRect } from './layout-place';

/** A concrete algorithm. */
export type BaseLayoutType = 'grid' | 'hierarchical' | 'hierarchical-lr' | 'radial' | 'radial-tree' | 'smart' | 'hub';
/** 'auto' tries the candidates in AUTO_CANDIDATES and keeps the best-scoring one (see recommendLayout). */
export type LayoutType = BaseLayoutType | 'auto';

export type { TableSizer };

function makeSizer(options?: LayoutOptions): TableSizer {
  const widths = options?.tableWidths;
  const mode = options?.columnDisplayMode ?? 'all';
  return {
    w: (t) => Math.max(TABLE_W, widths?.get(t.id) ?? TABLE_W),
    // Same formula as the canvas card (Canvas.svelte) so spacing matches what is drawn
    h: (t) =>
      HEADER_H + (t.comment ? COMMENT_H : 0) + getFilteredColumnCount(t, mode) * ROW_H + BOTTOM_PAD,
    // Same attachment point as RelationLines.colY()
    rowCenter: (t, columnId) => {
      const idx = getFilteredColumns(t, mode).findIndex((c) => c.id === columnId);
      return idx < 0 ? undefined : HEADER_H + (t.comment ? COMMENT_H : 0) + idx * ROW_H + ROW_H / 2;
    },
  };
}

// ─── Grid Layout ────────────────────────────────────────────────────

function gridLayoutSingle(sorted: Table[], sz: TableSizer): SubLayout {
  return packGrid(sorted, Math.ceil(Math.sqrt(sorted.length)), sz);
}

function gridLayoutFlat(tables: Table[], sz: TableSizer): Map<string, Pos> {
  if (tables.length === 0) return new Map();
  const sl = gridLayoutSingle(bfsOrder(tables), sz);
  const result = new Map<string, Pos>();
  for (const [id, pos] of sl.positions) {
    result.set(id, { x: pos.x + MARGIN, y: pos.y + MARGIN });
  }
  return result;
}

// ─── Hierarchical Layout ────────────────────────────────────────────
// Sugiyama-style layered layout — see layout-hierarchical.ts

function hierarchicalLayoutFlat(tables: Table[], sz: TableSizer, dir: LayerDirection): Map<string, Pos> {
  if (tables.length === 0) return new Map();
  const sl = hierarchicalLayout(tables, sz, dir);
  const result = new Map<string, Pos>();
  for (const [id, pos] of sl.positions) {
    result.set(id, { x: pos.x + MARGIN, y: pos.y + MARGIN });
  }
  return result;
}

// ─── Public API ─────────────────────────────────────────────────────

export interface LayoutOptions {
  groupByGroup?: boolean;
  /**
   * Optional per-table actual rendered widths (from canvasState.tableWidths).
   * Every layout uses these for spacing so tables with long names don't overlap
   * their neighbors. Falls back to TABLE_W when not provided.
   */
  tableWidths?: Map<string, number>;
  /**
   * Column display mode of the canvas. In 'pk-fk-only' cards are shorter, so
   * layouts size rows from the visible column count. Defaults to 'all'.
   */
  columnDisplayMode?: ColumnDisplayMode;
  /**
   * Areas the layout must not cover, e.g. unattached memos or existing tables
   * when laying out newly imported ones. If the computed layout would overlap
   * any of them, the whole block is moved next to them.
   */
  obstacles?: LayoutRect[];
  /**
   * Tables that stay where they are (locked tables, the unselected rest of the
   * diagram, existing tables on import). They are obstacles like `obstacles`,
   * and when the arranged tables have FKs to them the block is placed on the
   * side of them that keeps those FK lines shortest.
   */
  fixed?: Table[];
  /**
   * Preferred top-left of the arranged block (e.g. where the selected tables
   * were). If it would overlap obstacles, the nearest free spot is used.
   */
  origin?: Pos;
}

export type { LayoutRect };

/** Current on-canvas rectangles of the given tables, sized like the layout sizes them. */
export function tablesAsObstacles(
  tables: Table[],
  options?: Pick<LayoutOptions, 'tableWidths' | 'columnDisplayMode'>,
): LayoutRect[] {
  const sz = makeSizer(options);
  return tables.map((t) => ({ x: t.position.x, y: t.position.y, w: sz.w(t), h: sz.h(t) }));
}

/**
 * On-canvas rectangles of free-standing memos. Memos attached to a table are
 * drawn inside that table's card, so they take no canvas space.
 */
export function memosAsObstacles(memos: Memo[]): LayoutRect[] {
  return memos
    .filter((m) => !m.attachedTableId)
    .map((m) => ({ x: m.position.x, y: m.position.y, w: m.width, h: m.height }));
}

export function computeLayout(
  tables: Table[],
  type: LayoutType,
  options?: LayoutOptions,
): Map<string, Pos> {
  if (type === 'auto') return recommendLayout(tables, options).positions;
  const sz = makeSizer(options);
  return placeBlock(layoutByType(tables, type, sz, options), tables, sz, options);
}

/** Layouts 'auto' chooses between when the tables have FKs (without FKs it uses grid). */
export const AUTO_CANDIDATES: BaseLayoutType[] = ['hierarchical', 'hierarchical-lr', 'smart', 'hub'];

/**
 * Run every candidate layout and keep the most readable one by layoutScore
 * (fewest crossings and lines through cards, shortest lines, not lopsided).
 * Tables without any FK between them get a grid.
 */
export function recommendLayout(
  tables: Table[],
  options?: LayoutOptions,
): { type: BaseLayoutType; positions: Map<string, Pos> } {
  const sz = makeSizer(options);
  const finish = (type: BaseLayoutType, layout: Map<string, Pos>) => ({
    type,
    positions: placeBlock(layout, tables, sz, options),
  });
  if (fkPairs(tables).length === 0) return finish('grid', layoutByType(tables, 'grid', sz, options));

  let best: { type: BaseLayoutType; layout: Map<string, Pos>; score: number } | undefined;
  for (const type of AUTO_CANDIDATES) {
    const layout = layoutByType(tables, type, sz, options);
    const score = layoutScore(measureLayout(tables, layout, sz));
    if (!best || score < best.score) best = { type, layout, score };
  }
  return finish(best!.type, best!.layout);
}

function layoutByType(
  tables: Table[],
  type: BaseLayoutType,
  sz: TableSizer,
  options?: LayoutOptions,
): Map<string, Pos> {
  const grouped = options?.groupByGroup && hasGroups(tables);

  switch (type) {
    case 'grid':
      return grouped
        ? withGroupClustering(tables, (g) => gridLayoutSingle(bfsOrder(g), sz))
        : gridLayoutFlat(tables, sz);
    case 'hierarchical':
    case 'hierarchical-lr': {
      const dir: LayerDirection = type === 'hierarchical-lr' ? 'LR' : 'TB';
      return grouped
        ? withGroupClustering(tables, (g) => hierarchicalLayout(g, sz, dir))
        : hierarchicalLayoutFlat(tables, sz, dir);
    }
    case 'radial':
      return grouped
        ? withGroupClustering(tables, (g) => radialLayoutSingle(g, sz))
        : radialLayoutFlat(tables, sz);
    case 'radial-tree':
      return grouped
        ? withGroupClustering(tables, (g) => radialTreeLayoutSingle(g, sz))
        : radialTreeLayoutFlat(tables, sz);
    case 'hub':
      return grouped
        ? withGroupClustering(tables, (g) => hubLayout(g, sz))
        : offsetBy(hubLayout(tables, sz).positions, MARGIN);
    case 'smart':
      // Smart layout ignores groupByGroup
      return smartLayoutFlat(tables, sz);
  }
}

function offsetBy(positions: Map<string, Pos>, d: number): Map<string, Pos> {
  const out = new Map<string, Pos>();
  for (const [id, p] of positions) out.set(id, { x: Math.round(p.x + d), y: Math.round(p.y + d) });
  return out;
}
