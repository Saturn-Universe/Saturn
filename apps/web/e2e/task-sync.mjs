import assert from 'node:assert/strict';

export async function exerciseTaskSync({ browser, page, cli, taskId, send, seen }) {
  const button = (p, name) => p.getByRole('button', { name, exact: true });
  const detail = (p) => p.locator('[data-task-detail]');
  const settings = (p) => detail(p).getByRole('tab', { name: 'Settings', exact: true }).click();
  const selectCompetition = async (p) => {
    await p.locator('.mode-launch').waitFor();
    if ((await p.locator('.app-shell').getAttribute('data-mode')) !== 'ctf@1') {
      await p.locator('.mode-launch').click();
      await p.locator('.mode-name').filter({ hasText: 'ctf@1' }).click();
    }
  };
  const open = async (p) => {
    await selectCompetition(p);
    await button(p, 'Tasks').click();
    await p
      .locator('[data-task-id="' + taskId + '"] [data-task-session]')
      .first()
      .click();
    await settings(p);
  };
  const other = await browser.newPage({ locale: 'en-US', viewport: { width: 1366, height: 800 } });
  other.setDefaultTimeout(12000);
  await other.goto((await cli('web')).webLogin.url);
  await open(other);
  const stale = detail(other).getByLabel('Task name');
  assert.equal(await stale.inputValue(), 'Winter finals');
  await stale.fill('Stale edit');
  await open(page);
  await detail(page).getByLabel('Task name').fill('Final report');
  await page.getByRole('tab', { name: /Model roles/ }).click();
  async function choose(label, name) {
    await detail(page)
      .getByRole('button', { name: new RegExp('^' + label + ' ·') })
      .click();
    await page.getByRole('option', { name }).click();
  }
  await choose('Main model', /local\/large/);
  await choose('Main reasoning', /medium/);
  await choose('Worker model', /secondary\/worker/);
  await choose('Worker reasoning', /high/);
  await page.getByRole('tab', { name: 'Advanced settings' }).click();
  await page.getByLabel('Token limit per run').fill('100000');
  await page.getByLabel('Turn limit per run').fill('12');
  assert.equal(await page.getByLabel('Compaction threshold').getAttribute('placeholder'), '0.78');
  await page.getByLabel('Compaction threshold').fill('0.7');
  await page.getByLabel('Concurrent workers').fill('2');
  await page.getByLabel('Parallel tools').fill('3');
  const saving = page.waitForResponse(
    (r) => r.url().endsWith('/api/tasks') && r.request().postDataJSON().task,
  );
  await button(page, 'Save changes').click();
  assert.equal((await saving).status(), 200);
  await button(other, 'Save changes').click();
  await button(other, 'Reload tasks').click();
  await other.waitForFunction(() => document.querySelector('.task-form input')?.value === 'Final report');
  await other.getByRole('tab', { name: 'Model roles' }).click();
  await detail(other)
    .getByRole('button', { name: /Worker reasoning · high/ })
    .waitFor();
  await other.setViewportSize({ width: 360, height: 760 });
  assert.ok(await other.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await other.close();
  await detail(page).getByRole('tab', { name: 'Cockpit' }).click();
  const submitted = page.waitForRequest(
    (req) => req.url().endsWith('/api/rpc') && req.postDataJSON().command.type === 'run.submit',
  );
  const run = await send('Summarize the event notes.');
  const { input } = (await submitted).postDataJSON().command;
  assert.equal(input.profile, 'local/large');
  assert.equal(input.workerProfile, 'secondary/worker');
  assert.equal(input.config.workerReasoningEffort, 'high');
  assert.equal(input.config.teamMaxConcurrency, 2);
  assert.deepEqual(input.config.compaction, { thresholdRatio: 0.7 });
  assert.deepEqual(input.config.limits, { maxTotalTokens: 100000, maxTurns: 12, maxParallelTools: 3 });
  assert.equal((await cli('wait', run, '--timeout-ms', '15000')).status, 'completed');
  assert.equal(seen.at(-1).effort, 'medium');
  assert.equal(seen.at(-1).model, 'large');
  // Create a historical session outside the new group API, like an older browser.
  const key = await page.evaluate(async () => {
    const post = async (command) =>
      (
        await (
          await fetch('/api/rpc', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Saturn-CSRF': '1' },
            body: JSON.stringify({ command }),
          })
        ).json()
      ).result;
    const workspaceId = (await post({ type: 'workspace.query' }))[0].id;
    const { sessionId } = await post({ type: 'session.create', workspaceId, title: 'Archive notes' });
    await post({ type: 'session.mode.select', sessionId, modeRef: 'ctf@1' });
    const root = (await (await fetch('/api/auth/me')).json()).workspaces[0];
    const key = 'saturn.tasks.v1.' + JSON.stringify([JSON.stringify(['local', root]), 'ctf@1']);
    localStorage.setItem(
      key,
      JSON.stringify([
        { id: 'archive', name: 'Older browser group', kind: 'other', deadline: '', sessions: [sessionId] },
      ]),
    );
    return key;
  });
  await page.reload();
  await page.waitForFunction((k) => localStorage.getItem(k) === null, key);
  await cli('shutdown', 'web');
  const fresh = await browser.newPage({ locale: 'en-US' });
  fresh.setDefaultTimeout(12000);
  await fresh.goto((await cli('web')).webLogin.url);
  await fresh.locator('.workspace-launch').filter({ hasText: 'second-workspace' }).waitFor();
  await selectCompetition(fresh);
  await button(fresh, 'Tasks').click();
  await fresh.locator('article').filter({ hasText: 'Older browser group' }).waitFor();
  await fresh.locator('article').filter({ hasText: 'Final report' }).waitFor();
  await fresh.close();
  console.log(
    'Task sync passed: two browser contexts, stale write, real run options, migration and restart.',
  );
}
