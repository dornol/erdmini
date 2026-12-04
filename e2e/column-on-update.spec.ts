import { expect, test } from 'playwright/test';
import { savedSchema } from './helpers/local-schema';

const MYSQL = "CREATE TABLE `posts` (`id` int NOT NULL, `title` varchar(100), `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (`id`));";

test('MySQL ON UPDATE CURRENT_TIMESTAMP imports and edits on the column', async ({ page }) => {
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
  await expect.poll(async () => (await column('updated_at'))?.onUpdate).toBe('CURRENT_TIMESTAMP');

  await page.locator(`.column-row[data-column-id="${(await column('updated_at'))!.id}"]`).dblclick();
  const popup = page.getByTestId('column-edit-popup');
  const onUpdate = popup.locator('#ce-on-update');
  await expect(onUpdate).toHaveValue('CURRENT_TIMESTAMP');
  await onUpdate.fill('');
  await expect.poll(async () => (await column('updated_at'))?.onUpdate).toBeUndefined();
  await onUpdate.fill('CURRENT_TIMESTAMP');
  await expect.poll(async () => (await column('updated_at'))?.onUpdate).toBe('CURRENT_TIMESTAMP');
  await popup.locator('.close-btn, [aria-label="Close"]').first().click();

  // a text column has no ON UPDATE field
  await page.locator(`.column-row[data-column-id="${(await column('title'))!.id}"]`).dblclick();
  await expect(page.getByTestId('column-edit-popup').locator('#ce-on-update')).toHaveCount(0);
});
