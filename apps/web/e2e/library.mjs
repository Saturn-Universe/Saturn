import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Run inside the signed-in, disposable real gateway fixture after the conversation has completed.
export async function exerciseLibrary(page) {
  const button = (name) => page.getByRole('button', { name, exact: true });
  const tab = (name) => page.getByRole('tab', { name, exact: true });
  const name = 'Weekly review';
  const row = page.locator('.library-row').filter({ hasText: name });
  const open = async (label) => {
    await button('Actions for ' + name).click();
    await page.getByRole('menuitem', { name: label, exact: true }).click();
  };
  await button('Actions for Hello from Saturn').click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await button('Generate title').click();
  await page.waitForFunction(
    () => document.querySelector('.library-form input')?.value === 'Approval handled complete.',
  );
  await page.getByLabel('Session title').fill(name);
  await button('Save').click();
  await row.waitFor();
  const search = page.getByRole('searchbox');
  await search.focus();
  assert.ok(
    await search.evaluate((el) => {
      const css = getComputedStyle(el);
      return parseFloat(css.outlineOffset) + parseFloat(css.outlineWidth) <= 0;
    }),
  );
  await search.fill('not-an-existing-session');
  await row.waitFor({ state: 'hidden' });
  await search.fill('weekly');
  await row.waitFor();
  await search.fill('');
  const pending = page.waitForEvent('download');
  await open('Export Markdown');
  const file = await pending;
  assert.equal(file.suggestedFilename(), name + '.md');
  assert.match(await readFile(await file.path(), 'utf8'), /Streaming from loopback complete/);
  await open('Pin');
  await page.locator('.library-project-items').getByText(name).waitFor();
  await open('Archive');
  await row.waitFor({ state: 'hidden' });
  await tab('Archive').click();
  await open('Restore');
  await row.waitFor({ state: 'hidden' });
  await tab('Chats').click();
  await open('Move to trash');
  await row.waitFor({ state: 'hidden' });
  await page.reload();
  await tab('Trash').click();
  await open('Restore');
  await row.waitFor({ state: 'hidden' });
  await tab('Chats').click();
  await row.locator('.navigation-item').click();
  await page.getByText('Streaming from loopback complete.', { exact: true }).first().waitFor();
  const field = page.locator('.composer textarea');
  await field.fill('Draft one');
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'summary.md', mimeType: 'text/markdown', buffer: Buffer.from('test') });
  await page.getByText('summary.md', { exact: true }).waitFor();
  await button('New session').click();
  await page
    .locator('.toolbar-title')
    .getByText('New session', { exact: true })
    .or(page.locator('.toolbar-title').filter({ hasText: 'New session' }))
    .waitFor();
  assert.equal(await field.inputValue(), '');
  assert.equal(await page.getByText('summary.md', { exact: true }).count(), 0);
  await row.locator('.navigation-item').click();
  assert.equal(await field.inputValue(), 'Draft one');
  await page.getByText('summary.md', { exact: true }).waitFor();
  console.log('Library passed: rename, search, export, group, archive, trash, restore and draft isolation.');
}
