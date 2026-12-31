import { deflateSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { test, expect, type APIRequestContext, type Page } from 'playwright/test';

const now = '2026-01-01T00:00:00.000Z';
const schema = (name: string) => ({
  version: '1', domains: [], memos: [], createdAt: now, updatedAt: now,
  tables: [{ id: `t_${name}`, name, columns: [], foreignKeys: [], uniqueKeys: [], indexes: [], position: { x: 80, y: 80 } }],
});
const shortId = () => randomUUID().replaceAll('-', '').slice(0, 8);

let admin: APIRequestContext;
let adminId: string;
const users: string[] = [];

async function login(request: APIRequestContext, username: string, password: string) {
  await expect.poll(async () => (await request.post('/api/auth/login', { data: { username, password } })).status(),
    { timeout: 70_000, intervals: [5_000] }).toBe(200);
}

test.setTimeout(120_000);

test.beforeAll(async ({ playwright, baseURL }) => {
  admin = await playwright.request.newContext({ baseURL });
  await login(admin, 'e2e-admin', 'e2e-password');
  adminId = (await (await admin.get('/api/admin/users')).json()).find((u: { username: string }) => u.username === 'e2e-admin').id;
});

test.afterEach(async () => {
  const before = await admin.get('/api/storage/index');
  const original = before.ok() ? await before.json() : { version: '1', activeProjectId: '', projects: [] };
  for (const id of users.splice(0)) {
    const response = await admin.delete(`/api/admin/users/${id}`);
    expect([200, 404]).toContain(response.status());
  }
  await admin.put('/api/storage/index', { data: original });
});

test.afterAll(async () => { await admin.dispose(); });

/** Signs a regular user in on `page` with the given number of projects. */
async function userWithProjects(page: Page, count: number) {
  const username = `safety-${randomUUID()}`;
  const created = await admin.post('/api/admin/users', { data: { username, displayName: username, password: 'password' } });
  const id = (await created.json()).id as string;
  users.push(id);
  await login(page.request, username, 'password');
  const ids = Array.from({ length: count }, shortId);
  const projects = ids.map((p) => ({ id: p, name: `Project ${p}`, createdAt: now, updatedAt: now, lastOpenedAt: now }));
  expect((await page.request.put('/api/storage/index', { data: { version: '1', activeProjectId: ids[0], projects } })).ok()).toBeTruthy();
  for (const p of ids) expect((await page.request.put(`/api/storage/schemas/${p}`, { data: schema(`own_${p}`) })).ok()).toBeTruthy();
  return { id, ids };
}
const indexIds = async (page: Page) =>
  (await (await page.request.get('/api/storage/index')).json()).projects.map((p: { id: string }) => p.id);

test('a share link never overwrites the open project, even after permissions refresh', async ({ page }) => {
  const { ids } = await userWithProjects(page, 1);
  const hash = deflateSync(JSON.stringify({ n: 'other', s: schema('shared_table') })).toString('base64url');
  await page.goto(`/#s=${hash}`);
  await page.getByRole('alertdialog').getByRole('button', { name: 'OK', exact: true }).click();
  await expect(page.getByTestId('table-card')).toContainText('shared_table');
  // The permission refresh runs every 10 seconds and also on focus.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(12_000);
  await expect(page.getByTestId('readonly-badge')).toBeVisible();
  const saved = await (await page.request.get(`/api/storage/schemas/${ids[0]}`)).json();
  expect(saved.tables.map((t: { name: string }) => t.name)).toEqual([`own_${ids[0]}`]);

  await page.getByTestId('project-menu-toggle').click();
  await page.locator('.project-item.active .project-item-label').click();
  // By name: both cards are on screen while the shared one fades out.
  await expect(page.getByTestId('table-card').filter({ hasText: `own_${ids[0]}` })).toBeVisible();
  await expect(page.getByTestId('table-card').filter({ hasText: 'shared_table' })).toHaveCount(0);
  await expect(page.getByTestId('readonly-badge')).toBeHidden();
});

test('a regular user can duplicate and delete projects', async ({ page }) => {
  const { ids } = await userWithProjects(page, 1);
  await page.goto('/');
  await expect(page.getByTestId('table-card')).toBeVisible();
  await page.getByTestId('project-menu-toggle').click();
  await page.locator('.project-item.active').hover();
  await page.getByTitle('Duplicate project').click();
  await expect(page.getByTestId('project-menu-toggle')).toContainText('(copy)');
  await expect.poll(async () => (await indexIds(page)).length).toBe(2);
  const copy = (await indexIds(page)).find((id: string) => id !== ids[0]);
  expect((await page.request.get(`/api/storage/schemas/${copy}`)).ok()).toBeTruthy();

  await page.getByTestId('project-menu-toggle').click();
  await page.locator('.project-item.active').hover();
  await page.locator('.project-item.active').getByTestId('project-delete').click();
  await page.getByRole('alertdialog').getByRole('button', { name: /delete/i }).click();
  await expect.poll(() => indexIds(page)).toEqual([ids[0]]);
  expect((await admin.get(`/api/storage/schemas/${copy}`)).status()).toBe(404);
  expect((await admin.get(`/api/storage/canvas/${copy}`)).status()).toBe(404);
});

test('removing a shared project only takes it off the list', async ({ page, browser }) => {
  const owner = await (await browser.newContext()).newPage();
  const { ids: [shared] } = await userWithProjects(owner, 1);
  const { id: viewerId, ids: [own] } = await userWithProjects(page, 1);
  expect((await owner.request.post(`/api/storage/projects/${shared}/permissions`, { data: { userId: viewerId, permission: 'viewer' } })).status()).toBe(201);
  const index = await (await page.request.get('/api/storage/index')).json();
  const entry = { id: shared, name: '[shared] theirs', createdAt: now, updatedAt: now, lastOpenedAt: now };
  await page.request.put('/api/storage/index', { data: { ...index, projects: [...index.projects, entry] } });
  await page.goto('/');
  await expect(page.getByTestId('table-card')).toBeVisible();
  await page.getByTestId('project-menu-toggle').click();
  const item = page.locator('.project-item').filter({ hasText: '[shared] theirs' }).first();
  await item.hover();
  await item.getByTestId('project-delete').click();
  await page.getByRole('alertdialog').getByRole('button', { name: /delete/i }).click();
  await expect.poll(() => indexIds(page)).toEqual([own]);
  expect((await owner.request.get(`/api/storage/schemas/${shared}`)).ok()).toBeTruthy();
  await owner.context().close();
});

for (const failing of ['index', 'schema'] as const) {
  test(`a temporary ${failing} failure offers a retry and leaves the project list intact`, async ({ page }) => {
    const { ids } = await userWithProjects(page, 2);
    const url = failing === 'index' ? '**/api/storage/index' : `**/api/storage/schemas/${ids[0]}`;
    await page.route(url, (route) => route.request().method() === 'GET' ? route.fulfill({ status: 503, body: '' }) : route.continue());
    await page.goto('/');
    await expect(page.getByTestId('project-load-error')).toBeVisible();
    expect(await indexIds(page)).toEqual(ids);
    await page.unroute(url);
    await page.getByTestId('project-load-error').getByRole('button').click();
    await expect(page.getByTestId('table-card')).toContainText(`own_${ids[0]}`);
  });
}

test('deleting a user hands over projects the admin already had a share on', async ({ page }) => {
  const { id, ids } = await userWithProjects(page, 2);
  expect((await page.request.post(`/api/storage/projects/${ids[0]}/permissions`, { data: { userId: adminId, permission: 'viewer' } })).status()).toBe(201);
  expect((await admin.delete(`/api/admin/users/${id}`)).status()).toBe(200);
  const index = await (await admin.get('/api/storage/index')).json();
  expect(index.projects.map((p: { id: string }) => p.id)).toEqual(expect.arrayContaining(ids));
  await admin.put('/api/storage/index', { data: { ...index, activeProjectId: '', projects: index.projects.filter((p: { id: string }) => !ids.includes(p.id)) } });
  for (const p of ids) expect((await admin.delete(`/api/storage/schemas/${p}`)).ok()).toBeTruthy();
});

test('opening a project never overwrites a change stored meanwhile, and edits still save', async ({ page }) => {
  const { ids } = await userWithProjects(page, 1);
  const path = `/api/storage/schemas/${ids[0]}`;
  const stored = async () => (await (await page.request.get(path)).json()).tables.map((t: { name: string }) => t.name);
  const writes: string[] = [];
  page.on('request', (r) => { if (r.method() === 'PUT' && r.url().endsWith(path)) writes.push(r.url()); });
  // The page gets the schema as it was just before someone else changes it.
  let stale = true;
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() !== 'GET' || !stale) return route.continue();
    stale = false;
    const response = await route.fetch();
    expect((await admin.put(path, { data: schema('stored_meanwhile') })).ok()).toBeTruthy();
    await route.fulfill({ response });
  });
  // The viewport is saved by the same autosave, so its write shows that autosave has run.
  const autosaved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith(`/api/storage/canvas/${ids[0]}`));
  await page.goto('/');
  await autosaved;
  await page.waitForLoadState('networkidle');
  expect(writes).toEqual([]);
  expect(await stored()).toEqual(['stored_meanwhile']);

  await page.reload();
  await expect(page.getByTestId('table-card')).toContainText('stored_meanwhile');
  await page.getByTestId('table-card').click();
  await page.getByTestId('table-name-input').fill('edited');
  await page.getByTestId('table-name-input').press('Enter');
  await expect.poll(stored).toEqual(['edited']);
});

