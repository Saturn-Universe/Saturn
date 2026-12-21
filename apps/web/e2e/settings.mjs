import assert from 'node:assert/strict';
import { chromium } from 'playwright';

// Deliberately large installed list. A remote registry is never contacted.
const modes = Array.from({ length: 10000 }, (_, n) =>
  n === 0
    ? { ref: 'default@1', displayName: 'Default' }
    : { ref: 'research-' + n + '@1', displayName: 'Research ' + n },
);
const browser = await chromium.launch({
  channel: process.env.SATURN_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
});
try {
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1340, height: 860 } });
  const errors = [],
    writes = [],
    sessions = [{ id: 'old', workspaceId: 'w', title: 'Existing conversation' }];
  const selected = new Map([['old', 'default@1']]);
  let fail = true;
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(6500);
  await page.routeWebSocket('**/api/ws', (ws) => ws.onMessage(() => {}));
  await page.route('**/*', (route) => {
    const { origin, pathname } = new URL(route.request().url());
    assert.equal(origin, 'https://saturn.test');
    const reply = (json) => route.fulfill({ json });
    if (!pathname.startsWith('/api/'))
      return route.fulfill({
        path: (process.env.SATURN_TEST_WEB_UI ?? 'dist/ui') + (pathname === '/' ? '/index.html' : pathname),
      });
    if (pathname === '/api/auth/me')
      return reply({ mode: 'local', authenticated: true, workspaces: ['Saturn'] });
    if (pathname === '/api/local/providers') {
      if (fail) {
        fail = false;
        return route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } });
      }
      return reply({
        providers: [
          {
            id: 'Lab',
            models: ['mini', 'large'],
            configured: true,
            protocol: 'openai-responses',
            baseURL: 'http://localhost:8080/v1',
          },
        ],
      });
    }
    assert.equal(pathname, '/api/rpc');
    const { command } = route.request().postDataJSON();
    const ok = (result) => reply({ ok: true, result });
    switch (command.type) {
      case 'host.status':
        return ok({
          activeMode: modes[0],
          availableModes: modes,
          modelId: 'mini',
          profiles: [
            { name: 'Lab/large', modelId: 'large', ready: true, reasoningEfforts: ['medium', 'high'] },
            { name: 'Offline', modelId: 'local', ready: false },
          ],
        });
      case 'workspace.query':
        return ok([{ id: 'w' }]);
      case 'session.list':
        return ok(
          sessions
            .filter((s) => selected.get(s.id) === command.modeRef)
            .map((s) => ({ ...s, modeRef: selected.get(s.id) })),
        );
      case 'session.history':
        return ok({ messages: [] });
      case 'session.query':
        return ok({ id: command.sessionId, modeRef: selected.get(command.sessionId) });
      case 'session.queue':
        return ok({ items: [], revision: 'empty', applied: false });
      case 'session.create':
        sessions.unshift({ id: 'new', workspaceId: 'w', title: command.title });
        return ok({ sessionId: 'new' });
      case 'session.mode.select':
        selected.set(command.sessionId, command.modeRef);
        writes.push(command);
        return ok({});
      case 'run.submit':
        writes.push(command);
        return ok({ runId: 'run' });
      case 'team.query':
        return ok({ members: [] });
      default:
        throw Error(command.type);
    }
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const tab = (name) => page.getByRole('tab', { name, exact: true });
  const option = (name) => page.getByRole('option', { name, exact: true });
  const search = page.getByRole('searchbox', { name: 'Search installed modes' });
  const dialog = page.getByRole('dialog');
  const choose = async (name, v) => {
    await dialog
      .getByRole('button', { name: new RegExp('^' + name + ' ·') })
      .first()
      .click();
    await option(v).click();
  };
  await page.goto('https://saturn.test');
  await button('Existing conversation').click();
  await button('Settings').click();
  await button('Large').click();
  assert.equal(await page.locator('html').getAttribute('data-reading'), 'large');
  for (const name of ['Reduce motion', 'New chat suggestions']) {
    const toggle = page.getByRole('switch', { name });
    const before = await toggle.getAttribute('aria-checked');
    await toggle.click();
    assert.notEqual(await toggle.getAttribute('aria-checked'), before);
    await toggle.click();
  }
  await tab('Model services').click();
  await button('Retry').click();
  await button('Edit').waitFor();
  await choose('Default model', 'Lab/large');
  await choose('Reasoning effort', 'High');
  await tab('Modes').click();
  assert.equal(await page.locator('.mode-row').count(), 10);
  await button('Edit categories').click();
  await page.getByLabel('Category name').fill('Reading');
  await button('Create').click();
  await button('Done').click();
  await search.fill('research-9999');
  await button('Favorite · Research 9999').click();
  await choose('Category · Research 9999', 'Reading');
  await search.press('Enter');
  await button('Close dialog').click();
  assert.equal(await button('Existing conversation').count(), 0);
  assert.match(await page.locator('.mode-launch').innerText(), /9999/);
  assert.match(await page.locator('.compose-model').innerText(), /large/);
  assert.deepEqual(writes, []);
  await page.reload();
  await page.locator('.mode-launch').filter({ hasText: 'Research 9999' }).click();
  assert.equal(await page.locator('.mode-row').count(), 7);
  for (const name of ['Favorites', 'Recent']) {
    await tab(name).click();
    assert.equal(await page.locator('.mode-name').count(), 1);
    assert.match(await page.locator('.mode-name').innerText(), /9999/);
  }
  await tab('All').click();
  await choose('Category', 'Reading');
  assert.equal(await page.locator('.mode-row').count(), 1);
  await page.getByRole('button', { name: /Manage modes/ }).click();
  await button('Edit categories').click();
  await button('Rename').click();
  await page.getByLabel('Category name').fill('Books');
  await button('Save').click();
  await page.getByText('Books', { exact: true }).first().waitFor();
  await button('Delete').click();
  await button('Done').click();
  await button('Close dialog').click();
  await button('New session').click();
  await page.locator('.current-mode').filter({ hasText: 'Research 9999' }).waitFor();
  assert.match(await page.locator('.compose-model').innerText(), /large/);
  assert.match(await page.locator('.compose-effort').innerText(), /high/);
  await page.locator('.composer textarea').fill('Example');
  await button('Send').click();
  await button('Stop').waitFor();
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0], { type: 'session.mode.select', sessionId: 'new', modeRef: 'research-9999@1' });
  assert.equal(writes[1].input.profile, 'Lab/large');
  assert.equal(writes[1].input.config.responses.reasoning.effort, 'high');
  assert.equal(await button('Existing conversation').count(), 0);
  await page.locator('.mode-launch').click();
  await page.locator('.mode-name').filter({ hasText: 'default@1' }).click();
  await button('Existing conversation').click();
  await button('Workspace menu').click();
  await page.getByRole('menuitem', { name: /Change this session/ }).click();
  assert.equal(await page.locator('.mode-row').count(), 7);
  await search.fill('research-1@1');
  await search.press('Enter');
  await button('Apply to this chat').click();
  await page.locator('.current-mode').filter({ hasText: 'Research 1' }).waitFor();
  assert.equal(selected.get('old'), 'research-1@1');
  assert.match(await page.locator('.mode-launch').innerText(), /Research 1$/);
  await page.setViewportSize({ width: 360, height: 760 });
  await button('Open navigation').click();
  await page.locator('.mode-launch').click();
  await search.fill('research-23@1');
  await search.press('ArrowDown');
  await search.press('Enter');
  await page.locator('.app-shell[data-mode="research-23@1"] .empty-state').waitFor();
  assert.equal(selected.get('old'), 'research-1@1');
  await button('Open navigation').click();
  await page.locator('.mode-launch').filter({ hasText: 'Research 23' }).waitFor();
  await button('Settings').click();
  for (const name of ['Modes', 'Model services', 'Appearance']) {
    await tab(name).click();
    assert.ok(await page.locator('.settings-content').evaluate((el) => el.scrollWidth <= el.clientWidth));
  }
  assert.deepEqual(errors, []);
  console.log(
    'Settings passed: model defaults, recovery, 10k modes, favorites, categories, keyboard navigation, session isolation and mobile.',
  );
} finally {
  await browser.close();
}
