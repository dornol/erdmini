import type { Table } from '#lib/types/erd.ts';

/** Shared spacing and building blocks for the auto-layout algorithms. */

export const GAP_X = 60;
export const GAP_Y = 60;
export const MARGIN = 40;
export const GROUP_GAP = 80;

export type Pos = { x: number; y: number };
export type SubLayout = { positions: Map<string, Pos>; width: number; height: number };

/** Rendered size of a table card, used for spacing and overlap avoidance. */
export interface TableSizer {
  w(table: Table): number;
  h(table: Table): number;
  /**
   * Vertical offset from the card's top to the centre of a column's row (where
   * FK lines attach), or undefined if the column isn't drawn. Optional: layouts
   * that align FK rows fall back to card centres without it.
   */
  rowCenter?(table: Table, columnId: string): number | undefined;
}

/** Lay out tables row-major in `cols` columns; each column is as wide as its widest table. */
export function packGrid(sorted: Table[], cols: number, sz: TableSizer): SubLayout {
  const positions = new Map<string, Pos>();
  if (sorted.length === 0) return { positions, width: 0, height: 0 };

  const actualCols = Math.min(sorted.length, cols);
  const rows = Math.ceil(sorted.length / actualCols);

  const colW = new Array<number>(actualCols).fill(0);
  const rowH = new Array<number>(rows).fill(0);
  sorted.forEach((table, i) => {
    const c = i % actualCols;
    const r = Math.floor(i / actualCols);
    colW[c] = Math.max(colW[c], sz.w(table));
    rowH[r] = Math.max(rowH[r], sz.h(table));
  });

  const colX = new Array<number>(actualCols).fill(0);
  for (let c = 1; c < actualCols; c++) colX[c] = colX[c - 1] + colW[c - 1] + GAP_X;
  const rowY = new Array<number>(rows).fill(0);
  for (let r = 1; r < rows; r++) rowY[r] = rowY[r - 1] + rowH[r - 1] + GAP_Y;

  sorted.forEach((table, i) => {
    positions.set(table.id, { x: colX[i % actualCols], y: rowY[Math.floor(i / actualCols)] });
  });

  return {
    positions,
    width: colX[actualCols - 1] + colW[actualCols - 1],
    height: rowY[rows - 1] + rowH[rows - 1],
  };
}

/**
 * Pack sub-layouts left-to-right into rows ("shelves"), wrapping so the result
 * stays roughly as wide as it is tall. Input order is kept (put the largest first).
 */
export function shelfPack(blocks: SubLayout[], gap = GROUP_GAP): SubLayout {
  if (blocks.length === 0) return { positions: new Map(), width: 0, height: 0 };
  if (blocks.length === 1) return blocks[0];

  const area = blocks.reduce((s, b) => s + (b.width + gap) * (b.height + gap), 0);
  const maxRowW = Math.max(...blocks.map((b) => b.width), Math.sqrt(area) * 1.2);

  const positions = new Map<string, Pos>();
  let x = 0, y = 0, rowH = 0, width = 0;
  for (const b of blocks) {
    if (x > 0 && x + b.width > maxRowW) {
      y += rowH + gap;
      x = 0;
      rowH = 0;
    }
    for (const [id, p] of b.positions) positions.set(id, { x: p.x + x, y: p.y + y });
    width = Math.max(width, x + b.width);
    rowH = Math.max(rowH, b.height);
    x += b.width + gap;
  }
  return { positions, width, height: y + rowH };
}

/**
 * Order the groups' sub-layouts for the meta-grid so groups sharing FKs sit
 * close together: starting from `base` order, swap pairs while that shortens
 * the total distance of cross-group FKs in the arranged result (measured on
 * the real block sizes via `arrange`, by default arrangeSubLayouts). Only strict improvements are
 * taken, so ties — and schemas without cross-group FKs — keep `base` order.
 */
export function orderGroupsByLinks(
  tables: Table[],
  base: string[],
  subs: Map<string, SubLayout>,
  arrange: (blocks: SubLayout[]) => Map<string, Pos> = arrangeSubLayouts,
): string[] {
  if (base.length <= 2) return base;
  const groupOf = new Map<string, string>();
  for (const [g, sl] of subs) for (const id of sl.positions.keys()) groupOf.set(id, g);
  const links: [string, string][] = [];
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      const a = groupOf.get(t.id), b = groupOf.get(fk.referencedTableId);
      if (a !== undefined && b !== undefined && a !== b) links.push([t.id, fk.referencedTableId]);
    }
  }
  if (links.length === 0) return base;

  const cost = (order: string[]) => {
    const pos = arrange(order.map((g) => subs.get(g)!));
    return links.reduce((s, [a, b]) => {
      const p = pos.get(a)!, q = pos.get(b)!;
      return s + Math.hypot(p.x - q.x, p.y - q.y);
    }, 0);
  };
  const order = [...base];
  let best = cost(order);
  for (let improved = true, pass = 0; improved && pass < 20; pass++) {
    improved = false;
    for (let i = 0; i < order.length; i++) {
      for (let j = i + 1; j < order.length; j++) {
        [order[i], order[j]] = [order[j], order[i]];
        const c = cost(order);
        if (c < best - 1e-6) { best = c; improved = true; }
        else [order[i], order[j]] = [order[j], order[i]];
      }
    }
  }
  return order;
}

/** Arrange sub-layouts in a meta-grid with GROUP_GAP spacing, apply MARGIN */
export function arrangeSubLayouts(subLayouts: SubLayout[]): Map<string, Pos> {
  const result = new Map<string, Pos>();
  if (subLayouts.length === 1) {
    for (const [id, pos] of subLayouts[0].positions) {
      result.set(id, { x: pos.x + MARGIN, y: pos.y + MARGIN });
    }
    return result;
  }

  const metaCols = Math.ceil(Math.sqrt(subLayouts.length));
  const metaRows = Math.ceil(subLayouts.length / metaCols);

  const metaColW = new Array<number>(metaCols).fill(0);
  const metaRowH = new Array<number>(metaRows).fill(0);
  subLayouts.forEach((sl, i) => {
    const mc = i % metaCols;
    const mr = Math.floor(i / metaCols);
    metaColW[mc] = Math.max(metaColW[mc], sl.width);
    metaRowH[mr] = Math.max(metaRowH[mr], sl.height);
  });

  const metaX = new Array<number>(metaCols).fill(MARGIN);
  for (let c = 1; c < metaCols; c++) {
    metaX[c] = metaX[c - 1] + metaColW[c - 1] + GAP_X + GROUP_GAP;
  }
  const metaY = new Array<number>(metaRows).fill(MARGIN);
  for (let r = 1; r < metaRows; r++) {
    metaY[r] = metaY[r - 1] + metaRowH[r - 1] + GAP_Y + GROUP_GAP;
  }

  subLayouts.forEach((sl, i) => {
    const mc = i % metaCols;
    const mr = Math.floor(i / metaCols);
    const ox = metaX[mc];
    const oy = metaY[mr];
    for (const [id, pos] of sl.positions) {
      result.set(id, { x: pos.x + ox, y: pos.y + oy });
    }
  });

  return result;
}
