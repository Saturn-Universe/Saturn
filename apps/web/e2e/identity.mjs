import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const browser = await chromium.launch({
  channel: process.env.SATURN_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
});
try {
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1280, height: 768 } });
  page.setDefaultTimeout(5500);
  let identity = null;
  let released = false;
  let local = false;
  let subscription;
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.routeWebSocket('**/api/ws', (ws) => {
    subscription = ws;
    ws.onMessage(() => {});
  });
  await page.route('**/*', (route) => {
    const request = route.request();
    const { pathname: path, origin } = new URL(request.url());
    assert.equal(origin, 'http://saturn.test');
    if (!path.startsWith('/api/'))
      return route.fulfill({
        path: (process.env.SATURN_TEST_WEB_UI ?? 'dist/ui') + (path === '/' ? '/index.html' : path),
      });
    const reply = (json) => route.fulfill({ json });
    if (path === '/api/auth/me' && local)
      return reply({ mode: 'local', authenticated: true, workspaces: ['Local'] });
    if (path.startsWith('/api/org/')) {
      assert.equal(local, false);
      if (identity.role !== 'org_admin')
        assert.ok(['/api/org/me', '/api/org/audit/sessions'].includes(path), path);
    }
    if (path === '/api/auth/me') return reply({ mode: 'org', authenticated: !!identity, member: identity });
    if (path === '/api/auth/login') {
      const username = request.postDataJSON().username;
      identity = {
        username,
        id: username,
        role: username,
        displayName: username,
        mustChangePassword: username === 'org_admin',
        allowedModes: ['default@1'],
        allowedWorkspaces: ['Project A', 'Project B'],
        providers: [{ id: 'local', label: 'Test', modelId: 'Demo' }],
      };
      return reply({});
    }
    if (path === '/api/auth/change-password') {
      identity.mustChangePassword = false;
      return reply({});
    }
    if (path === '/api/auth/logout') {
      identity = null;
      return reply({});
    }
    if (path === '/api/org/reservations')
      return reply({
        entries: released
          ? []
          : [
              {
                dispatchId: 'example',
                memberId: 'owner',
                workspace: 'Project A',
                sessionId: 'test',
                modelId: 'Demo',
                admitted: 1,
                tokens: 120,
                cost: 0.1,
              },
            ],
      });
    if (path === '/api/org/reservations/example/release') {
      assert.deepEqual(request.postDataJSON(), { confirmedNoRun: true, reason: 'No Run found' });
      released = true;
      return reply({});
    }
    if (path === '/api/org/settings') return reply({ name: 'Test group', defaults: {}, budget: {} });
    if (path === '/api/org/members') return reply([{ ...identity, status: 'active' }]);
    if (path === '/api/org/providers') return reply(identity.providers);
    if (path.startsWith('/api/org/audit/'))
      return reply({
        entries: [
          {
            id: 2,
            memberId: identity.id,
            occurredAt: '2026-01-01',
            action: 'session.create',
            target: 'own record',
            detail: {},
          },
          {
            id: 1,
            memberId: 'unrelated',
            occurredAt: '2026-01-01',
            action: 'run.submit',
            target: 'other record',
            detail: {},
          },
        ],
      });
    if (path === '/api/org/me')
      return reply({
        ...identity,
        dailyTokenLimit: 4800,
        monthlyTokenLimit: 9000,
        budgetPolicy: 'alert',
        usage: { daily: { tokens: 124, cost: 0.5 }, monthly: { tokens: 900, cost: 2.75 } },
      });
    if (path.startsWith('/api/org/')) return reply([]);
    const { command, workspaceRoot } = request.postDataJSON();
    const session = { id: 'shared', modeRef: 'default@1', workspaceId: 'workspace', title: 'Conversation' };
    const result = {
      'host.status': { availableModes: [{ ref: 'default@1', displayName: 'Default' }] },
      'session.list': [session],
      'session.history': {
        messages: [
          { role: 'assistant', text: workspaceRoot + ' · ' + (identity?.username ?? 'Local'), id: '1' },
        ],
      },
      'session.query': session,
      'session.queue': { revision: 'empty', items: [], applied: false },
    };
    assert.ok(Object.hasOwn(result, command.type), command.type);
    return reply({ ok: true, result: result[command.type] });
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const signIn = async (name) => {
    await page.getByLabel('Username').fill(name);
    await page.getByLabel('Password', { exact: true }).fill('test fixture');
    await button('Sign in').click();
  };
  const field = page.locator('.composer textarea');
  await page.goto('http://saturn.test/');
  await signIn('org_admin');
  await page.getByLabel('Temporary password').fill('test fixture');
  await page.getByLabel('New password').fill('test fixture change');
  await button('Change password').click();
  await button('Organization').click();
  await button('Settings').click();
  await page.getByRole('tab', { name: 'Model services' }).click();
  await button('Manage in organization').click();
  await button('Add Provider').waitFor();
  await page.locator('.org-view').getByRole('tab', { name: 'Members' }).click();
  const access = page.locator('.org-view');
  const tab = (name) => access.getByRole('tab', { name, exact: true });
  const search = page.getByLabel('Search members');
  await search.fill('not-a-member');
  assert.equal(await access.locator('tbody tr').count(), 0);
  await search.fill('admin');
  await access.locator('tbody tr').waitFor();
  await button('Edit').click();
  assert.equal(await page.getByLabel('Allowed Modes').inputValue(), 'default@1');
  assert.match(await page.getByLabel('Workspace directories').inputValue(), /Project B/);
  await button('Close dialog').click();
  await button('Add member').click();
  await button('Close dialog').click();
  for (const name of ['Providers', 'Budgets', 'Operations audit', 'Session audit', 'Members']) {
    await page.getByRole('tab', { name, exact: true }).click();
    if (name === 'Budgets') {
      await button('Review').click();
      await button('Keep reservation').click();
      assert.equal(released, false);
      await button('Review').click();
      const review = page.getByRole('dialog', { name: 'Review reservation' });
      await review.getByLabel('Reason').fill('No Run found');
      await review.getByRole('checkbox').check();
      await button('Release reservation').click();
      await page.getByText('No reservations need review.').waitFor();
      assert.equal(released, true);
    }
    if (name === 'Providers') {
      await button('Add Provider').click();
      await button('Close dialog').click();
    }
    assert.equal(await page.locator('.org-view [aria-selected=true]').count(), 1);
  }
  await button('Workspace').click();
  const chat = page.locator('.navigation-item').filter({ hasText: 'Conversation' });
  await chat.click();
  await field.fill('Admin in A');
  const changeRoot = async (name) => {
    await page.getByRole('button', { name: /^Project ·/ }).click();
    await page.getByRole('option', { name }).click();
    await chat.click();
    await page.getByText(name + ' · org_admin', { exact: true }).waitFor();
  };
  await changeRoot('Project B');
  assert.equal(await field.inputValue(), '');
  await field.fill('Admin in B');
  await changeRoot('Project A');
  assert.equal(await field.inputValue(), 'Admin in A');
  await changeRoot('Project B');
  assert.equal(await field.inputValue(), 'Admin in B');
  await page.reload();
  await page.getByText('Project B · org_admin', { exact: true }).waitFor();
  // Change grants on an already open administrator dialog. The gateway closes
  // this member's socket and the browser must request the new grants.
  await button('Organization').click();
  await button('Add member').click();
  identity.role = 'member';
  identity.allowedWorkspaces = ['Project A'];
  identity.allowCustomProvider = true;
  identity.providers.push({ id: 'custom', ownerId: identity.id, label: 'Personal', modelId: 'Draft' });
  await subscription.close();
  await button('My access').waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await tab('Members').count(), 0);
  await access.getByText('Project A', { exact: true }).waitFor();
  assert.doesNotMatch(await access.innerText(), /Project B/);
  await tab('Providers').click();
  await button('Add Provider').waitFor();
  await access.getByText('Personal', { exact: true }).waitFor();
  assert.equal(await button('Edit').count(), 1);
  await button('Edit').click();
  identity.allowCustomProvider = false;
  identity.providers = [];
  identity.allowedModes = [];
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await tab('Access & usage').waitFor();
  await access.getByText('None assigned').first().waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await tab('Providers').click();
  assert.equal(await button('Add Provider').count(), 0);
  await button('Workspace').click();
  await chat.click();
  await page.getByText('Project A · org_admin').waitFor();
  await page.getByText('This Mode is not assigned.', { exact: false }).first().waitFor();
  assert.equal(await button('New session').count(), 0);
  await button('Actions for Conversation').click();
  assert.ok(await page.getByRole('menuitem', { name: 'Export Markdown' }).isEnabled());
  await page.keyboard.press('Escape');
  await button('Sign out').click();
  await signIn('member');
  await button('Settings').click();
  await page.getByRole('tab', { name: 'Model services' }).click();
  await page.getByText('Managed by your organization').waitFor();
  assert.equal(await button('Add provider').count(), 0);
  assert.equal(await button('Manage in organization').count(), 0);
  await button('Close dialog').click();
  await chat.click();
  await page.getByText('Project A · member').waitFor();
  assert.equal(await field.inputValue(), '');
  assert.equal(await button('Organization').count(), 0);
  await field.fill('Member text');
  const checkAccess = async () => {
    await button('My access').click();
    await access.getByText('default@1', { exact: true }).waitFor();
    await access.getByText('124', { exact: true }).waitFor();
    assert.match(await access.innerText(), /4,800/);
    assert.equal(await tab('Budgets').count(), 0);
    assert.equal(await tab('Operations audit').count(), 0);
    await tab('Providers').click();
    await access.getByText('Demo', { exact: true }).waitFor();
    assert.equal(await button('Add Provider').count(), 0);
    assert.equal(await button('Edit').count(), 0);
    await tab('My session history').click();
    await access.getByText('own record').waitFor();
    assert.doesNotMatch(await access.innerText(), /other record/);
    await access.getByLabel('Through (UTC)').fill('2026-01-01');
    const filterRequest = page.waitForRequest((req) =>
      req.url().includes('/api/org/audit/sessions?through='),
    );
    await button('Filter').click();
    assert.equal(
      new URL((await filterRequest).url()).searchParams.get('through'),
      '2026-01-01T23:59:59.999Z',
    );
    assert.equal(await access.locator('[name="memberId"]').count(), 0);
  };
  await checkAccess();
  await button('Sign out').click();
  await signIn('viewer');
  await chat.click();
  await page.getByText('Project A · viewer').waitFor();
  assert.equal(await field.count(), 0);
  assert.equal(await button('New session').count(), 0);
  await button('Actions for Conversation').click();
  assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['Export Markdown']);
  await page.keyboard.press('Escape');
  await checkAccess();
  await page.setViewportSize({ width: 375, height: 760 });
  await tab('Access & usage').click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  identity = null;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await button('Sign in').waitFor();
  assert.equal(await access.count(), 0);
  local = true;
  await page.setViewportSize({ width: 1280, height: 768 });
  await page.reload();
  await button('Settings').waitFor();
  for (const name of ['Organization', 'My access', 'Sign out']) assert.equal(await button(name).count(), 0);
  await button('Settings').click();
  await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
  assert.equal(await page.getByText('Personal budget').count(), 0);
  assert.deepEqual(errors, []);
  console.log('Organization passed: admin, member, viewer, local, audit scope and live grant changes.');
} finally {
  await browser.close();
}
