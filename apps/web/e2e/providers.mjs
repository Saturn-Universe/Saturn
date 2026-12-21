// Run after pnpm build. Keep all provider changes in an isolated, disposable home.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const entry = process.argv[2]
  ? path.resolve(process.argv[2])
  : fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url));
const root = await realpath(await mkdtemp(path.join(tmpdir(), 'saturn-provider-ui-')));
const home = path.join(root, 'home');
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|comspec|tmp|temp|tmpdir|lang|lc_all)$/i.test(key),
  ),
);
Object.assign(env, {
  SATURN_HOME: home,
  HOME: home,
  USERPROFILE: home,
  SATURN_ENABLE_REAL_PROVIDER_SMOKE: '0',
});

async function cli(...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [entry, '-C', root, ...args, '--json'], {
    cwd: root,
    env,
    windowsHide: true,
    timeout: 35000,
  });
  const reply = JSON.parse(stdout);
  assert.equal(reply.ok, true);
  return reply.result;
}

// No model call or discovery request should be made while changing settings.
let upstreamRequests = 0;
const fixture = createServer((_req, res) => {
  upstreamRequests++;
  res.writeHead(503).end();
});
let browser;
try {
  await mkdir(home);
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const endpoint = 'http://127.0.0.1:' + fixture.address().port + '/v1';
  await cli('init', '--start-host');
  const { webLogin } = await cli('web', '--port', '0');
  browser = await chromium.launch({
    channel: process.env.SATURN_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
  });
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1366, height: 900 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(webLogin.url);
  assert.equal(page.url(), new URL(webLogin.url).origin + '/');
  const keys = ['fixture-only-key-one', 'fixture-only-key-two'];
  const manager = page.locator('section.provider-manager');
  const editor = page.locator('.editor-dialog');
  const click = (name) => page.getByRole('button', { name, exact: true }).click();
  const field = (name) => editor.locator('[name="' + name + '"]');
  const endpointPath = '/api/local/providers';
  const providerID = 'browser-test';
  const expectNoKey = (text) => {
    assert.ok(!keys.some((key) => text.includes(key)), 'Provider UI or response exposed a saved key');
  };
  async function response(method) {
    const route = endpointPath + (['DELETE', 'PUT'].includes(method) ? '/' + providerID : '');
    const res = await page.waitForResponse(
      (r) => new URL(r.url()).pathname === route && r.request().method() === method,
    );
    expectNoKey(await res.text());
    assert.ok(res.ok(), method + ' provider request returned ' + res.status());
    return res.json();
  }
  async function open() {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const list = response('GET');
    await page.getByRole('tab', { name: 'Model services', exact: true }).click();
    return (await list).providers;
  }
  async function save(method, button) {
    const [result, list] = await Promise.all([response(method), response('GET'), click(button)]);
    assert.equal(result.saved, true);
    assert.equal(result.restartRequired, false);
    assert.equal(result.workspaces[0].state, 'applied');
    await editor.locator('form').waitFor({ state: 'detached' });
    expectNoKey(await manager.innerHTML());
    return list.providers;
  }
  assert.deepEqual(await open(), []);
  await click('Add provider');
  await editor.waitFor();
  assert.equal(await manager.isVisible(), true);
  await page.keyboard.press('Escape');
  await editor.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.closest('.pm-head'));
  await click('Add provider');
  await field('id').fill(providerID);
  await field('baseURL').fill(endpoint);
  await field('models').fill('fixture-first, fixture-second');
  await field('apiKey').fill(keys[0]);
  const created = await save('POST', 'Add provider');
  assert.equal(created.length, 1);
  assert.equal(created[0].id, providerID);
  assert.deepEqual(created[0].models, ['fixture-first', 'fixture-second']);
  await click('Edit');
  assert.equal(await field('apiKey').inputValue(), '');
  assert.equal(await field('apiKey').getAttribute('type'), 'password');
  await field('models').fill('fixture-updated');
  await field('apiKey').fill(keys[1]);
  const edited = await save('PUT', 'Save changes');
  assert.deepEqual(edited[0].models, ['fixture-updated']);
  await click('Edit');
  assert.equal(await field('apiKey').inputValue(), '');
  expectNoKey(await manager.innerHTML());
  await click('Cancel');
  await click('Delete');
  await click('Cancel');
  await click('Delete');
  assert.deepEqual(await save('DELETE', 'Delete provider'), []);
  assert.equal(upstreamRequests, 0);
  assert.deepEqual(errors, []);
  console.log(
    'Providers passed: create, edit, write-only keys, cancel and confirm deletion, no upstream traffic.',
  );
} finally {
  await browser?.close();
  await cli('shutdown', 'web').catch(() => {});
  await cli('shutdown').catch(() => {});
  fixture.closeAllConnections();
  fixture.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
