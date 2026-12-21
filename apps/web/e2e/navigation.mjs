import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

// Exercise the production bundle with deterministic sessions, without a Host or a Provider.
const browser = await chromium.launch({
  channel: process.env.SATURN_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
});
try {
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1366, height: 768 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  let historyReads = 0;
  page.on('pageerror', (error) => errors.push(error.message));
  await page.routeWebSocket('**/api/ws', (ws) =>
    ws.onMessage((raw) => {
      const { runId } = JSON.parse(raw);
      if (!runId) return;
      ws.send(
        JSON.stringify({
          type: 'events',
          events: [
            {
              type: 'run.progress',
              runId,
              result: {
                cursor: '1',
                status: 'running',
                telemetry: {
                  main: {
                    lastInputTokens: 70,
                    lastOutputTokens: 8,
                    lastCachedInputTokens: 40,
                    outputTokensPerSec: 17.7,
                    contextWindow: 100,
                  },
                  Nova: { lastInputTokens: 20, lastOutputTokens: 3, contextWindow: 100 },
                },
              },
            },
          ],
        }),
      );
    }),
  );
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (url.origin !== 'http://saturn.test') return route.abort();
    if (!path.startsWith('/api/'))
      return route.fulfill({
        path: (process.env.SATURN_TEST_WEB_UI ?? 'dist/ui') + (path === '/' ? '/index.html' : path),
      });
    if (path === '/api/auth/me')
      return route.fulfill({ json: { mode: 'local', authenticated: true, workspaces: ['demo'] } });
    const { command } = route.request().postDataJSON();
    let result;
    switch (command.type) {
      case 'host.status':
        result = {
          availableModes: [
            { ref: 'default@1', displayName: 'Default' },
            { ref: 'research@1', displayName: 'Research' },
          ],
        };
        break;
      case 'session.list':
        result = Array.from({ length: 30 }, (_, i) => ({
          id: 'id' + i,
          workspaceId: 'demo',
          title: ['整理本周更新', '整理组件文档', '会话'.repeat(80)][i] ?? 'Session ' + i,
        }));
        break;
      case 'run.steer':
        assert.deepEqual(command, {
          type: 'run.steer',
          runId: 'multi',
          agentSessionId: 'worker-1',
          content: 'Only for Nova',
        });
        result = { runId: 'multi', accepted: true };
        break;
      case 'session.queue':
        result = { revision: 'empty', items: [], applied: false };
        break;
      case 'session.query':
        result = {
          id: command.sessionId,
          ...(command.sessionId === 'id2' ? { latestRun: { id: 'multi', status: 'running' } } : {}),
        };
        break;
      case 'team.query':
        result = {
          members: [
            { id: 'main', parent: null, status: 'running' },
            { id: 'Nova', parent: 'main', agentSessionId: 'worker-1', status: 'running' },
          ],
        };
        break;
      case 'session.history.message':
        assert.equal(command.agentSessionId, 'worker-1');
        result = { id: '2', role: 'assistant', text: 'continued' };
        break;
      case 'session.history':
        historyReads++;
        if (command.agentSessionId) {
          assert.equal(command.agentSessionId, 'worker-1');
          result = command.before
            ? { messages: [{ role: 'assistant', id: '1', text: 'Early reply' }] }
            : {
                nextBefore: '2',
                messages: [{ id: '2', text: 'Nova ', position: '2', nextOffset: 5, role: 'assistant' }],
              };
          break;
        }
        result = { messages: [{ role: 'assistant', id: '1', text: 'Message ' + command.sessionId }] };
        break;
      default:
        throw new Error('Unexpected command ' + command.type);
    }
    await route.fulfill({ json: { ok: true, result } });
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const first = page.locator('.sessions .navigation-item').first();
  const second = page.locator('.sessions .navigation-item').nth(1);
  const style = (item) =>
    item.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((a) => a.finished));
      const css = getComputedStyle(el);
      return {
        width: el.offsetWidth,
        height: el.offsetHeight,
        background: css.backgroundColor,
        color: css.color,
        indicator: getComputedStyle(el, '::before').width,
      };
    });
  let lists = 0;
  const initialSync = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/rpc') &&
      response.request().postDataJSON().command.type === 'session.list' &&
      ++lists === 2,
  );
  await page.goto('http://saturn.test/');
  await page.getByText('Connected', { exact: true }).waitFor();
  // Let the connection's initial session sync finish before counting reads.
  await initialSync;
  await page.keyboard.press('Control+k');
  const quick = page.getByRole('combobox', { name: 'Find actions or sessions' });
  await quick.fill('Shortcuts');
  await quick.press('Enter');
  await page.getByText('Ctrl / ⌘ + K').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('dialog[open]').waitFor({ state: 'detached' });
  assert.equal(await page.locator('link[rel=icon]').getAttribute('href'), '/saturn-universe.png');
  await page.locator('.brand img').evaluate((img) => img.decode());
  for (const variant of ['dark', 'light']) {
    const file = 'saturn-wordmark-' + variant + '.png';
    assert.deepEqual(
      await readFile((process.env.SATURN_TEST_WEB_UI ?? 'dist/ui') + '/' + file),
      await readFile('../../docs/assets/' + file),
    );
    const mark = page.locator('.saturn-wordmark');
    await mark.evaluate((img) => img.decode());
    assert.ok((await mark.getAttribute('src')).includes('saturn-wordmark-' + variant));
    await button('Toggle theme').click();
  }
  await page.setViewportSize({ width: 320, height: 568 });
  await page.locator('.navigation-drawer').waitFor({ state: 'attached' });
  await page.locator('.inspection').waitFor({ state: 'detached' });
  const starter = await page.locator('.starters button').last().boundingBox();
  const composer = await page.locator('.composer').boundingBox();
  assert.ok(starter.y + starter.height <= composer.y);
  assert.ok(composer.y + composer.height <= 568);
  await page.setViewportSize({ width: 1366, height: 768 });
  await button('Toggle context').click();
  await page.locator('.inspection').waitFor();
  await page.locator('.starters button').first().click();
  assert.equal(await page.locator('.composer textarea').inputValue(), 'Summarize this week’s changes');
  await page.locator('.composer textarea').fill('');
  assert.ok(
    await page
      .locator('.navigation .navigation-item')
      .first()
      .evaluate((el) => {
        const icon = el.querySelector('svg').getBoundingClientRect();
        const button = el.getBoundingClientRect();
        return Math.abs(icon.y + icon.height / 2 - button.y - button.height / 2) < 1;
      }),
  );
  const row = second.locator('..');
  const menu = row.locator('.sc-menu');
  const hover = () =>
    row.evaluate(async (el) => {
      await Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished));
      const ink = getComputedStyle(el, '::before');
      return [ink.opacity, ink.width, ink.height, getComputedStyle(el.querySelector('.sc-menu')).opacity];
    });
  for (const theme of ['obsidian', 'ivory']) {
    if (theme === 'ivory') await button('Toggle theme').click();
    await first.click();
    await page.getByText('Message id0', { exact: true }).waitFor();
    const active = await style(first);
    const reads = historyReads;
    await first.click();
    await second.hover();
    const full = await hover();
    assert.equal(full[0], '1');
    assert.equal(full[3], '1');
    await menu.hover();
    assert.deepEqual(await hover(), full);
    assert.equal(await menu.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
    assert.notEqual((await style(second)).background, active.background);
    assert.deepEqual(await style(first), active);
    assert.equal(historyReads, reads);
    assert.equal(active.indicator, '2px');
    await second.click();
    assert.equal((await hover())[0], '0');
    assert.equal(await first.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
    await page.getByText('Message id1', { exact: true }).waitFor();
    assert.deepEqual(await style(second), active);
    assert.equal(await page.locator('.sessions [aria-current]').count(), 1);
    assert.ok(await page.locator('.sessions').evaluate((el) => el.scrollWidth <= el.clientWidth));
  }

  const third = page.locator('.sessions .navigation-item').nth(2);
  await third.click();
  await page.getByText('78% used').waitFor();
  const summary = page.locator('.inspector-summary p');
  assert.ok(
    await summary.evaluate(
      (el) =>
        el.clientHeight <= 2 * parseFloat(getComputedStyle(el).lineHeight) + 1 && el.title === el.textContent,
    ),
  );
  await page.getByText('57%', { exact: true }).waitFor();
  await page.getByText('18 t/s', { exact: true }).waitFor();
  const field = page.locator('.composer textarea');
  await field.fill('Only for main');
  await page.locator('.inspector-agent').filter({ hasText: 'Nova' }).click();
  await page.getByText('23% used').waitFor();
  assert.equal(await field.inputValue(), '');
  await field.fill('Only for Nova');
  await button('Earlier messages').click();
  await page.getByText('Early reply').waitFor();
  await button('Read more').click();
  await page.getByText('Nova continued').waitFor();
  await button('Back to main').click();
  await page.getByText('Message id2').waitFor();
  assert.equal(await field.inputValue(), 'Only for main');
  await page.locator('.inspector-agent').filter({ hasText: 'Nova' }).click();
  assert.equal(await field.inputValue(), 'Only for Nova');
  const response = page.waitForResponse(
    (r) => r.url().endsWith('/api/rpc') && r.request().postDataJSON().command.type === 'run.steer',
  );
  await button('Send to Nova').click();
  await response;
  await button('Back to main').click();
  assert.equal(await field.inputValue(), 'Only for main');
  await second.click();
  await page.getByText('Message id1').waitFor();
  assert.equal(await field.inputValue(), '');
  assert.equal(await page.locator('.inspector-agent').count(), 0);
  const select = (label) => page.getByRole('button', { name: new RegExp('^' + label + ' ·') });
  await page.locator('.mode-launch').click();
  const search = page.getByRole('searchbox', { name: 'Search installed modes' });
  await search.fill('Research');
  assert.equal(await page.locator('.mode-name').count(), 1);
  await page.keyboard.press('Escape');
  assert.equal(await search.inputValue(), '');
  await page.keyboard.press('Escape');
  await button('Workspace menu').click();
  await page.getByRole('menuitem', { name: 'Keyboard shortcuts' }).click();
  const tabs = page.getByRole('dialog').getByRole('tablist');
  await page.getByRole('tab', { name: 'Shortcuts' }).focus();
  await page.keyboard.press('Home');
  await select('Language').click();
  await page.getByRole('option', { name: '简体中文' }).click();
  await page.getByRole('tab', { name: '工作区' }).click();
  assert.equal(await tabs.locator('[aria-selected=true]').count(), 1);
  assert.equal(
    await tabs.evaluate((el) => getComputedStyle(el, '::after').transitionTimingFunction.split(',')[0]),
    'linear',
  );
  const track = await tabs.evaluate(async (el) => {
    await Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished));
    const css = getComputedStyle(el, '::after');
    const matrix = new DOMMatrix(css.transform);
    const current = el.querySelector('[aria-selected=true]');
    return [
      css.transitionProperty,
      Math.abs(matrix.e - current.offsetLeft),
      Math.abs(matrix.a * parseFloat(css.width) - current.offsetWidth),
    ];
  });
  assert.equal(track[0], 'transform');
  assert.ok(track[1] < 1 && track[2] < 1);
  await page.getByRole('tab', { name: '外观' }).click();
  await select('语言').click();
  await page.keyboard.press('Escape');
  assert.ok(await select('语言').evaluate((el) => el === document.activeElement));
  await select('语言').click();
  await page.getByRole('option', { name: 'English' }).click();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await tabs.evaluate((el) => getComputedStyle(el, '::after').transitionDuration), '0s');
  await button('Close dialog').click();
  assert.equal(await row.evaluate((el) => getComputedStyle(el, '::before').transitionDuration), '0s');
  assert.equal(await first.evaluate((el) => getComputedStyle(el).transitionDuration), '0s');
  await page.setViewportSize({ width: 800, height: 760 });
  await page.locator('.inspection').waitFor({ state: 'detached' });
  await button('Toggle context').click();
  await page.locator('.inspection').waitFor();
  await button('Close panel').click();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 760 });
    await page.reload();
    const open = button('Open navigation');
    await open.click();
    await page.locator('dialog[open]').waitFor();
    assert.ok(await page.locator('dialog').evaluate((el) => el.contains(document.activeElement)));
    await page.keyboard.press('Escape');
    await page.locator('dialog').waitFor({ state: 'hidden' });
    assert.ok(await open.evaluate((el) => el === document.activeElement));
    await open.click();
    await second.click();
    assert.equal(await first.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
    await page.getByText('Message id1', { exact: true }).waitFor();
    assert.equal(await page.locator('dialog[open]').count(), 0);
    assert.equal(await page.locator('.inspection').count(), 0);
    await open.click();
    await page.locator('dialog[open]').waitFor();
    await page.mouse.click(width - 4, 80);
    await page.locator('dialog').waitFor({ state: 'hidden' });
  }
  await button('Open navigation').click();
  await page.setViewportSize({ width: 320, height: 568 });
  const footer = page.locator('.sidebar-footer');
  const baseline = await footer.boundingBox();
  const rail = page.locator('.rail-navigation');
  await rail.evaluate((el) => (el.scrollTop = el.scrollHeight));
  assert.ok(await rail.evaluate((el) => el.scrollTop > 0));
  assert.deepEqual(await footer.boundingBox(), baseline);
  assert.ok(baseline.y + baseline.height <= 568);
  await page.setViewportSize({ width: 1440, height: 860 });
  await first.waitFor();
  await page.locator('dialog').waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  console.log('Web navigation passed');
} finally {
  await browser.close();
}
