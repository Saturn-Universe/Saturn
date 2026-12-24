import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { afterEach, expect, it, vi } from 'vitest';
import { runProviderCommand } from './provider.js';
import { confirmProvider, pickModels, serviceHome, PreviousStep, inputStep } from './provider-terminal.js';
import type { HostStatusSnapshot } from '@saturn-universe/protocol';
import { inspectUserConfig } from './user-config.js';
import { renderConfigSummary } from './renderer.js';
import { cliDisplay, formatDetails, formatHelp } from './cli-display.js';
import { topicHelp } from './cli-help.js';
import { stringDisplayWidth, stripAnsi } from './terminal-text.js';

function terminal(columns = 80) {
  vi.stubEnv('TERM', 'xterm-256color');
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(value: boolean) {
      this.isRaw = value;
      return this;
    },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns });
  let text = '';
  output.on('data', (chunk) => {
    text += String(chunk);
  });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin);
  vi.spyOn(process, 'stdout', 'get').mockReturnValue(output as unknown as typeof process.stdout);
  const key = (name: string, char = '') => input.emit('keypress', char, { name });
  return {
    input,
    output,
    key,
    text: () => stripAnsi(text),
    wait: async (label: string) => {
      await vi.waitFor(() => expect(stripAnsi(text)).toContain(label), { interval: 8, timeout: 5000 });
      text = '';
    },
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
it('uses arrow selection, starts at No every time and restores input after cancellation', async () => {
  const { input, output, key, text } = terminal(40);
  for (const [keys, expected] of [
    [['return'], false],
    [['right', 'escape'], false],
    [['right', 'left', 'return'], false],
    [['right', 'return'], true],
  ] as const) {
    const answer = confirmProvider('删除服务', '确认删除 demo 及其 2 个模型？', [
      '此密钥仍用于其他服务，不会被删除。',
    ]);
    for (const name of keys) key(name);
    expect(await answer).toBe(expected);
    expect(input.isRaw).toBe(false);
    expect(input.listenerCount('keypress')).toBe(0);
    expect(output.listenerCount('resize')).toBe(0);
  }
  expect(text()).toContain('[ No ]');
  expect(text()).toContain('[ Yes ]');
});
it('keeps actions visible and does not echo typed credentials', async () => {
  const { key, text } = terminal(40);
  const task = serviceHome([{ label: '示例', count: 2 }], 0, '');
  key('e', 'e');
  expect(await task).toEqual({ action: 'edit', index: 0 });
  expect(text()).toContain('编辑服务');
  expect(text()).toContain('添加服务');
  const secret = inputStep({ title: '添加服务' }, 'API 密钥', '', true);
  for (const c of 'fixture-key') key(c, c);
  key('return');
  expect(await secret).toBe('fixture-key');
  expect(text()).not.toContain('fixture-key');
  expect(text()).toContain('•••');
});
it('retains check order across search and resizing and never saves a cleared edit', async () => {
  const { key, output, text } = terminal(40);
  const models = ['one', 'two', 'three'].map((value) => ({ value, label: value, hint: '' }));
  const selection = pickModels(models, ['two']);
  key('down');
  key('space', ' ');
  key('return');
  expect(text()).toContain('请至少勾选');
  key('t', 't');
  key('h', 'h');
  key('space', ' ');
  key('escape');
  output.columns = 80;
  output.emit('resize');
  key('space', ' ');
  key('down');
  key('return');
  expect(await selection).toEqual(['three', 'one']);
  expect(text()).not.toContain('默认模型');
  const cancel = pickModels(models);
  key('escape');
  await expect(cancel).rejects.toBeInstanceOf(PreviousStep);
});
it('edits in place, keeps the previous default and confirms only the selected service', async () => {
  const root = await mkdtemp(join(tmpdir(), 'saturn-menu-'));
  const file = join(root, 'config.toml');
  try {
    await writeFile(
      file,
      [
        'version=1',
        'default_profile="first/b"',
        ...['first', 'second'].flatMap((id) => [
          '[providers.' + id + ']',
          'base_url="http://localhost:1234/v1"',
          'protocol="openai-chat"',
          'credential_ref="none"',
          'models=["a","b"]',
        ]),
      ].join('\n'),
    );
    const { input, key, wait } = terminal();
    const task = runProviderCommand([], { root, env: { SATURN_HOME: root } });
    await wait('管理 AI 服务');
    key('e', 'e');
    await wait('服务名称');
    key('x', 'x');
    key('return');
    await wait('接口地址');
    key('return');
    await wait('选择协议');
    key('return');
    await wait('无需密钥');
    key('return');
    await wait('已保存 firstx');
    const before = await readFile(file, 'utf8');
    expect(parse(before)).toMatchObject({
      default_profile: 'firstx/b',
      providers: { firstx: { models: ['a', 'b'] } },
    });
    key('delete');
    await wait('确认删除 firstx');
    key('return');
    await wait('管理 AI 服务');
    expect(await readFile(file, 'utf8')).toBe(before);
    key('down');
    key('delete');
    await wait('确认删除 second');
    key('right');
    key('return');
    await wait('已删除服务 second');
    key('escape');
    await task;
    expect(input.isRaw).toBe(false);
    const saved = await readFile(file, 'utf8');
    expect(Object.keys(parse(saved).providers as object)).toEqual(['firstx']);
    const direct = runProviderCommand(['remove', 'firstx'], { root, env: { SATURN_HOME: root } });
    await wait('确认删除 firstx');
    key('return');
    await direct;
    expect(await readFile(file, 'utf8')).toBe(saved);
    expect(input.isRaw).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it('explains shared credentials and the replacement model only when affected', async () => {
  const root = await mkdtemp(join(tmpdir(), 'saturn-confirm-'));
  const file = join(root, 'config.toml');
  try {
    await writeFile(
      file,
      [
        'version=1',
        'default_profile="first/a"',
        ...['first', 'second'].flatMap((id) => [
          '[providers.' + id + ']',
          'base_url="https://example.org/v1"',
          'protocol="openai-chat"',
          'credential_ref="env:SATURN_PROVIDER_FIRST_API_KEY"',
          'models=["a"]',
        ]),
      ].join('\n'),
    );
    const { key, wait, text } = terminal();
    const task = runProviderCommand(['remove', 'first'], {
      root,
      env: { SATURN_HOME: root, SATURN_PROVIDER_FIRST_API_KEY: 'fixture-value' },
    });
    await vi.waitFor(() => expect(text()).toContain('此密钥仍用于其他服务，不会被删除。'), { timeout: 5000 });
    expect(text()).not.toContain('fixture-value');
    await wait('默认模型将切换为 second/a');
    key('right');
    key('return');
    await task;
    expect(parse(await readFile(file, 'utf8'))).toMatchObject({
      default_profile: 'second/a',
      providers: { second: { credential_ref: 'env:SATURN_PROVIDER_FIRST_API_KEY' } },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it('does not confirm deletion when resizing hides the impact', async () => {
  const { output, key, text } = terminal();
  const answer = confirmProvider('删除服务', '确认删除示例服务及其全部模型？', [
    '该密钥仍用于其他服务，不会被删除。',
    '删除后将不再有默认模型。',
  ]);
  key('right');
  output.columns = 24;
  output.rows = 6;
  output.emit('resize');
  expect(text()).toContain('请扩大');
  key('return');
  output.rows = 24;
  output.emit('resize');
  key('return');
  expect(await answer).toBe(false);
});

it('keeps help and status summaries within 40 columns without color', async () => {
  terminal(40);
  const ui = cliDisplay(true, 40, { NO_COLOR: '1' });
  const root = join(tmpdir(), 'saturn-display');
  const inspection = await inspectUserConfig(root, { SATURN_HOME: root });
  const status = {
    profiles: [{ name: 'demo/flash', ready: true }],
    defaultProfile: 'demo/flash',
    availableModes: Array.from({ length: 14 }, (_, i) => ({ ref: 'mode-' + i + '@1' })),
  } as unknown as HostStatusSnapshot;
  const summary = renderConfigSummary(
    {
      ...inspection,
      files: { ...inspection.files, userConfig: { path: join(root, 'config.toml'), exists: true } },
    },
    status,
    true,
    undefined,
    ui,
  );
  expect(summary).toContain('配置检查  ✓ 通过');
  expect(summary).toContain('14 个');
  expect(summary).toContain('saturn mode list');
  expect(summary).not.toContain('mode-13');
  for (const output of [
    summary,
    formatHelp(topicHelp('provider', 'add'), ui),
    formatHelp(topicHelp('provider'), ui),
    formatDetails(
      '模型',
      [{ name: '中英混排'.repeat(6), status: 'ok', meta: 'demo/flash', detail: 'x\x1b[2Jy' }],
      '',
      ui,
    ),
  ]) {
    expect(output).not.toContain('\x1b');
    for (const line of output.split('\n')) expect(stringDisplayWidth(line), line).toBeLessThan(40);
  }
});
