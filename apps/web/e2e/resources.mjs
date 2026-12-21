import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
const browser = await chromium.launch({
  channel: process.env.SATURN_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
});
try {
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1366, height: 860 } });
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const mode = {
    ref: 'ctf@1',
    displayName: 'CTF',
    webWorkspace: {
      version: 1,
      views: [
        { id: 'competitions', component: 'competitions', label: 'Tasks' },
        { id: 'knowledge', component: 'knowledge', label: 'Knowledge' },
        { id: 'skills', component: 'skills', label: 'Skills' },
        { id: 'mcp', component: 'mcp', label: 'MCP services' },
        { id: 'queue', component: 'queue', label: 'Activity queue' },
        { id: 'files', component: 'files', label: 'Artifacts' },
        { id: 'usage', component: 'usage', label: 'Usage' },
      ],
    },
  };
  const sessions = ['Winter notes', 'Summer notes'].map((title, i) => ({
    id: 's' + i,
    title,
    workspaceId: 'w',
    modeRef: mode.ref,
    updatedAt: '2026-05-12T00:00:00Z',
    runCount: 1,
    latestRunId: 'r' + i,
    latestRunStatus: 'completed',
  }));
  const contents = 'Report <img src="/external"> — notes';
  const file = {
    sessionId: 's0',
    runId: 'r0',
    position: '42',
    part: 0,
    name: 'summary.md',
    mediaType: 'text/markdown',
    author: 'main',
    byteLength: Buffer.byteLength(contents),
    readable: true,
    sha256: createHash('sha256').update(contents).digest('hex'),
  };
  let deny = false;
  await page.addInitScript(() =>
    localStorage.setItem(
      'saturn.tasks.v1.' + JSON.stringify([JSON.stringify(['local', 'Demo']), 'ctf@1']),
      JSON.stringify([
        {
          id: 'winter',
          kind: 'competition',
          name: 'Winter camp',
          sessions: Array.from({ length: 101 }, (_, i) => (i ? 'older' + i : 's0')),
          deadline: '',
        },
      ]),
    ),
  );
  await page.routeWebSocket('**/api/ws', (ws) => ws.onMessage(() => {}));
  await page.route('**/*', (route) => {
    const request = route.request();
    const { pathname, origin } = new URL(request.url());
    assert.equal(origin, 'https://saturn.test');
    if (!pathname.startsWith('/api/'))
      return route.fulfill({
        path: (process.env.SATURN_TEST_WEB_UI ?? 'dist/ui') + (pathname === '/' ? '/index.html' : pathname),
      });
    const send = (json) => route.fulfill({ json });
    if (pathname === '/api/auth/me')
      return send({ mode: 'local', authenticated: true, workspaces: ['Demo'] });
    const body = request.postDataJSON();
    if (pathname === '/api/local/extensions') return send({ pages: [], library: 'demo' });
    if (pathname === '/api/tasks')
      return send({
        tasks: [
          {
            id: 'winter',
            kind: 'competition',
            name: 'Winter camp',
            sessions: Array.from({ length: 101 }, (_, i) => (i ? 'older' + i : 's0')),
            deadline: '',
            revision: 'v1',
          },
        ],
      });
    if (pathname === '/api/artifacts/list') {
      assert.equal(body.workspaceRoot, 'Demo');
      if (body.author) return send({ items: [] });
      if (body.sessionIds) {
        if (body.sessionIds[0] === 'older100') {
          assert.deepEqual(body.sessionIds, ['older100']);
          return send({ items: [] });
        }
        assert.equal(body.sessionIds[0], 's0');
        assert.ok([1, 100].includes(body.sessionIds.length));
        return send({ items: [file] });
      }
      if (body.cursor)
        return send({
          items: [{ ...file, position: '43', readable: false, reason: 'TOO_LARGE', name: 'archive.zip' }],
        });
      return send({ items: [file], nextCursor: 'e:1:0:0' });
    }
    if (pathname === '/api/artifacts/read') {
      assert.deepEqual(body, {
        workspaceRoot: 'Demo',
        sessionId: 's0',
        runId: 'r0',
        position: '42',
        part: 0,
      });
      if (deny) return route.fulfill({ status: 403, json: { error: 'ARTIFACT_FORBIDDEN' } });
      return send({ base64: Buffer.from(contents).toString('base64') });
    }
    assert.equal(pathname, '/api/rpc');
    const { command } = body;
    const ok = (result) => send({ ok: true, result });
    switch (command.type) {
      case 'host.status':
        return ok({
          activeMode: mode,
          availableModes: [mode],
          skills: Array.from({ length: 14 }, (_, i) => 'writing-' + i),
          mcpServers: [{ id: 'Calendar', toolCount: 2, discovery: 'ready', transport: 'http' }],
        });
      case 'session.list':
        return ok(sessions);
      case 'session.query':
        return ok({ ...sessions[0], latestRun: { id: 'r0', status: 'completed' } });
      case 'session.history':
        return ok({
          messages: [
            {
              id: 'm1',
              runId: 'r0',
              role: 'tool',
              toolCallId: 'event1',
              position: '5',
              toolStatus: 'success',
              toolName: 'notes',
              text: 'Review complete',
              toolOutput: JSON.stringify({
                facts: [{ id: 'F1', statement: 'Review accepted', evidence: 'Meeting notes' }],
              }),
            },
          ],
        });
      case 'session.usage':
        return ok({ total: { inputTokens: 450, outputTokens: 100, cachedInputTokens: 120 } });
      case 'session.queue':
        return ok({ items: [], revision: '0' });
      case 'team.query':
        return ok({ members: [], tasks: [] });
      default:
        throw Error(command.type);
    }
  });
  await page.goto('https://saturn.test');
  const button = (name) => page.getByRole('button', { name, exact: true });
  const tab = (name) => page.getByRole('tab', { name, exact: true }).click();
  const text = (name) => page.getByText(name, { exact: true }).first().waitFor();
  async function openResources() {
    await page.keyboard.press('Control+k');
    const quick = page.getByRole('combobox', { name: 'Find actions or sessions' });
    await quick.fill('Resources');
    await quick.press('Enter');
  }
  await button('Tasks').waitFor();
  for (const name of ['Knowledge', 'Skills', 'MCP services', 'Activity queue', 'Usage', 'Artifacts']) {
    await button(name).click();
    await page.getByRole('region', { name, exact: true }).waitFor();
    assert.equal(await page.locator('.navigation [aria-current]').count(), 1);
    if (name === 'Usage') await text('450');
    if (name === 'Activity queue') await page.locator('.activity-queue button').first().waitFor();
  }
  await button('Back to task view').click();
  await openResources();
  await text('summary.md');
  await button('Preview').click();
  await text(contents);
  assert.equal(await page.locator('.resource-preview img').count(), 0);
  await page.keyboard.press('Escape');
  const [download] = await Promise.all([page.waitForEvent('download'), button('Download ↓').click()]);
  assert.equal(await readFile(await download.path(), 'utf8'), contents);
  deny = true;
  await button('Preview').click();
  await page.getByRole('alert').waitFor();
  deny = false;
  await button('Next →').click();
  await text('archive.zip');
  await button('← Previous').click();
  await page.getByRole('button', { name: /^Scope ·/ }).click();
  await page.getByRole('option', { name: 'Summer notes' }).waitFor();
  await page.getByRole('option', { name: 'Winter camp' }).click();
  await text('summary.md');
  await button('Next sessions').click();
  await text('No stored artifacts on this page.');
  await button('Previous sessions').click();
  await text('summary.md');
  await page.getByLabel('Author ID').fill('absent');
  await button('Filter').click();
  await text('No stored artifacts on this page.');
  await tab('Knowledge');
  await text('No published pages yet');
  await tab('Session notes');
  await text('Review accepted');
  await button('Create note from fact').click();
  assert.match(await page.getByLabel('Note text', { exact: true }).inputValue(), /Meeting notes/);
  await page.keyboard.press('Escape');
  await button('＋ New note').click();
  await page.getByLabel('Title', { exact: true }).fill('Annual summary');
  await page.getByLabel('Summer notes', { exact: true }).check();
  await page.getByLabel('Note text', { exact: true }).fill('Review meeting');
  await button('Save note').click();
  await tab('Knowledge graph');
  await page.locator('.note-graph path').nth(1).waitFor({ state: 'attached' });
  await button('Annual summary').click();
  await page.getByLabel('Title', { exact: true }).fill('Annual report');
  await button('Save note').click();
  await tab('Notes');
  await text('Annual report');
  await page.getByLabel('Search notes').fill('no match');
  await text('No matching notes');
  await page.getByLabel('Search notes').fill('summer');
  await text('Annual report');
  await tab('Activity & usage');
  await text('450');
  await page.locator('[data-trace-row]').first().waitFor();
  await tab('Skills');
  await button('Next →').click();
  await text('writing-13');
  await tab('MCP');
  await text('Calendar');
  const add = button('Add server');
  await add.click();
  await page.getByLabel('Name', { exact: true }).fill('test-service');
  await page.getByLabel('Service endpoint').fill('http://example.org/mcp');
  await button('Save').click();
  await page.getByText(/Use HTTPS or local HTTP/).waitFor();
  await page.keyboard.press('Escape');
  await page.getByLabel('Service endpoint').waitFor({ state: 'detached' });
  assert.equal(await add.evaluate((el) => document.activeElement === el), true);
  await text('Calendar');
  await button('Refresh Host status').click();
  await text('Updated');
  await button('Close dialog').click();
  await button('Toggle theme').click();
  await page.locator('[data-task-session="s0"]').click();
  await tab('Outputs');
  await button('Knowledge').click();
  await button('Back to task view').click();
  assert.equal(await page.getByRole('tab', { name: 'Outputs' }).getAttribute('aria-selected'), 'true');
  await text('summary.md');
  await openResources();
  await page.setViewportSize({ width: 360, height: 720 });
  for (const name of ['Knowledge', 'Activity & usage', 'Skills', 'MCP', 'Artifacts']) {
    await page.locator('.resource-nav').getByRole('tab', { name, exact: true }).click();
    await page
      .locator('.resource-scroll')
      .evaluate((el) => new Promise((resolve) => requestAnimationFrame(resolve)));
    assert.ok(
      await page.locator('.resource-scroll').evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      name,
    );
  }
  assert.deepEqual(errors, []);
  console.log(
    'Resource views passed: task and workspace scope, pagination, denied read, text preview, downloads, evidence, usage and inventory.',
  );
} finally {
  await browser.close();
}
