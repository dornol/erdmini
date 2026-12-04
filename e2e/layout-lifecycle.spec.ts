import { expect, test } from 'playwright/test';
import type { ERDSchema } from '../src/lib/types/erd';
import { importSchema, savedSchema } from './helpers/local-schema';

for (const algorithm of ['Auto (recommended)', 'Hubs & branches', 'Smart', 'Grid', 'Hierarchical', 'Hierarchical (left to right)', 'Radial', 'Radial Tree']) {
  test(`${algorithm} layout changes only positions and supports undo, redo and reload`, async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 }); await page.goto('/'); await page.getByTestId('create-project').click();
    const model: ERDSchema = { version: '1', domains: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), memos: [],
      tables: ['root', 'child', 'leaf'].map((name, i) => ({ id: name, name, position: { x: 91 + i * 311, y: 133 + i * 113 }, comment: `Retain ${name}`,
        columns: [{ id: `${name}_id`, name: 'id', type: 'INT', nullable: false, primaryKey: true, unique: true, autoIncrement: false }],
        foreignKeys: i ? [{ id: `${name}_fk`, columnIds: [`${name}_id`], referencedTableId: i === 1 ? 'root' : 'child', referencedColumnIds: [i === 1 ? 'root_id' : 'child_id'], onDelete: 'CASCADE', onUpdate: 'RESTRICT' }] : [], uniqueKeys: [], indexes: [] })),
    };
    await importSchema(page, model); await expect.poll(async () => (await savedSchema(page))?.tables.length).toBe(3); const before = (await savedSchema(page))!;
    await page.locator('.canvas-bottom-bar button[title*="Auto Layout"]').click(); await page.getByRole('menuitem', { name: algorithm === 'Smart' ? 'Smart (beta)' : algorithm, exact: true }).click();
    await expect.poll(async () => (await savedSchema(page))!.tables.map(t => t.position)).not.toEqual(before.tables.map(t => t.position)); const after = (await savedSchema(page))!;
    expect(new Set(after.tables.map(t => `${t.position.x},${t.position.y}`)).size).toBe(3); for (const t of after.tables) { expect(Number.isFinite(t.position.x)).toBe(true); expect(Number.isFinite(t.position.y)).toBe(true); }
    const metadata = (s: ERDSchema) => s.tables.map(({ position, ...table }) => table); expect(metadata(after)).toEqual(metadata(before)); expect(after.memos).toEqual(before.memos); expect(after.domains).toEqual(before.domains);
    await expect(page.getByRole('button', { name: 'FK line', exact: true })).toHaveCount(2);
    await page.getByRole('button', { name: /^Undo/ }).click(); await expect.poll(async () => (await savedSchema(page))!.tables).toEqual(before.tables);
    await page.getByRole('button', { name: /^Redo/ }).click(); await expect.poll(async () => (await savedSchema(page))!.tables).toEqual(after.tables);
    await page.reload(); await expect(page.getByTestId('table-card')).toHaveCount(3); expect((await savedSchema(page))!.tables).toEqual(after.tables); await expect(page.getByRole('button', { name: 'FK line', exact: true })).toHaveCount(2);
  });
}

test('with some tables selected, auto layout arranges only the selection and keeps it in place', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 }); await page.goto('/'); await page.getByTestId('create-project').click();
  const col = (name: string) => [{ id: `${name}_id`, name: 'id', type: 'INT', nullable: false, primaryKey: true, unique: true, autoIncrement: false }];
  const model: ERDSchema = { version: '1', domains: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), memos: [],
    tables: [
      { id: 'a', name: 'a', position: { x: 900, y: 600 }, columns: col('a'), foreignKeys: [], uniqueKeys: [], indexes: [] },
      { id: 'b', name: 'b', position: { x: 1500, y: 900 }, columns: col('b'), foreignKeys: [], uniqueKeys: [], indexes: [] },
      { id: 'c', name: 'c', position: { x: 40, y: 40 }, columns: col('c'), foreignKeys: [], uniqueKeys: [], indexes: [] },
    ],
  };
  await importSchema(page, model); await expect.poll(async () => (await savedSchema(page))?.tables.length).toBe(3);
  const rows = page.locator('.table-item'); await rows.nth(0).click(); await rows.nth(1).click({ modifiers: ['ControlOrMeta'] }); // a, b (creation order)
  await page.locator('.canvas-bottom-bar button[title*="Auto Layout"]').click();
  await expect(page.getByText('Only 2 selected')).toBeVisible();
  await page.getByRole('menuitem', { name: 'Grid', exact: true }).click();
  await expect.poll(async () => (await savedSchema(page))!.tables.find(t => t.id === 'b')!.position).not.toEqual({ x: 1500, y: 900 });
  const pos = new Map((await savedSchema(page))!.tables.map(t => [t.id, t.position]));
  expect(pos.get('c')).toEqual({ x: 40, y: 40 });
  expect(Math.min(pos.get('a')!.x, pos.get('b')!.x)).toBe(900); expect(Math.min(pos.get('a')!.y, pos.get('b')!.y)).toBe(600);
  await expect(page.getByText('Arranged 2 selected tables')).toBeVisible();
});

test('auto layout in one schema tab keeps that schema in place and off the other schemas', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 }); await page.goto('/'); await page.getByTestId('create-project').click();
  const t = (name: string, schema: string, x: number, y: number, refs: string[] = []) => ({ id: name, name, schema, position: { x, y },
    columns: [{ id: `${name}_id`, name: 'id', type: 'INT', nullable: false, primaryKey: true, unique: true, autoIncrement: false }, ...refs.map(r => ({ id: `${name}_${r}`, name: `${r}_id`, type: 'INT', nullable: true, primaryKey: false, unique: false, autoIncrement: false }))],
    foreignKeys: refs.map(r => ({ id: `${name}_fk_${r}`, columnIds: [`${name}_${r}`], referencedTableId: r, referencedColumnIds: [`${r}_id`], onDelete: 'NO ACTION' as const, onUpdate: 'NO ACTION' as const })), uniqueKeys: [], indexes: [] });
  const model: ERDSchema = { version: '1', domains: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), memos: [], schemas: ['sales', 'hr'],
    tables: [t('customers', 'sales', 40, 40), t('orders', 'sales', 340, 40, ['customers', 'employees']), t('invoices', 'sales', 640, 40, ['orders']),
      t('employees', 'hr', 40, 700, ['departments']), t('departments', 'hr', 340, 700), t('salaries', 'hr', 640, 700, ['employees'])] };
  await importSchema(page, model); await expect.poll(async () => (await savedSchema(page))?.tables.length).toBe(6);
  await page.locator('.schema-tab').filter({ hasText: /^hr$/ }).click();
  await page.locator('.canvas-bottom-bar button[title*="Auto Layout"]').click(); await page.getByRole('menuitem', { name: 'Hierarchical (left to right)', exact: true }).click();
  await expect.poll(async () => (await savedSchema(page))!.tables.find(t => t.id === 'salaries')!.position).not.toEqual({ x: 640, y: 700 });
  const after = (await savedSchema(page))!; const box = (p: { x: number; y: number }) => ({ ...p, w: 220, h: 37 + 2 * 26 + 8 });
  const sales = after.tables.filter(t => t.schema === 'sales'), hr = after.tables.filter(t => t.schema === 'hr');
  expect(sales.map(t => t.position)).toEqual(model.tables.filter(t => t.schema === 'sales').map(t => t.position));
  for (const a of hr.map(t => box(t.position))) for (const b of sales.map(t => box(t.position))) expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false);
  expect(Math.min(...hr.map(t => t.position.y))).toBe(700);
});