test('the last active admin cannot be deactivated', async () => {
  const others = (await (await admin.get('/api/admin/users')).json()).filter((u: { id: string; role: string; status: string }) => u.id !== adminId && u.role === 'admin' && u.status === 'active');
  test.skip(others.length > 0, 'another active admin exists');
  expect((await admin.put(`/api/admin/users/${adminId}`, { data: { status: 'pending' } })).status()).toBe(400);
  expect((await admin.get('/api/admin/users')).status()).toBe(200);
});

async function renameTable(page: Page, name: string) {
  await page.getByTestId('table-card').click();
  await page.getByTestId('table-name-input').fill(name);
  await page.getByTestId('table-name-input').press('Enter');
}

for (const leave of ['reload', 'close', 'another page'] as const) {
  test(`an edit made right before leaving by ${leave} is kept`, async ({ page, context }) => {
    const { ids } = await userWithProjects(page, 1);
    const stored = async () => (await (await context.request.get(`/api/storage/schemas/${ids[0]}`)).json()).tables.map((t: { name: string }) => t.name);
    await page.goto('/');
    await expect(page.getByTestId('table-card')).toBeVisible();
    await page.waitForLoadState('networkidle');
    await renameTable(page, 'last_edit');
    if (leave === 'reload') await page.reload();
    else if (leave === 'close') await page.close({ runBeforeUnload: true });
    else await page.goto('/dictionary');
    await expect.poll(stored).toEqual(['last_edit']);
  });
}

