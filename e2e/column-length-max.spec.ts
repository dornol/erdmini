import { expect, test } from 'playwright/test';
import { savedSchema } from './helpers/local-schema';

const MSSQL = `CREATE TABLE [dbo].[Notes](
	[Id] [int] IDENTITY(1,1) NOT NULL,
	[Body] [nvarchar](max) NULL,
	[Title] [nvarchar](120) NULL,
 CONSTRAINT [PK_Notes] PRIMARY KEY CLUSTERED ([Id] ASC)
)
GO`;

test('SQL Server (max) lengths import as MAX and edit as a toggle', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('create-project').click();

  await page.getByTestId('import-menu-toggle').click();
  await page.getByTestId('import-menu').getByRole('menuitem', { name: 'DDL', exact: true }).click();
  const importer = page.getByTestId('ddl-modal');
  await importer.getByRole('button', { name: 'DDL', exact: true }).click();
  await importer.getByTestId('ddl-import-input').fill(MSSQL);
  await importer.locator('.dialect-select-wrap .ss-trigger').click();
  await page.locator('.ss-dropdown .ss-item').filter({ hasText: /^MSSQL( [(]auto[)])?$/ }).click();
  await importer.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(importer.locator('.msg-success')).toBeVisible();
  await importer.locator('.close-btn').click();

  const body = () => savedSchema(page).then((s) => s?.tables[0]?.columns.find((c) => c.name === 'Body'));
  await expect.poll(async () => (await body())?.length).toBe('MAX');

  // the editor shows MAX as a pressed toggle with the number input disabled
  const bodyId = (await body())!.id;
  await page.locator(`.column-row[data-column-id="${bodyId}"]`).dblclick();
  const popup = page.getByTestId('column-edit-popup');
  const length = popup.locator('#ce-length');
  const toggle = popup.locator('.max-toggle');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(length).toBeDisabled();
  await expect(length).toHaveAttribute('placeholder', 'MAX');

  // toggling off gives an editable number; toggling on restores MAX
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(length).toBeEnabled();
  await length.fill('500');
  await expect.poll(async () => (await body())?.length).toBe(500);
  await toggle.click();
  await expect.poll(async () => (await body())?.length).toBe('MAX');

  // types without MAX hide the toggle and drop the MAX length
  await popup.locator('.ss-trigger').first().click();
  await page.locator('.ss-dropdown .ss-item').filter({ hasText: /^CHAR$/ }).click();
  await expect(toggle).toHaveCount(0);
  await expect.poll(async () => (await body())?.length).toBeUndefined();
});
