import { saveDeliverables } from '@saturn-universe/storage/deliverables';
import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { exerciseLibrary } from './library.mjs';
import { exerciseTaskSync } from './task-sync.mjs';
// Run after pnpm build. Exercise the packaged web assets through an isolated CLI and Host.
import { zipSync, strToU8 } from 'fflate';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const entry = process.argv[2]
  ? path.resolve(process.argv[2])
  : fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url));
const root = await realpath(await mkdtemp(path.join(tmpdir(), 'saturn-browser-')));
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
  }).catch((error) => {
    // The CLI uses a non-zero process status for a successfully observed cancellation.
    if (args[0] === 'wait' && error.code === 5 && error.stdout) return { stdout: error.stdout };
    throw error;
  });
  const reply = JSON.parse(stdout);
  assert.equal(reply.ok, true);
  return reply.result;
}

let calls = 0;
let titleCalls = 0;
const seen = [];
let receivedImage = false;
const approvalFile = 'approval-check.txt';
const gate = Promise.withResolvers();
const provider = createServer(async (req, res) => {
  const chunks = [];
  for await (const data of req) chunks.push(data);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (JSON.stringify(body).includes('data:image/png;base64,')) receivedImage = true;
  const review = JSON.stringify(body).includes('You are a strict completion verifier');
  const title = JSON.stringify(body).includes('Generate a conversation title');
  if (title) titleCalls++;
  if (!review && !title)
    seen.push({ model: body.model, effort: body.reasoning?.effort, instructions: body.instructions });
  const index = title ? 'title' : review ? 'review' : ++calls;
  const fragment =
    index === 1 ? 'Streaming from loopback' : index === 2 ? 'Waiting for cancellation' : 'Approval handled';
  const text = title
    ? 'Hello from Saturn'
    : review
      ? JSON.stringify({
          goalAchieved: true,
          isGenuineExternalBlocker: false,
          missingCriteria: [],
          nextConcreteAction: '',
        })
      : fragment + ' complete.';
  const item =
    index === 3
      ? {
          type: 'function_call',
          id: 'fc_approval',
          call_id: 'call_approval',
          name: 'write_file',
          arguments: JSON.stringify({ path: approvalFile, content: 'Browser approval fixture' }),
          status: 'completed',
        }
      : {
          type: 'message',
          role: 'assistant',
          id: 'msg_' + index,
          phase: 'final_answer',
          status: 'completed',
          content: [{ type: 'output_text', text, annotations: [] }],
        };
  const response = {
    id: 'resp_' + index,
    object: 'response',
    model: body.model,
    created_at: 1,
    status: 'completed',
    output: [item],
    usage: {
      input_tokens: 20,
      output_tokens: 10,
      total_tokens: 30,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const event = (type, data) => res.write('data: ' + JSON.stringify({ type, ...data }) + '\n\n');
  const part = { output_index: 0, content_index: 0, item_id: item.id };
  event('response.created', { response: { id: response.id, model: response.model, created_at: 1 } });
  if (item.type === 'function_call') {
    event('response.output_item.added', { output_index: 0, item: { ...item, arguments: '' } });
    event('response.function_call_arguments.delta', {
      output_index: 0,
      item_id: item.id,
      delta: item.arguments,
    });
    event('response.output_item.done', { output_index: 0, item });
    event('response.completed', { response });
    res.end();
    return;
  }
  event('response.output_item.added', { output_index: 0, item: { ...item, content: [] } });
  event('response.content_part.added', { ...part, part: { type: 'output_text', text: '', annotations: [] } });
  event('response.output_text.delta', { ...part, delta: index === 1 || index === 2 ? fragment : text });
  // Do not send a final answer until the browser actually displays the unfinished draft.
  if (index === 1 || index === 2) {
    if (index !== 1) return; // Hold the second response open until cancellation.
    await gate.promise;
    event('response.output_text.delta', { ...part, delta: ' complete.' });
  }
  event('response.output_item.done', { output_index: 0, item });
  event('response.completed', { response });
  res.end();
});

let browser;
try {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  await mkdir(home);
  await writeFile(
    path.join(home, 'config.toml'),
    `version = 1
default_profile = "local/fixed"

[providers.local]
protocol = "openai-responses"
base_url = "http://127.0.0.1:${provider.address().port}/custom/v1"
credential_ref = "none"
models = ["fixed", "large"]
[providers.local.model_overrides.large]
images = true
reasoning_model = true
reasoning_efforts = ["medium", "high"]
[providers.secondary]
protocol = "openai-responses"
base_url = "http://127.0.0.1:${provider.address().port}/custom/v1"
credential_ref = "none"
models = ["worker"]
[providers.secondary.model_overrides.worker]
reasoning_model = true
reasoning_efforts = ["high"]
[modes."ctf@1"]
instructions = "Organize event notes."
allowed_tools = []
[modes."ctf@1".web]
version = 1
views = [
  { id = "competitions", component = "competitions", label = "Tasks" },
  { id = "knowledge", component = "knowledge", label = "Knowledge" },
  { id = "skills", component = "skills", label = "Skills" },
  { id = "mcp", component = "mcp", label = "MCP services" },
  { id = "queue", component = "queue", label = "Activity queue" },
  { id = "files", component = "files", label = "Artifacts" },
  { id = "usage", component = "usage", label = "Usage" },
]
[modes."ctf@1".compaction]
threshold_ratio = 0.78
[modes."review@1"]
instructions = "WEB_REVIEW_MARKER"
web = {version=1,views=[{id="log",label="Review activity",component="activity"},{id="future",label="Future",component="future"}]}
allowed_tools = []

[run_defaults]
permission_mode = "strict"
`,
  );
  await cli('init', '--start-host');
  const { webLogin } = await cli('web', '--port', '0');
  browser = await chromium.launch({
    channel: process.env.SATURN_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
  });
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1366, height: 900 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const previews = [];
  const pages = [];
  page.on('response', (r) => {
    if (!r.url().endsWith('/api/rpc')) return;
    const { command } = r.request().postDataJSON();
    if (command.type === 'session.list')
      pages.push(
        r
          .json()
          .then((reply) => ({ command, reply }))
          .catch(() => null),
      );
  });
  page.on('websocket', (socket) =>
    socket.on('framereceived', ({ payload }) => {
      for (const update of JSON.parse(String(payload)).events ?? []) {
        if (update.type === 'run.progress' && update.result?.draft) previews.push(update.result.draft.text);
      }
    }),
  );
  await page.goto(webLogin.url);
  assert.equal(page.url(), new URL(webLogin.url).origin + '/');
  const message = page.locator('.composer textarea');
  let submittedSession;
  const send = async (text) => {
    await message.fill(text);
    const submitted = page.waitForResponse(
      (r) => r.url().endsWith('/api/rpc') && r.request().postDataJSON()?.command?.type === 'run.submit',
    );
    await message.press('Enter');
    const response = await submitted;
    submittedSession = response.request().postDataJSON().command.input.sessionId;
    const reply = await response.json();
    assert.equal(reply.ok, true);
    return reply.result.runId;
  };
  const first = await send('Please say hello.');
  await page.getByText('Streaming from loopback', { exact: true }).waitFor();
  assert.ok(previews.includes('Streaming from loopback'));
  assert.equal(titleCalls, 0);
  previews.length = 0;
  await page.reload();
  await page.getByText('Streaming from loopback', { exact: true }).waitFor();
  assert.ok(
    previews.includes('Streaming from loopback'),
    'The new socket receives the active draft before the model finishes',
  );
  const button = (name) => page.getByRole('button', { name, exact: true });
  await message.fill('Review progress');
  await button('Queue message').click();
  await button('Edit').click();
  await page.getByLabel('Edit queued message').fill('Review after reload');
  await button('Save').click();
  await page.getByText('Review after reload', { exact: true }).waitFor();
  gate.resolve();
  assert.equal((await cli('wait', first, '--timeout-ms', '15000')).status, 'completed');
  const answer = page.getByText('Streaming from loopback complete.', { exact: true });
  await answer.first().waitFor();
  await button('Actions for Hello from Saturn').waitFor();
  await page.reload();

  await answer.first().waitFor();
  await page.getByText('Review after reload', { exact: true }).waitFor();
  await button('Remove').click();
  await button('Remove').waitFor({ state: 'hidden' });
  const second = await send('Please say goodbye.');
  await page.getByText('Waiting for cancellation', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  assert.equal((await cli('wait', second, '--timeout-ms', '15000')).status, 'cancelled');
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'hidden' });
  const third = await send('Please create a test text file after approval.');
  const approval = page.locator('.approval').filter({ hasText: 'write_file' });
  await approval.getByRole('button', { name: 'Deny', exact: true }).click();
  assert.equal((await cli('wait', third, '--timeout-ms', '15000')).status, 'completed');
  await assert.rejects(stat(path.join(root, approvalFile)), { code: 'ENOENT' });
  assert.equal(titleCalls, 1);
  await exerciseLibrary(page);
  await button('Resources').click();
  for (const [label, manage, add] of [
    ['Skills', 'Manage skills', 'Add skill'],
    ['MCP', '', 'Add server'],
  ]) {
    await page.getByRole('tab', { name: label, exact: true }).click();
    if (manage) await button(manage).click();
    if (label === 'Skills') {
      const manifest = strToU8('---\nname: example-pack\ndescription: Demo pack\n---\nRead the notes.');
      await button('Import skill package').click();
      const folder = path.join(root, 'folder-demo');
      await mkdir(folder);
      await writeFile(path.join(folder, 'SKILL.md'), manifest);
      await page.locator('.package-import input[webkitdirectory]').setInputFiles(folder);
      await button('Checks passed · Install').waitFor();
      await page.getByText('example-pack · 1 file').waitFor();
      const zip = zipSync({ 'demo/SKILL.md': manifest, 'demo/docs/notes.md': strToU8('Example') });
      await page
        .locator('.package-import input[accept=".zip"]')
        .setInputFiles({ name: 'example.zip', mimeType: 'application/zip', buffer: Buffer.from(zip) });
      await page.getByText('example-pack · 2 files').waitFor();
      await button('Checks passed · Install').click();
      await page.getByText(/Installed. Restart the Host/).waitFor();
      assert.equal(await readFile(path.join(home, 'skills/example-pack/docs/notes.md'), 'utf8'), 'Example');
      await button('← Back to inventory').click();
      await button(manage).click();
    }
    await button(add).click();
    await page.getByLabel('Name', { exact: true }).fill('demo-entry');
    for (let i = 0; i < 2; i++) {
      if (i) await button('Replace').click();
      if (label === 'Skills') {
        await page.getByLabel('Description', { exact: true }).fill('Review notes');
        await page.getByLabel('Instructions (Markdown)').fill('Summarize a page ' + i);
      } else await page.getByLabel('Service endpoint').fill('https://example.com/mcp/' + i);
      await button('Save').click();
      await button('Remove').waitFor();
    }
    await button('Remove').click();
    await button('Confirm removal').click();
    if (label === 'Skills') {
      await page
        .locator('.local-extensions .resource-row')
        .filter({ hasText: 'example-pack' })
        .getByText('Not loaded')
        .waitFor();
      await page
        .locator('.local-extensions .resource-row')
        .filter({ hasText: 'demo-entry' })
        .waitFor({ state: 'detached' });
    } else await page.getByText('demo-entry', { exact: true }).waitFor({ state: 'detached' });
  }
  await button('Close dialog').click();
  await button('Settings').click();
  await page.getByRole('tab', { name: 'Model services' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /^Default model ·/ }).click();
  await page.getByRole('option', { name: /local\/large/ }).click();
  await dialog.getByRole('button', { name: /^Reasoning effort ·/ }).click();
  await page.getByRole('option', { name: 'High', exact: true }).click();
  await page.getByRole('tab', { name: 'Modes' }).click();
  await page.locator('.mode-name').filter({ hasText: 'review@1' }).click();
  await button('Close dialog').click();
  assert.match(await page.locator('.compose-model').innerText(), /large/);
  await page.getByLabel('New session', { exact: true }).click();
  await page.locator('.current-mode').waitFor();
  await page.locator('.compose-model').filter({ hasText: 'large' }).waitFor();
  const png = Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 32;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#a56';
      ctx.fillRect(0, 0, 32, 32);
      return canvas.toDataURL().split(',')[1];
    }),
    'base64',
  );
  const upload = { name: 'tile.png', mimeType: 'image/png', buffer: png };
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.locator('.composer button.clip').click(),
  ]);
  await chooser.setFiles(upload);
  await button('Preview tile.png').click();
  await page.locator('dialog canvas.file-image[width="32"]').waitFor();
  await page.keyboard.press('Escape');
  await button('Remove tile.png').click();
  await message.evaluate((field, data) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([Uint8Array.from(atob(data), (x) => x.charCodeAt(0))], 'tile.png', { type: 'image/png' }),
    );
    field.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }),
    );
  }, png.toString('base64'));
  await button('Preview tile.png').waitFor();
  const configured = await send('Please review the fixture.');
  assert.equal((await cli('wait', configured, '--timeout-ms', '15000')).status, 'completed');
  assert.ok(receivedImage, 'The local fixture receives the normalized image');
  assert.equal(seen.at(-1).model, 'large');
  assert.equal(seen.at(-1).effort, 'high');
  assert.match(seen.at(-1).instructions, /WEB_REVIEW_MARKER/);
  const log = page.getByRole('tab', { name: 'Review activity' });
  await log.click();
  const activity = page.locator('[data-mode-panel="activity"]');
  await activity.getByText('Please review the fixture.', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-mode-view="future"]').count(), 0);
  await page.keyboard.press('Home');
  await page.locator('.composer textarea').waitFor();
  await page.reload();
  await log.waitFor();
  const report = Buffer.alloc(5 * 1024 * 1024 + 23, 65);
  await writeFile(path.join(root, 'large.txt'), report);
  await writeFile(path.join(root, 'tile.png'), png);
  await saveDeliverables(
    workspaceDataDir(root, env),
    root,
    { sessionId: submittedSession, runId: configured, agentSessionId: 'main', memberId: 'main' },
    'completed',
    ['large.txt', 'tile.png'],
  );
  await button('Resources').click();
  const row = (name) => page.locator('.resource-row').filter({ hasText: name });
  await row('tile.png').getByRole('button', { name: 'Preview' }).click();
  await page.locator('dialog canvas.file-image[width="32"]').waitFor();
  await page.keyboard.press('Escape');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    row('large.txt').getByRole('button', { name: 'Download ↓' }).click(),
  ]);
  assert.equal(download.suggestedFilename(), 'large.txt');
  assert.ok((await readFile(await download.path())).equals(report));
  await button('Close dialog').click();
  assert.equal(await button('Tasks').count(), 0);
  const originalMode = await page.locator('.mode-launch').innerText();
  // Moving a chat also changes the visible Mode and its session list.
  await button('Workspace menu').click();
  await page.getByRole('menuitem', { name: /Change this session/ }).click();
  await page.locator('.mode-name').filter({ hasText: 'ctf@1' }).click();
  await button('Apply to this chat').click();
  await page.locator('.app-shell[data-mode="ctf@1"] [data-task-detail]').waitFor();
  await page.reload();
  await page.locator('.app-shell[data-mode="ctf@1"] [data-task-detail]').waitFor();
  await button('Tasks').click();
  const taskMode = await page.locator('.mode-launch').innerText();
  assert.notEqual(taskMode, originalMode);
  await page.locator('[data-task-home]').waitFor();
  await page.getByRole('button', { name: /New competition/ }).click();
  await page.getByLabel('Task name').fill('Winter workshop');
  for (let step = 0; step < 2; step++) {
    assert.equal(await button('Create task').count(), 0);
    await button('Next').click();
  }
  await button('Create task').click();
  const detail = page.locator('[data-task-detail]');
  await detail.waitFor();
  const taskId = await detail.getAttribute('data-task-id');
  assert.ok(taskId && !taskId.startsWith('legacy:'));
  await button('Add session').click();
  await page.getByLabel('Session title').fill('Team notes');
  await button('Create session').click();
  await detail.getByRole('button', { name: 'Session · Team notes' }).waitFor();
  assert.equal(await detail.getAttribute('data-task-id'), taskId);
  await page.reload();
  await detail.waitFor();
  assert.equal(await detail.getAttribute('data-task-id'), taskId);
  await detail.getByRole('tab', { name: 'Settings' }).click();
  await detail.getByLabel('Task name').fill('Winter finals');
  await button('Save changes').click();
  await detail.locator('[data-task-back]').click();
  const group = page.locator('[data-task-home] article').filter({ hasText: 'Winter finals' });
  await group.waitFor();
  assert.equal(await group.locator('[data-task-session]').count(), 2);
  await page.getByRole('tab', { name: 'Other tasks' }).click();
  assert.equal(await group.count(), 0);
  await page.getByRole('tab', { name: 'Competitions' }).click();
  await group.waitFor();
  assert.equal(await page.locator('.mode-launch').innerText(), taskMode);

  const extra = path.join(root, 'second-workspace');
  await mkdir(extra);
  assert.equal(await page.getByLabel('Local folder').count(), 0);
  await button('Project options').click();
  await page.getByRole('menuitem', { name: 'Open by path' }).click();
  await page.getByLabel('Local folder').fill(extra);
  await button('Add workspace').click();
  await page.locator('.workspace-launch[aria-current]').filter({ hasText: 'second-workspace' }).waitFor();
  await button(root).click();
  await page
    .locator('.workspace-launch[aria-current]')
    .filter({ hasText: path.basename(root) })
    .waitFor();
  await button('Tasks').click();
  await page.locator('[data-task-home]').waitFor();
  await exerciseTaskSync({ browser, page, cli, taskId, send, seen });
  const loaded = (await Promise.all(pages)).filter((p) => p?.reply.ok);
  for (const { command, reply } of loaded) {
    assert.ok(command.modeRef);
    assert.ok(reply.result.every((row) => row.modeRef === command.modeRef));
    assert.ok(reply.result.length <= command.limit);
  }
  for (const ref of ['default@1', 'review@1', 'ctf@1'])
    assert.ok(
      loaded.some((p) => p.command.modeRef === ref && p.reply.result.length),
      ref,
    );
  assert.deepEqual(errors, []);
  console.log(
    'Web gateway passed: login, streaming, reload, cancellation, denied write, images and verified large download.',
  );
} finally {
  gate.resolve();
  provider.closeAllConnections();
  provider.close();
  await browser?.close();
  await cli('shutdown', 'web').catch(() => {});
  await promisify(execFile)(
    process.execPath,
    [entry, '-C', path.join(root, 'second-workspace'), 'shutdown'],
    { env, windowsHide: true, timeout: 12000 },
  ).catch(() => {});
  await cli('shutdown').catch(() => {});
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
