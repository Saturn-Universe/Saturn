import assert from 'node:assert/strict';
import { chromium } from 'playwright';

// Only metadata varies. No Mode code is loaded, and none of these actions should mutate the Host.
const modes = [
  { ref: 'default@1', displayName: 'Default' },
  {
    ref: 'research@1',
    displayName: 'Research',
    webWorkspace: {
      version: 1,
      views: [
        { id: 'summary', label: 'Research summary', component: 'overview' },
        { id: 'log', label: 'Notebook', component: 'activity' },
      ],
      settings: { defaultView: 'summary', compact: true },
    },
  },
  {
    ref: 'writing@1',
    displayName: 'Writing',
    webWorkspace: {
      version: 1,
      views: [{ id: 'log', label: 'Revisions', component: 'activity' }],
      settings: { defaultView: 'log', compact: true },
    },
  },
];
const sessions = [
  ['legacy', 'Legacy conversation', 0],
  ['notes', 'Study notes', 1],
  ['references', 'References', 1],
  ['outline', 'Outline', 2],
].map(([id, title, mode]) => ({
  id,
  title,
  modeRef: modes[mode].ref,
  workspaceId: 'w',
  updatedAt: '2026-01-01T00:00:00Z',
  runCount: 0,
}));

const browser = await chromium.launch({
  channel: process.env.SATURN_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
});
try {
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1366, height: 800 } });
  page.setDefaultTimeout(6500);
  const errors = [];
  let root = 'Research workspace';
  let selections = 0;
  page.on('pageerror', (error) => errors.push(error.message));
  await page.routeWebSocket('**/api/ws', (ws) => ws.onMessage(() => {}));
  await page.route('**/*', (route) => {
    const { origin, pathname } = new URL(route.request().url());
    assert.equal(origin, 'https://saturn.test');
    if (!pathname.startsWith('/api/'))
      return route.fulfill({
        path: (process.env.SATURN_TEST_WEB_UI ?? 'dist/ui') + (pathname === '/' ? '/index.html' : pathname),
      });
    if (pathname === '/api/auth/me')
      return route.fulfill({
        json: { mode: 'local', authenticated: true, localWorkspaces: true, workspaces: [root] },
      });
    if (pathname === '/api/local/workspaces/pick') {
      selections++;
      return route.fulfill({ json: { directory: null } });
    }
    if (pathname === '/api/local/workspaces') {
      assert.equal(route.request().postDataJSON().add, undefined);
      return route.fulfill({ json: { root } });
    }
    assert.equal(pathname, '/api/rpc');
    const { command } = route.request().postDataJSON();
    const ok = (result) => route.fulfill({ json: { ok: true, result } });
    switch (command.type) {
      case 'host.status':
        return ok({ activeMode: modes[0], availableModes: modes });
      case 'workspace.query':
        return ok([{ id: 'w' }]);
      case 'session.list': {
        assert.ok(modes.some((m) => m.ref === command.modeRef));
        if (command.folder !== 'active')
          return ok(
            sessions
              .filter((s) => s.modeRef === command.modeRef)
              .map((s) => ({ ...s, title: command.folder + ' ' + s.title })),
          );
        const rows = [
          ...Array.from({ length: 31 }, (_, i) => ({ ...sessions[3], id: 'w' + i, title: 'Writing ' + i })),
          ...sessions,
        ].filter(
          (s) => s.modeRef === command.modeRef && (!command.search || s.title.includes(command.search)),
        );
        return ok(rows.slice(command.offset, command.offset + command.limit));
      }
      case 'session.query':
        return ok(sessions.find((s) => s.id === command.sessionId));
      case 'session.history':
        return ok({ messages: [{ id: '1', role: 'assistant', text: 'History for ' + command.sessionId }] });
      case 'session.queue':
        return ok({ revision: 'empty', items: [], applied: false });
      default:
        throw new Error('Unexpected workspace mutation or RPC: ' + command.type);
    }
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const view = (id) => page.locator('[data-mode-view="' + id + '"]');
  const panel = (component) => page.locator('[data-mode-panel="' + component + '"]');
  const composer = page.locator('.composer textarea');
  const settings = page.locator('[data-mode-settings]');
  const compact = page.locator('[data-mode-compact]');
  const checkCompact = async (expected) => {
    await settings.click();
    await compact.waitFor();
    assert.equal(await compact.isChecked(), expected);
  };
  const switchTo = async (index) => {
    await page.locator('.mode-launch').click();
    await page.locator('.mode-name').filter({ hasText: modes[index].ref }).click();
    await page.locator('.mode-launch').filter({ hasText: modes[index].displayName }).waitFor();
  };
  const fallback = async () => {
    await button('Legacy conversation').click();
    await page.getByText('History for legacy', { exact: true }).first().waitFor();
    await composer.waitFor();
    assert.equal(await view('summary').count(), 0);
    assert.equal(await view('log').count(), 0);
  };

  await page.goto('https://saturn.test');
  await button('Add folder').click();
  await button('Add folder').waitFor();
  await page.waitForFunction(() => !document.querySelector('.folder-add').disabled);
  assert.equal(selections, 1);
  assert.equal(
    await page
      .locator('.workspace-launch[aria-current]')
      .innerText()
      .then((s) => s.includes(root)),
    true,
  );
  assert.equal(await page.getByLabel('Local folder').count(), 0);
  await fallback();
  assert.equal(await button('Study notes').count(), 0);
  assert.equal(await button('Outline').count(), 0);
  await switchTo(1);
  await button('Study notes').click();
  assert.equal(await button('Legacy conversation').count(), 0);
  const search = page.getByRole('searchbox');
  await search.fill('Writing');
  await page.getByText('No matches', { exact: true }).waitFor();
  assert.equal(await button('Writing 0').count(), 0);
  await search.fill('');
  for (const [name, folder] of [
    ['Archive', 'archived'],
    ['Trash', 'removed'],
  ]) {
    await page.getByRole('tab', { name, exact: true }).click();
    await button(folder + ' Study notes').waitFor();
    assert.equal(await button(folder + ' Legacy conversation').count(), 0);
    assert.equal(await button(folder + ' Outline').count(), 0);
  }
  await page.getByRole('tab', { name: 'Chats', exact: true }).click();
  await page.keyboard.press('Control+k');
  const quick = page.getByRole('dialog');
  await quick.getByText('Study notes', { exact: true }).waitFor();
  assert.doesNotMatch(await quick.innerText(), /Legacy conversation|Outline/);
  await page.keyboard.press('Escape');
  await panel('overview').waitFor();
  assert.equal(await view('summary').innerText(), 'Research summary');
  await view('log').click();
  await panel('activity').waitFor();
  // Conversation must remain available even when omitted from the Mode's declaration.
  await view('conversation').click();
  await page.getByText('History for notes', { exact: true }).first().waitFor();
  await composer.fill('Keep this draft');
  await view('summary').click();
  await panel('overview').waitFor();
  await view('conversation').click();
  await composer.waitFor();
  assert.equal(await composer.inputValue(), 'Keep this draft');

  await checkCompact(true);
  await page.getByRole('button', { name: /^Opening view ·/ }).click();
  await page.getByRole('option', { name: 'Notebook' }).click();
  await compact.uncheck();
  await button('Close dialog').click();
  await button('References').click();
  await page.locator('.current-mode').filter({ hasText: 'Research' }).waitFor();
  await panel('activity').waitFor();
  await checkCompact(false);
  await button('Close dialog').click();
  // Two Modes can share the same view id without sharing labels or overrides.
  await switchTo(2);
  await button('More sessions').click();
  await button('Outline').click();
  assert.equal(await button('Study notes').count(), 0);
  await view('log').filter({ hasText: 'Revisions' }).waitFor();
  await panel('activity').waitFor();
  assert.equal(await view('summary').count(), 0);
  await checkCompact(true);
  await button('Close dialog').click();
  await switchTo(0);
  await fallback();

  root = 'Independent workspace';
  await page.reload();
  await switchTo(1);
  await button('Study notes').click();
  await panel('overview').waitFor();
  await checkCompact(true);
  await button('Close dialog').click();

  root = 'Research workspace';
  await page.reload();
  await switchTo(1);
  await button('References').click();
  await view('summary').waitFor();
  await checkCompact(false);
  await page.locator('[data-mode-reset]').click();
  await panel('overview').waitFor();
  assert.equal(await compact.isChecked(), true);
  await button('Close dialog').click();
  await page.reload();
  await view('summary').waitFor();
  await checkCompact(true);
  await button('Close dialog').click();

  for (const theme of ['obsidian', 'ivory']) {
    await page.setViewportSize({ width: 1366, height: 800 });
    if (theme === 'ivory') await button('Toggle theme').click();
    await page.locator('html[data-theme="' + theme + '"]').waitFor();
    await page.setViewportSize({ width: 360, height: 760 });
    for (const [id, component] of [
      ['summary', 'overview'],
      ['log', 'activity'],
      ['conversation', 'conversation'],
    ]) {
      await view(id).click();
      await panel(component).waitFor();
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        theme + ' · ' + component,
      );
      assert.ok(
        await panel(component).evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        component + ' must fit narrow screens',
      );
    }
    await composer.waitFor();
    await checkCompact(true);
    await button('Close dialog').click();
  }
  assert.deepEqual(errors, []);
  console.log(
    'Mode workspaces passed: legacy fallback, declared views, drafts, scoped settings, reset, both themes and mobile.',
  );
} finally {
  await browser.close();
}