test('leaving with a large unsaved project asks first and saves meanwhile', async ({ page }) => {
  const { ids } = await userWithProjects(page, 1);
  const path = `/api/storage/schemas/${ids[0]}`;
  const stored = async () => (await (await page.request.get(path)).json()).tables[0].name;
  const large = schema('large');
  expect((await page.request.put(path, { data: { ...large, tables: [{ ...large.tables[0], comment: 'x'.repeat(200_000) }] } })).ok()).toBeTruthy();
  const asked: string[] = [];
  page.on('dialog', async (dialog) => {
    asked.push(dialog.type());
    await expect.poll(stored).toBe('large_edit');
    await dialog.accept();
  });
  await page.goto('/');
  await expect(page.getByTestId('table-card')).toBeVisible();
  await page.waitForLoadState('networkidle');
  await renameTable(page, 'large_edit');
  await page.reload();
  expect(asked).toEqual(['beforeunload']);
  await expect(page.getByTestId('table-card')).toContainText('large_edit');
  await page.waitForLoadState('networkidle');
  // Nothing is unsaved now, so leaving does not ask.
  await page.reload();
  expect(asked).toHaveLength(1);
});

/** An MCP client working as the user signed in on `page`. */
async function mcpClient(page: Page) {
  const created = await page.request.post('/api/my/api-keys', { data: { name: 'Merge E2E key' } });
  expect(created.status()).toBe(201);
  const { key } = await created.json() as { key: string };
  return async (name: string, args: Record<string, unknown>) => {
    const response = await page.request.post('/mcp', {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    const body = await response.json();
    expect(body.error).toBeUndefined();
    expect(body.result.isError).not.toBe(true);
  };
}

for (const connected of [true, false]) {
  test(`an edit and an MCP change made at the same time are both kept ${connected ? 'live' : 'without a live connection'}`, async ({ page }) => {
    const { ids } = await userWithProjects(page, 1);
    const path = `/api/storage/schemas/${ids[0]}`;
    const mcp = await mcpClient(page);
    const names = (tables: { name: string }[]) => tables.map((t) => t.name).sort();
    const stored = async () => names((await (await page.request.get(path)).json()).tables);
    if (!connected) await page.routeWebSocket('**/collab', (ws) => ws.close());
    await page.goto('/');
    await expect(page.getByTestId('table-card')).toBeVisible();
    await page.waitForLoadState('networkidle');

    // The page's save is on its way when MCP changes the project.
    const statuses: number[] = [];
    let first = true;
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      if (first) {
        first = false;
        await mcp('add_table', { projectId: ids[0], name: 'from_mcp' });
      }
      const response = await route.fetch();
      statuses.push(response.status());
      await route.fulfill({ response });
    });
    await renameTable(page, 'edited');
    await expect.poll(stored).toEqual(['edited', 'from_mcp']);
    await expect(page.getByTestId('table-card').filter({ hasText: 'edited' })).toBeVisible();
    await expect(page.getByTestId('table-card').filter({ hasText: 'from_mcp' })).toBeVisible();
    expect(statuses).toEqual([409, 200]);

    await page.waitForLoadState('networkidle');
    await page.reload();
    await expect(page.getByTestId('table-card')).toHaveCount(2);
    expect(await stored()).toEqual(['edited', 'from_mcp']);
  });
}

test('a save names the revision it is based on, and only changes from outside the editor make it outdated', async ({ page }) => {
  const { ids } = await userWithProjects(page, 1);
  const path = `/api/storage/schemas/${ids[0]}`;
  const read = async () => {
    const response = await page.request.get(path);
    return { revision: response.headers()['x-schema-revision'], name: (await response.json()).tables[0].name };
  };
  const save = (name: string, revision?: string) =>
    page.request.put(path, { data: schema(name), headers: revision === undefined ? {} : { 'X-Schema-Revision': revision } });

  const { revision } = await read();
  // Two editors of one room exchange their edits over the WebSocket, so their saves never conflict.
  for (const name of ['first_editor', 'second_editor']) {
    const response = await save(name, revision);
    expect(response.status()).toBe(200);
    expect(response.headers()['x-schema-revision']).toBe(revision);
  }
  expect((await save('restored')).status()).toBe(200);
  const refused = await save('outdated', revision);
  expect(refused.status()).toBe(409);
  expect((await refused.json()).tables[0].name).toBe('restored');
  const current = await read();
  expect(current.name).toBe('restored');
  expect(refused.headers()['x-schema-revision']).toBe(current.revision);
  expect((await save('merged', current.revision)).status()).toBe(200);
});
