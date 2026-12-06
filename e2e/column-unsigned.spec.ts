import { expect, test } from 'playwright/test';
import { importSchema, savedSchema } from './helpers/local-schema';

const MYSQL = 'CREATE TABLE `counters` (`id` bigint unsigned NOT NULL AUTO_INCREMENT, `hits` int unsigned NOT NULL DEFAULT 0, `label` varchar(20), PRIMARY KEY (`id`));';

test('MySQL UNSIGNED imports, shows on the card and toggles in the column popup', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('create-project').click();
  await page.getByTestId('import-menu-toggle').click();
  await page.getByTestId('import-menu').getByRole('menuitem', { name: 'DDL', exact: true }).click();
  const importer = page.getByTestId('ddl-modal');
  await importer.getByRole('button', { name: 'DDL', exact: true }).click();
  await importer.getByTestId('ddl-import-input').fill(MYSQL);
  await importer.locator('.dialect-select-wrap .ss-trigger').click();
  await page.locator('.ss-dropdown .ss-item').filter({ hasText: /^MySQL( [(]auto[)])?$/ }).click();
  await importer.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(importer.locator('.msg-success')).toBeVisible();
  await importer.locator('.close-btn').click();

  const column = (name: string) => savedSchema(page).then((s) => s?.tables[0]?.columns.find((c) => c.name === name));
  await expect.poll(async () => (await column('hits'))?.unsigned).toBe(true);
  const hitsRow = page.locator(`.column-row[data-column-id="${(await column('hits'))!.id}"]`);
  await expect(hitsRow.locator('.col-type')).toContainText('INT UN');

  await hitsRow.dblclick();
  const popup = page.getByTestId('column-edit-popup');
  const unsigned = popup.getByTestId('column-unsigned');
  await expect(unsigned).toBeChecked();
  await unsigned.uncheck();
  await expect.poll(async () => (await column('hits'))?.unsigned).toBeUndefined();
  await unsigned.check();
  await expect.poll(async () => (await column('hits'))?.unsigned).toBe(true);
  await popup.locator('.close-btn, [aria-label="Close"]').first().click();

  // a text column has no UNSIGNED flag
  await page.locator(`.column-row[data-column-id="${(await column('label'))!.id}"]`).dblclick();
  await expect(page.getByTestId('column-edit-popup').getByTestId('column-unsigned')).toHaveCount(0);
});

test('a domain with UNSIGNED: set in the domain form, carried to its linked column', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('create-project').click();
  const flags = { nullable: true, primaryKey: false, unique: false, autoIncrement: false };
  await importSchema(page, {
    version: '1', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), memos: [],
    domains: [{ id: 'd1', name: 'counter', type: 'INT', ...flags }],
    tables: [{ id: 't', name: 'stats', position: { x: 100, y: 100 }, foreignKeys: [], uniqueKeys: [], indexes: [], columns: [
      { id: 'c1', name: 'id', type: 'INT', ...flags, nullable: false, primaryKey: true },
      { id: 'c2', name: 'hits', type: 'INT', ...flags, domainId: 'd1' },
    ] }],
  });
  const hits = () => savedSchema(page).then((s) => s?.tables[0]?.columns.find((c) => c.name === 'hits'));
  await expect.poll(async () => (await hits())?.domainId).toBe('d1');

  await page.locator('.btn-tools').click();
  await page.getByRole('menuitem', { name: 'Domains', exact: true }).click();
  const dialog = page.locator('.backdrop[role="dialog"]');
  await dialog.locator('tr.display-row').filter({ hasText: 'counter' }).click();
  const form = dialog.locator('.edit-card');
  await form.getByTestId('domain-unsigned').check();
  await form.locator('.edit-btn-save').click();
  const impact = page.getByRole('alertdialog');
  await expect(impact).toContainText('stats.hits');
  await impact.getByRole('button', { name: 'Propagate changes?', exact: true }).click();
  await expect.poll(async () => (await savedSchema(page))?.domains[0]?.unsigned).toBe(true);
  await expect.poll(async () => (await hits())?.unsigned).toBe(true);
  await expect(dialog.locator('tr.display-row').filter({ hasText: 'counter' })).toContainText('INT UN');
});
