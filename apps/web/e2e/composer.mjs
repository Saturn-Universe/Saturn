import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

// Mount the production component against a deterministic queue, without a live provider.
const server = await createServer({
  plugins: [
    {
      name: 'composer-test',
      resolveId(id) {
        if (id === '/fixture.js') return id;
      },
      load(id) {
        if (id === '/fixture.js')
          return "export {createElement} from 'react';export {createRoot} from 'react-dom/client'";
      },
    },
  ],
  root: fileURLToPath(new URL('../', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, hmr: false },
});
await server.listen();
const browser = await chromium.launch({
  channel: process.env.SATURN_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
});
try {
  const page = await browser.newPage({ locale: 'en-US' });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.setDefaultTimeout(5000);
  let queue = { revision: 'empty', items: [], applied: false },
    conflict = false;
  await page.route('**/api/rpc', async (route) => {
    const { command } = route.request().postDataJSON();
    assert.equal(command.type, 'session.queue');
    if (command.replace) {
      assert.equal(command.replace.revision, queue.revision);
      queue = {
        revision: crypto.randomUUID(),
        items: conflict ? queue.items : command.replace.items,
        applied: !conflict,
      };
      conflict = false;
    }
    return route.fulfill({ json: { ok: true, result: queue } });
  });
  await page.route('**/composer-test.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<div id="app"></div>' }),
  );
  await page.goto(new URL('composer-test.html', server.resolvedUrls.local[0]).href);
  await page.evaluate(async () => {
    const { Composer } = await import('/src/composer.tsx');
    const { createElement } = await import('/fixture.js');
    const { createRoot } = await import('/fixture.js');
    await import('/src/styles.css');
    const root = createRoot(document.getElementById('app'));
    window.sent = [];
    window.render = (id, active = false, images = false, org = false) =>
      root.render(
        createElement(Composer, {
          draftKey: id,
          sessionId: id,
          workspaceRoot: 'demo',
          active,
          busy: false,
          canSubmit: true,
          org,
          images,
          model: 'test',
          efforts: ['high'],
          models: [{ value: 'test', label: 'Demo model' }],
          onModelChange: () => {},
          onSubmit: async (text) => {
            window.sent.push(text);
            return true;
          },
          onStop: () => window.render(id, false),
        }),
      );
    window.render('A');
  });
  const field = page.getByLabel('Message', { exact: true });
  const button = (name) => page.getByRole('button', { name, exact: true });
  await field.fill('First draft');
  await field.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('sample') });
  await page.getByText('notes.md', { exact: true }).waitFor();
  await page.evaluate(() => window.render('B'));
  await page.getByText('notes.md', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await field.inputValue(), '');
  await field.fill('Second draft');
  await page.evaluate(() => window.render('A'));
  await page.getByText('notes.md', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), 'First draft');
  await field.press('Enter');
  await page.waitForFunction(() => window.sent.length === 1);
  assert.deepEqual(await page.evaluate(() => window.sent), ['First draft\n\n[notes.md]\nsample']);
  await page.evaluate(() => window.render('B', true));
  await button('Queue message').click();
  await button('Edit').click();
  await page.getByLabel('Edit queued message').fill('Edited');
  await button('Save').click();
  await page.getByText('Edited', { exact: true }).waitFor();
  await button('Edit').click();
  await page.getByLabel('Edit queued message').fill('My unsaved edit');
  queue = { ...queue, revision: crypto.randomUUID(), items: [{ ...queue.items[0], text: 'Other window' }] };
  await button('Refresh').click();
  await page.getByText('Other window', { exact: true }).waitFor();
  assert.ok(await button('Save').isDisabled());
  assert.equal(await page.getByLabel('Edit queued message').inputValue(), 'My unsaved edit');
  await button('Cancel').click();
  conflict = true;
  await button('Remove').click();
  await page.getByRole('alert').waitFor();
  assert.equal(queue.items[0].text, 'Other window');
  await button('Remove').click();
  await button('Remove').waitFor({ state: 'hidden' });
  assert.equal(queue.items.length, 0);
  await field.fill('Next');
  await button('Queue message').click();
  await button('Edit').waitFor();
  await button('Stop').click();
  await button('Send next').click();
  await page.waitForFunction(() => window.sent.length === 2);
  assert.equal(queue.items.length, 0);
  assert.equal(await page.evaluate(() => window.sent.at(-1)), 'Next');
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'big.txt', mimeType: 'text/plain', buffer: Buffer.alloc(65537) });
  await page.getByText(/64 KiB total/).waitFor();
  await page.setViewportSize({ width: 390, height: 810 });
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
  await page.evaluate(() => window.render('photo', false, true));
  const drop = () =>
    page.locator('.composer').evaluate(async (form) => {
      const canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 24;
      const jpg = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg'));
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File([jpg], 'snapshot.jpg', { type: 'image/jpeg' }));
      form.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    });
  await page.locator('input[accept*="image/png"]').waitFor({ state: 'attached' });
  await drop();
  await button('Preview snapshot.jpg').click();
  await page.locator('dialog canvas[width="32"]').waitFor();
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.render('photo'));
  await page.getByText(/Choose a model with image input/).waitFor();
  assert.ok(await button('Send').isDisabled());
  await button('Remove snapshot.jpg').click();
  await page.evaluate(() => window.render('org', false, false, true));
  await drop();
  await page.getByText('Organization messages accept text files only.').waitFor();
  assert.equal(await page.locator('.file-chip').count(), 0);
  assert.deepEqual(errors, []);
  console.log('Composer passed');
} finally {
  await browser.close();
  await server.close();
}
