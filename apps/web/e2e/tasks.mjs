import assert from 'node:assert/strict';
import { chromium } from 'playwright';

// Serve the production bundle entirely from disk with read-only Host fixtures.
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
  tuning: [{ group: 'limits', key: 'maxTurns', value: 20, max: 10000 }],
};
const sessions = ['Orbit Invitational', 'Study notes'].map((title, i) => ({
  id: 's' + (i + 1),
  title,
  workspaceId: 'w',
  modeRef: mode.ref,
  runCount: 1,
  updatedAt: '2026-01-01T00:00:00Z',
  latestRunId: 'r' + (i + 1),
  latestRunStatus: 'completed',
}));
let revision = 1;
function history(sessionId, agentSessionId) {
  const runId = sessions.find((s) => s.id === sessionId).latestRunId;
  if (agentSessionId) {
    assert.equal(agentSessionId, 'atlas-' + runId);
    return [{ id: 'a1', role: 'assistant', runId, text: 'Atlas report ' + runId }];
  }
  if (sessionId === 's2') return [{ id: 'm1', role: 'assistant', runId, text: 'Second session only' }];
  return [
    { id: 'm1', runId, role: 'user', text: 'Organize notes' },
    { id: 'm2', runId, role: 'assistant', text: 'Notes revision ' + revision },
    {
      id: 'm3',
      runId,
      role: 'tool',
      toolCallId: 'write1',
      toolStatus: 'success',
      toolName: 'write_file',
      toolArguments: JSON.stringify({ path: 'notes.md' }),
      toolOutput: JSON.stringify({ facts: [{ id: 'F1', statement: 'First note', evidence: 'notes.md' }] }),
      text: 'Saved notes',
    },
  ];
}
const browser = await chromium.launch({
  channel: process.env.SATURN_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
});
try {
  const page = await browser.newPage({
    locale: 'en-US',
    viewport: { width: 1366, height: 800 },
    reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let socket;
  await page.routeWebSocket('**/api/ws', (ws) => {
    ws.onMessage((data) => {
      if (JSON.parse(data).subscriptionId === 'run') socket = ws;
    });
  });
  await page.route('**/*', (route) => {
    const { origin, pathname } = new URL(route.request().url());
    assert.equal(origin, 'https://saturn.test');
    if (!pathname.startsWith('/api/'))
      return route.fulfill({
        path: (process.env.SATURN_TEST_WEB_UI ?? 'dist/ui') + (pathname === '/' ? '/index.html' : pathname),
      });
    if (pathname === '/api/auth/me')
      return route.fulfill({ json: { mode: 'local', authenticated: true, workspaces: ['Demo'] } });
    if (pathname === '/api/tasks') return route.fulfill({ json: { tasks: [] } });
    if (pathname === '/api/artifacts/list') {
      assert.equal(route.request().postDataJSON().sessionIds.length, 1);
      return route.fulfill({ json: { items: [] } });
    }
    assert.equal(pathname, '/api/rpc');
    const { command } = route.request().postDataJSON();
    const ok = (result) => route.fulfill({ json: { ok: true, result } });
    switch (command.type) {
      case 'host.status':
        return ok({ activeMode: mode, availableModes: [mode], modeTuning: { [mode.ref]: mode.tuning } });
      case 'workspace.query':
        return ok([{ id: 'w' }]);
      case 'session.list':
        return ok(sessions);
      case 'session.query': {
        const session = sessions.find((s) => s.id === command.sessionId);
        return ok({ ...session, latestRun: { id: session.latestRunId, status: session.latestRunStatus } });
      }
      case 'session.queue':
        return ok({ revision: 'empty', items: [], applied: false });
      case 'team.query':
        return ok({
          tasks: [{ memberId: 'atlas', task: 'Summarize meeting notes', status: 'completed' }],
          members: [
            { id: 'main', parent: null, status: 'completed' },
            { id: 'atlas', parent: 'main', status: 'completed', agentSessionId: 'atlas-' + command.runId },
          ],
        });
      case 'session.history':
        return ok({ messages: history(command.sessionId, command.agentSessionId) });
      case 'session.export':
        return ok({
          sessionId: command.sessionId,
          records: [
            ['model.requested', { request: { id: 'req', turnId: 't1' } }],
            ['model.responded', { response: { requestId: 'req' } }],
            ['message.assistant.added', { requestId: 'req', message: { id: 'm2' } }],
            ['tool.call.requested', { turnId: 't1', call: { id: 'write1', assistantMessageId: 'm2' } }],
            ['tool.call.started', { attempt: { toolCallId: 'write1' } }],
            ['tool.call.settled', { message: { result: { toolCallId: 'write1' } } }],
          ].map(([kind, payload], i) => ({
            kind,
            payload,
            runId: 'r1',
            position: String(i + 1),
            sessionId: command.sessionId,
            ts: new Date(i * 250).toISOString(),
          })),
          through: '6',
        });
      default:
        throw Error('Unexpected task mutation or RPC: ' + command.type);
    }
  });
  const home = page.locator('[data-task-home]');
  const detail = page.locator('[data-task-detail]');
  const task = (id) => page.locator('[data-task-session="' + id + '"]');
  const tab = async (name) => {
    const button = detail.getByRole('tab', { name, exact: true });
    await button.click();
    assert.equal(await button.getAttribute('aria-selected'), 'true');
  };
  const visible = (text) => detail.getByText(text, { exact: true }).first().waitFor();
  const back = async () => {
    await page.locator('[data-task-back]').click();
    await home.waitFor();
  };
  const fits = async () =>
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.goto('https://saturn.test');
  await home.waitFor();
  const cards = home.getByRole('button', { name: 'Card view' });
  await cards.click();
  await home.locator('.task-cards').waitFor();
  await cards.click();
  await home.locator('.task-entries').waitFor();
  await task('s1').click();
  await detail.waitFor();
  await visible('Notes revision 1');
  const tool = detail.locator('.trace-entry[data-status="success"]');
  await tool.getByText('notes.md', { exact: true }).waitFor();
  await tool.locator('summary').click();
  await tool.locator('pre').filter({ hasText: 'First note' }).waitFor();
  await tool.locator('summary').click();
  await page.locator('[data-task-agent="atlas"]').waitFor();
  const top = detail.locator('.task-top');
  const anchor = await top.boundingBox();
  revision++;
  socket.send(
    JSON.stringify({ type: 'events', events: [{ type: 'workspace.events', result: { records: [] } }] }),
  );
  await visible('Notes revision 2');
  await page.locator('[data-task-agent="atlas"]').click();
  await visible('Atlas report r1');
  assert.doesNotMatch(await detail.innerText(), /Notes revision/);
  await page.locator('[data-task-agent="main"]').click();
  await visible('Notes revision 2');
  await tab('Timeline');
  await tab('Duration');
  await detail.locator('.trace-bars[data-timed="true"]').waitFor();
  assert.equal(await detail.getByText('250 ms', { exact: true }).count(), 2);
  await detail.locator('.trace-lanes [data-lane=tool]').click();
  assert.equal(await detail.locator('[data-trace-row]').count(), 1);
  await detail.locator('.trace-lanes [data-lane=tool]').click();
  await tab('Rounds');
  assert.equal(await detail.getByText('R1', { exact: true }).count(), 2);
  await tab('Call tree');
  await visible('↳ #2');
  await tab('Order');
  assert.deepEqual(await top.boundingBox(), anchor);
  const search = detail.locator('[data-trace-search]');
  await search.fill('notes.md');
  assert.equal(await detail.locator('[data-trace-row]').count(), 1);
  await detail.locator('[data-trace-bar]').click();
  assert.match(await detail.locator('[data-trace-detail]').innerText(), /First note/);
  await search.fill('no-such-file');
  await detail.locator('.trace-empty button').click();
  assert.equal(await detail.locator('[data-trace-row]').count(), 3);
  await tab('Facts');
  assert.deepEqual(await top.boundingBox(), anchor);
  await visible('First note');
  await tab('Outputs');
  assert.deepEqual(await top.boundingBox(), anchor);
  await detail.locator('.task-evidence').getByText('notes.md', { exact: true }).first().waitFor();
  await detail.getByRole('button', { name: 'Load event details' }).click();
  await detail.getByRole('button', { name: 'Refresh details' }).waitFor();
  await detail.locator('.task-evidence').getByText('notes.md', { exact: true }).first().waitFor();
  await tab('Settings');
  assert.deepEqual(await top.boundingBox(), anchor);
  const draftName = detail.getByLabel('Task name');
  await draftName.fill('Unsaved task name');
  await detail.getByRole('tab', { name: 'Model roles' }).click();
  await detail.getByRole('button', { name: /Main model/ }).waitFor();
  await detail.getByRole('tab', { name: 'Advanced settings' }).click();
  assert.equal(await detail.getByRole('button', { name: /Main model/ }).count(), 0);
  await detail.getByLabel('Turn limit per run').fill('0');
  await detail.getByRole('tab', { name: 'Basics' }).click();
  assert.ok(await detail.getByLabel('Turn limit per run').isVisible());
  await detail.getByLabel('Turn limit per run').fill('8');
  await detail.getByRole('tab', { name: 'Basics' }).click();
  await tab('Orbit');
  await tab('Settings');
  assert.equal(await draftName.inputValue(), 'Unsaved task name');
  await tab('Orbit');
  assert.deepEqual(await top.boundingBox(), anchor);
  await detail.getByRole('button', { name: 'Resume animation' }).click();
  await detail.getByRole('button', { name: 'Pause animation' }).click();
  await visible('Summarize meeting notes');
  await detail.locator('.orbit-members button').filter({ hasText: 'atlas' }).click();
  await visible('Atlas report r1');
  await page.locator('[data-task-agent="main"]').click();
  await tab('Cockpit');
  assert.deepEqual(await top.boundingBox(), anchor);
  await tab('Conversation');
  await visible('Notes revision 2');
  await back();
  await task('s2').click();
  await visible('Second session only');
  assert.doesNotMatch(await detail.innerText(), /Notes revision|Atlas report r1|First note|notes\.md/);
  await tab('Facts');
  await visible('No structured facts in these records');
  await tab('Outputs');
  await visible('No recorded outputs here');
  assert.doesNotMatch(await detail.innerText(), /notes\.md/);
  await page.reload();
  await visible('Second session only');
  await detail.locator('[data-task-agent="atlas"]').click();
  await visible('Atlas report r2');
  assert.equal(await detail.getAttribute('data-task-run'), 'r2');
  assert.doesNotMatch(await detail.innerText(), /Atlas report r1/);
  await page.setViewportSize({ width: 375, height: 740 });
  await back();
  await fits();
  await task('s1').click();
  await detail.waitFor();
  assert.equal(await page.locator('.toolbar-title').innerText(), 'CTF');
  assert.equal(await detail.locator('.task-path strong').innerText(), 'Orbit Invitational');
  for (const name of ['Settings', 'Outputs', 'Orbit', 'Cockpit', 'Timeline', 'Facts', 'Conversation']) {
    await tab(name);
    await fits();
  }
  await visible('Notes revision 2');
  await back();
  sessions.length = 0;
  await page.reload();
  await home.waitFor();
  assert.equal(await page.locator('[data-task-session]').count(), 0);
  await fits();
  assert.deepEqual(errors, []);
  console.log('Task workspace offline checks passed');
} finally {
  await browser.close();
}
