import assert from 'node:assert/strict';
import { chromium } from 'playwright';

// Use the packaged build, stub only HTTP responses and the browser socket.
// Run after pnpm build from the web package. No external network or provider.
const browser = await chromium.launch({
  channel: process.env.SATURN_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
});
try {
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1400, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const requests = [];
  const history = Array.from({ length: 10000 }, (_, i) => ({
    id: String(i),
    role: i % 2 ? 'assistant' : 'user',
    text: 'Entry ' + i + '\n\n' + (i % 2 ? '**Recorded** ' + 'x'.repeat(200) : 'Message ' + i),
  }));
  const latest = '9007199254740993';
  const sockets = [];
  const resumed = Promise.withResolvers();
  let completed = false;
  function progress(cursor, text) {
    return {
      type: 'run.progress',
      subscriptionId: 'run',
      runId: 'run',
      result: {
        cursor,
        hasMore: false,
        status: text ? 'running' : 'completed',
        liveAgents: text ? { main: { requestId: 'reply', reasoningSummary: 'One summary' } } : {},
        ...(text ? { draft: { text, requestId: 'reply', revision: 2 } } : {}),
      },
    };
  }
  function send(ws, ...events) {
    ws.send(JSON.stringify({ type: 'events', events }));
  }
  await page.routeWebSocket('**/api/ws', (ws) =>
    ws.onMessage((raw) => {
      const request = JSON.parse(raw);
      if (request.subscriptionId !== 'run') return;
      sockets.push({ ws, after: request.after });
      if (sockets.length === 2) resumed.resolve();
      const current = progress(latest, 'Live answer');
      send(ws, current, current);
    }),
  );
  const session = { id: 'old', title: 'History', workspaceId: 'demo' };
  await page.route('**/*', (route) => {
    const { origin, pathname } = new URL(route.request().url());
    assert.equal(origin, 'https://saturn.test');
    if (!pathname.startsWith('/api/'))
      return route.fulfill({
        path: (process.env.SATURN_TEST_WEB_UI ?? 'dist/ui') + (pathname === '/' ? '/index.html' : pathname),
      });
    if (pathname === '/api/auth/me')
      return route.fulfill({ json: { mode: 'local', authenticated: true, workspaces: ['demo'] } });
    const { command } = route.request().postDataJSON();
    const ok = (result) => route.fulfill({ json: { ok: true, result } });
    switch (command.type) {
      case 'host.status':
        return ok({ availableModes: [{ ref: 'default@1', displayName: 'Default' }] });
      case 'session.list':
        return ok([session]);
      case 'session.query':
        return ok({ ...session, latestRun: { id: 'run', status: completed ? 'completed' : 'running' } });
      case 'session.queue':
        return ok({ revision: 'empty', items: [], applied: false });
      case 'team.query':
        return ok({ members: [] });
      case 'session.history': {
        assert.equal(command.limit, 24);
        const end = Number(command.before ?? history.length);
        const start = end - command.limit;
        requests.push({ start, end });
        return ok({ messages: history.slice(start, end), nextBefore: String(start) });
      }
      default:
        throw new Error('Unexpected RPC: ' + command.type);
    }
  });
  await page.goto('https://saturn.test/');
  await page.locator('.sessions .navigation-item').first().press('Enter');
  const live = page.getByText('Live answer', { exact: true });
  await live.waitFor();
  const summaries = page.locator('.messages .reasoning');
  await summaries.first().waitFor();
  assert.equal(await summaries.count(), 1);
  assert.equal(sockets[0].after, '0');
  const rows = page.locator('.messages .message-block');
  await rows.nth(23).waitFor();
  assert.equal(await rows.count(), 24);
  const earlier = page.getByRole('button', { name: 'Earlier messages' });
  const timings = [];
  for (let i = 1; i < 8; i++) {
    const start = performance.now();
    await earlier.click();
    await rows.nth((i + 1) * 24 - 1).waitFor();
    timings.push(Math.round(performance.now() - start));
  }
  // Replay an older snapshot after a duplicate, including cursors beyond Number.MAX_SAFE_INTEGER.
  const old = progress('9007199254740992', 'Old draft');
  send(sockets[0].ws, old);
  await sockets[0].ws.close();
  await Promise.race([
    resumed.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('No resubscription')), 8000).unref()),
  ]);
  await page.getByText('Connected', { exact: true }).waitFor();
  await live.waitFor();
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1].after, latest);
  assert.equal(await live.count(), 1);
  assert.equal(await rows.count(), 192);
  await page.getByRole('button', { name: 'Toggle theme' }).click();
  await page.setViewportSize({ width: 320, height: 700 });
  await page.locator('.composer textarea').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(await rows.count(), 192);
  const update = progress(latest, 'Live answer ' + '增量输出'.repeat(16));
  update.result.draft.revision = 3;
  const stale = progress(latest, 'Stale');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => {
    const target = document.querySelector('.live-answer .markdown');
    window.lengths = [];
    new MutationObserver(() => window.lengths.push(target.textContent.length)).observe(target, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  send(sockets[1].ws, update, stale);
  await page.getByText(update.result.draft.text, { exact: true }).waitFor();
  const lengths = await page.evaluate(() => window.lengths);
  assert.ok(lengths.some((n) => n > 11 && n < update.result.draft.text.length));
  completed = true;
  assert.equal(await summaries.count(), 1);
  history.push({ id: 'reply', role: 'thinking', requestId: 'reply', text: 'One summary' });
  history.push({ id: 'final', role: 'assistant', text: 'Final answer' });
  const last = progress('9007199254740994');
  send(sockets[1].ws, last, last, old);
  await page.getByText('Final answer', { exact: true }).waitFor();
  assert.equal(await summaries.count(), 1);
  assert.equal(await page.getByText('Old draft', { exact: true }).count(), 0);
  assert.equal(await live.count(), 0);
  const texts = await rows.locator('.markdown:not(.reasoning .markdown)').allTextContents();
  assert.equal(texts.length, 193);
  assert.equal(new Set(texts).size, 193);
  assert.ok(texts[0].startsWith('Entry 9808'));
  assert.equal(texts.at(-1), 'Final answer');
  assert.ok(requests.every(({ end, start }) => end - start === 24));
  assert.deepEqual(errors, []);
  console.log(
    'Reconnect and replay passed. 10000 messages, 24 initial, 193 loaded. Page loads (ms):',
    timings,
  );
} finally {
  await browser.close();
}
