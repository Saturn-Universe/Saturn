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
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.routeWebSocket('**/api/ws', (ws) => ws.onMessage(() => {}));
  await page.route('**/*', (route) => {
    const request = route.request();
    const { pathname: path, origin } = new URL(request.url());
    assert.equal(origin, 'http://saturn.test');
    if (!path.startsWith('/api/'))
      return route.fulfill({ path: 'dist' + (path === '/' ? '/index.html' : path) });
    const reply = (json) => route.fulfill({ json });
    if (path === '/api/auth/me') return reply({ mode: 'org', authenticated: !!identity, member: identity });
    if (path === '/api/auth/login') {
      const username = request.postDataJSON().username;
      identity = {
        username,
        id: username,
        role: username,
        displayName: username,
        mustChangePassword: username === 'org_admin',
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
    if (path.startsWith('/api/org/audit/')) return reply({ entries: [] });
    if (path === '/api/org/me') return reply({});
    if (path.startsWith('/api/org/')) return reply([]);
    const { command, workspaceRoot } = request.postDataJSON();
    const session = { id: 'shared', workspaceId: 'workspace', title: 'Conversation' };
    const result = {
      'host.status': { availableModes: [{ ref: 'default@1', displayName: 'Default' }] },
      'session.list': [session],
      'session.history': {
        messages: [{ role: 'assistant', text: workspaceRoot + ' · ' + identity.username, id: '1' }],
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
  await button('Sign out').click();
  await signIn('viewer');
  await chat.click();
  await page.getByText('Project A · viewer').waitFor();
  assert.equal(await field.count(), 0);
  assert.equal(await button('New session').count(), 0);
  await button('Actions for Conversation').click();
  assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['Export Markdown']);
  assert.deepEqual(errors, []);
  console.log(
    'Organization passed: first sign-in, settings, admin tabs, project changes, account switches and viewer controls.',
  );
} finally {
  await browser.close();
}
