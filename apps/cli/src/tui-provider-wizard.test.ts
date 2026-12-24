import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTerminalPainter, stripAnsi } from './terminal-text.js';
import {
  createProviderWizardSession,
  renderProviderWizardOverlay,
  type ProviderWizardDeps,
  type ProviderWizardResult,
} from './tui-provider-wizard.js';
import { addPresets } from './provider.js';
import { saveProviderLogin } from './auth-config.js';
import { CliError } from './cli-diagnostics.js';
import { handleSlashCommand, SLASH_COMMAND_HINTS, type ReplHooks, type ReplState } from './slash-commands.js';
import { hostStatusFixture } from '../test-fixtures/host-status.js';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function makePresetStatuses() {
  return addPresets.map((preset) => ({
    preset,
    configured: preset.id === 'openai',
    ...(preset.id === 'deepseek'
      ? { envKey: 'DEEPSEEK_API_KEY', envValue: 'sk-fixture-credential-keep-private' }
      : {}),
  }));
}

function key(name: string, extra: Partial<{ ctrl: boolean; meta: boolean }> = {}) {
  return { name, ...extra };
}

function typeText(controller: ReturnType<typeof createProviderWizardSession>, text: string) {
  for (const ch of text) controller.handleKey(ch, { name: ch });
}

async function reachDiscovery(controller: ReturnType<typeof createProviderWizardSession>) {
  await flush();
  typeText(controller, 'openrouter');
  controller.handleKey('\r', key('return'));
  controller.handlePaste('sk-fixture-credential-keep-private');
  controller.handleKey('\r', key('return'));
}

const fixtureModel = { id: 'test-model' };
const fixtureDiscovery = {
  protocol: 'openai-responses',
  discovered: [fixtureModel],
  candidates: [fixtureModel],
} as const;

describe('TUI provider wizard', () => {
  it('preselects existing models including unlisted ones and confirms removal of the default', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'saturn-existing-'));
    try {
      await writeFile(
        path.join(home, 'config.toml'),
        [
          'version=1',
          'default_profile="openrouter/existing"',
          '[providers.openrouter]',
          'base_url="https://openrouter.ai/api/v1"',
          'protocol="openai-chat"',
          'credential_ref="env:OPENROUTER_API_KEY"',
          'models=["existing"]',
        ].join('\n'),
      );
      const saveLogin = vi.fn().mockResolvedValue([]);
      const controller = createProviderWizardSession(
        {
          workdir: home,
          env: { SATURN_HOME: home },
          inspectPresets: async () => makePresetStatuses().map((p) => ({ ...p, configured: true })),
          discoverModels: async () => fixtureDiscovery,
          saveLogin,
        },
        () => {},
        () => {},
      );
      await reachDiscovery(controller);
      await vi.waitFor(() => expect(controller.view().step).toBe('model-select'));
      expect([...controller.view().checkedModels]).toEqual(['existing']);
      controller.handleKey(' ', key('space'));
      controller.handleKey(undefined, key('down'));
      controller.handleKey(' ', key('space'));
      controller.handleKey('\r', key('return'));
      expect(controller.view().step).toBe('model-confirm');
      controller.handleKey('\r', key('return'));
      expect(saveLogin).not.toHaveBeenCalled();
      controller.handleKey('\r', key('return'));
      controller.handleKey(undefined, key('right'));
      controller.handleKey('\r', key('return'));
      await vi.waitFor(() =>
        expect(saveLogin).toHaveBeenCalledWith(
          expect.objectContaining({ models: ['test-model'], preserveDefault: true }),
          expect.anything(),
          home,
        ),
      );
      controller.cancel();

      saveLogin.mockClear();
      const manual = createProviderWizardSession(
        {
          workdir: home,
          env: { SATURN_HOME: home },
          inspectPresets: async () => makePresetStatuses().map((p) => ({ ...p, configured: true })),
          discoverModels: async () => {
            throw new Error('offline');
          },
          saveLogin,
        },
        () => {},
        () => {},
      );
      await reachDiscovery(manual);
      await vi.waitFor(() => expect(manual.view().step).toBe('probe-fallback'));
      manual.handleKey(undefined, key('down'));
      manual.handleKey('\r', key('return'));
      expect(manual.view().manualModel).toBe('existing');
      manual.handleKey(undefined, key('u', { ctrl: true }));
      manual.handlePaste('a，b');
      manual.handleKey('\r', key('return'));
      expect(manual.view().step).toBe('model-confirm');
      manual.handleKey(undefined, key('escape'));
      expect(manual.view().step).toBe('model-manual');
      expect(saveLogin).not.toHaveBeenCalled();
      manual.cancel();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('filters GLM presets and adds the domestic Coding Plan first without a catalog', async () => {
    const saveLogin = vi.fn().mockResolvedValue([]);
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', request);
    try {
      const controller = createProviderWizardSession(
        {
          workdir: process.cwd(),
          inspectPresets: async () => makePresetStatuses(),
          saveLogin,
        },
        () => {},
        () => {},
      );
      await flush();
      typeText(controller, 'glm');
      controller.handleKey('\r', key('return'));
      controller.handlePaste('sk-fixture-credential-keep-private');
      controller.handleKey('\r', key('return'));
      await flush();
      expect(controller.view().step).toBe('model-select');
      expect(request).toHaveBeenCalledOnce();
      controller.handleKey('\r', key('return'));
      await flush();
      expect(saveLogin.mock.calls[0]?.[0]).toMatchObject({
        providerId: 'zhipu-coding',
        baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
        models: ['glm-5.4'],
        protocol: 'openai-chat',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('closes on Escape during preset reads and aborts them', async () => {
    const read = deferred<ReturnType<typeof makePresetStatuses>>();
    const inspectPresets = vi.fn<NonNullable<ProviderWizardDeps['inspectPresets']>>(() => read.promise);
    const onChange = vi.fn();
    const onResolve = vi.fn();
    const controller = createProviderWizardSession(
      { workdir: process.cwd(), inspectPresets },
      onChange,
      onResolve,
    );

    controller.handleKey(undefined, key('escape'));
    expect(onResolve).toHaveBeenCalledExactlyOnceWith({ saved: false });
    expect(inspectPresets.mock.calls[0]?.[2]?.aborted).toBe(true);
    read.resolve(makePresetStatuses());
    await flush();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('closes on Escape during discovery and ignores a late result', async () => {
    const probe = deferred<typeof fixtureDiscovery>();
    const discoverModels = vi.fn<NonNullable<ProviderWizardDeps['discoverModels']>>(() => probe.promise);
    const saveLogin = vi.fn();
    const onChange = vi.fn();
    const onResolve = vi.fn();
    const controller = createProviderWizardSession(
      { workdir: process.cwd(), inspectPresets: async () => makePresetStatuses(), discoverModels, saveLogin },
      onChange,
      onResolve,
    );
    await reachDiscovery(controller);
    expect(controller.view().step).toBe('probing');
    onChange.mockClear();

    controller.handleKey(undefined, key('escape'));
    expect(discoverModels.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    expect(onResolve).toHaveBeenCalledExactlyOnceWith({ saved: false });
    expect(controller.view().apiKeyLength).toBe(0);
    probe.resolve(fixtureDiscovery);
    await flush();
    expect(saveLogin).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'])(
    'closes on Escape during a pending save and reports %s later',
    async (outcome) => {
      const save = deferred<void>();
      const saveLogin = vi.fn(() => save.promise);
      const onSavedReload = vi.fn().mockResolvedValue(undefined);
      const onBackgroundResult = vi.fn();
      const onChange = vi.fn();
      const onResolve = vi.fn();
      const controller = createProviderWizardSession(
        {
          workdir: process.cwd(),
          inspectPresets: async () => makePresetStatuses(),
          discoverModels: async () => fixtureDiscovery,
          saveLogin,
          onSavedReload,
          onBackgroundResult,
        },
        onChange,
        onResolve,
      );
      await reachDiscovery(controller);
      await flush();
      controller.handleKey('\r', key('return'));
      expect(controller.view().step).toBe('saving');
      expect(saveLogin).toHaveBeenCalledOnce();
      onChange.mockClear();

      controller.handleKey(undefined, key('escape'));
      expect(onResolve).toHaveBeenCalledExactlyOnceWith({ saved: false, pending: true });
      expect(controller.view().apiKeyLength).toBe(0);
      expect(onBackgroundResult).not.toHaveBeenCalled();
      expect(onSavedReload).not.toHaveBeenCalled();

      if (outcome === 'failure') {
        save.reject(new Error('write denied'));
        await flush();
        expect(onBackgroundResult).toHaveBeenCalledExactlyOnceWith({
          saved: false,
          saveError: 'write denied',
        });
        expect(onSavedReload).not.toHaveBeenCalled();
      } else {
        save.resolve();
        await flush();
        expect(onSavedReload).toHaveBeenCalledExactlyOnceWith({
          provider: 'openrouter',
          defaultModel: fixtureModel.id,
          defaultProfile: `openrouter/${fixtureModel.id}`,
        });
        expect(onBackgroundResult).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ saved: true, reloadState: 'active' }),
        );
      }
      expect(onResolve).toHaveBeenCalledOnce();
      expect(onChange).not.toHaveBeenCalled();
    },
  );

  it.each(['success', 'failure'])(
    'closes on Escape during a pending reload and reports %s later',
    async (outcome) => {
      const reload = deferred<void>();
      const onSavedReload = vi.fn(() => reload.promise);
      const onBackgroundResult = vi.fn();
      const onChange = vi.fn();
      const onResolve = vi.fn();
      const controller = createProviderWizardSession(
        {
          workdir: process.cwd(),
          inspectPresets: async () => makePresetStatuses(),
          discoverModels: async () => fixtureDiscovery,
          saveLogin: vi.fn().mockResolvedValue(undefined),
          onSavedReload,
          onBackgroundResult,
        },
        onChange,
        onResolve,
      );
      await reachDiscovery(controller);
      await flush();
      controller.handleKey('\r', key('return'));
      await flush();
      expect(controller.view().savedSummary?.reloadState).toBe('reloading');
      onChange.mockClear();

      controller.handleKey(undefined, key('escape'));
      expect(onResolve).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ saved: true, pending: true }),
      );
      expect(onBackgroundResult).not.toHaveBeenCalled();

      if (outcome === 'failure') reload.reject(new Error('host unavailable'));
      else reload.resolve();
      await flush();
      expect(onBackgroundResult).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          saved: true,
          reloadState: outcome === 'success' ? 'active' : 'failed',
        }),
      );
      expect(onResolve).toHaveBeenCalledOnce();
      expect(onChange).not.toHaveBeenCalled();
    },
  );

  it('drops optional metadata reads on Escape and still saves the accepted model', async () => {
    const enrichModels = vi.fn<NonNullable<ProviderWizardDeps['enrichModels']>>(
      (_url, _models, _fetch, signal) =>
        new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
    );
    const saveLogin = vi.fn().mockResolvedValue(undefined);
    const onResolve = vi.fn();
    const onBackgroundResult = vi.fn();
    const controller = createProviderWizardSession(
      {
        workdir: process.cwd(),
        inspectPresets: async () => makePresetStatuses(),
        discoverModels: async () => ({ protocol: 'openai-chat', discovered: [], candidates: [] }),
        enrichModels,
        saveLogin,
        onBackgroundResult,
      },
      () => {},
      onResolve,
    );
    await reachDiscovery(controller);
    await flush();
    controller.handleKey(undefined, key('down'));
    controller.handleKey('\r', key('return'));
    controller.handlePaste(fixtureModel.id);
    controller.handleKey('\r', key('return'));
    expect(enrichModels).toHaveBeenCalledOnce();
    expect(saveLogin).not.toHaveBeenCalled();

    controller.handleKey(undefined, key('escape'));
    expect(onResolve).toHaveBeenCalledExactlyOnceWith({ saved: false, pending: true });
    expect(enrichModels.mock.calls[0]?.[3]?.aborted).toBe(true);
    await flush();
    expect(saveLogin).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ models: [fixtureModel.id], defaultModel: fixtureModel.id }),
      expect.any(Object),
      process.cwd(),
    );
    expect(onBackgroundResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ saved: true }));
  });

  it('aborts a connection test on Escape and keeps the saved result', async () => {
    const test = deferred<void>();
    const runModelTest = vi.fn<NonNullable<ProviderWizardDeps['runModelTest']>>(() => test.promise);
    const onResolve = vi.fn();
    const onChange = vi.fn();
    const controller = createProviderWizardSession(
      {
        workdir: process.cwd(),
        inspectPresets: async () => makePresetStatuses(),
        discoverModels: async () => fixtureDiscovery,
        saveLogin: vi.fn().mockResolvedValue(undefined),
        resolveEndpoint: async () => ({
          baseUrl: 'https://openrouter.ai/api/v1',
          key: 'sk-fixture-credential-keep-private',
          model: fixtureModel.id,
          limits: { reasoningModel: true, maxOutputTokens: 8192 },
          protocol: 'openai-responses',
        }),
        runModelTest,
      },
      onChange,
      onResolve,
    );
    await reachDiscovery(controller);
    await flush();
    controller.handleKey('\r', key('return'));
    await flush();
    controller.handleKey(undefined, key('left'));
    controller.handleKey('\r', key('return'));
    await flush();
    onChange.mockClear();

    controller.handleKey(undefined, key('escape'));
    expect(runModelTest.mock.calls[0]?.[4]?.aborted).toBe(true);
    expect(onResolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ saved: true }));
    test.resolve();
    await flush();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('offers an explicit blank-key skip for a custom loopback endpoint', async () => {
    const model = { id: 'llama3' };
    const discoverModels = vi
      .fn()
      .mockResolvedValue({ protocol: 'openai-chat', discovered: [model], candidates: [model] });
    const saveLogin = vi.fn().mockResolvedValue(undefined);
    const controller = createProviderWizardSession(
      {
        workdir: process.cwd(),
        inspectPresets: async () => makePresetStatuses(),
        suggestName: async () => ({ suggestion: 'ollama', used: new Set() }),
        discoverModels,
        saveLogin,
      },
      () => {},
      () => {},
    );
    await flush();
    typeText(controller, 'custom');
    controller.handleKey('\r', key('return'));
    controller.handleKey('\r', key('return'));
    controller.handlePaste('http://127.0.0.1:11434/v1');
    controller.handleKey('\r', key('return'));
    await flush();
    controller.handleKey('\r', key('return'));
    expect(controller.view()).toMatchObject({ step: 'api-key', apiKeyLength: 0 });
    expect(
      renderProviderWizardOverlay(controller.view(), 80, 20, 0, createTerminalPainter(false)).join('\n'),
    ).toContain('按 Enter 跳过');
    controller.handleKey('\r', key('return'));
    await flush();
    expect(discoverModels).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: '', baseUrl: 'http://127.0.0.1:11434/v1' }),
    );
    controller.handleKey('\r', key('return'));
    await flush();
    expect(saveLogin).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'ollama', apiKey: '', credentialRef: 'none' }),
      expect.any(Object),
      process.cwd(),
    );
  });

  it('drops a borrowed credential when returning from model discovery to manual input', async () => {
    const model = { id: 'demo' };
    const discoverModels = vi
      .fn()
      .mockResolvedValue({ protocol: 'openai-chat', discovered: [model], candidates: [model] });
    const saveLogin = vi.fn();
    const controller = createProviderWizardSession(
      {
        workdir: process.cwd(),
        inspectPresets: async () => makePresetStatuses(),
        discoverModels,
        saveLogin,
      },
      () => {},
      () => {},
    );
    await flush();
    typeText(controller, 'deepseek');
    controller.handleKey('\r', key('return'));
    controller.handleKey('\r', key('return'));
    await flush();
    expect(controller.view()).toMatchObject({ step: 'model-select', credentialRef: 'env:DEEPSEEK_API_KEY' });
    controller.handleKey(undefined, key('escape'));
    expect(controller.view()).toMatchObject({ step: 'api-key', apiKeyLength: 0 });
    expect(controller.view().credentialRef).toBeUndefined();
    controller.handleKey('\r', key('return'));
    expect(controller.view().error).toContain('有效的 API Key');
    expect(discoverModels).toHaveBeenCalledOnce();
    expect(saveLogin).not.toHaveBeenCalled();
  });
  it('includes Anthropic and Gemini and completes preset multi-select and a connection test', async () => {
    const presetIds = addPresets.map((p) => p.id);
    expect(presetIds).toContain('anthropic');
    expect(presetIds).toContain('google');

    const saveLogin = vi.fn().mockResolvedValue(undefined);
    const onSavedReload = vi.fn().mockResolvedValue(undefined);
    const runModelTest = vi.fn().mockResolvedValue(undefined);
    const resolveEndpoint = vi.fn().mockResolvedValue({
      baseUrl: 'https://openrouter.ai/api/v1',
      key: 'sk-fixture-credential-keep-private',
      model: 'anthropic/claude-sonnet-4',
      limits: { reasoningModel: true, maxOutputTokens: 8192 },
      protocol: 'openai-responses' as const,
    });
    const discoverModels = vi.fn().mockResolvedValue({
      protocol: 'openai-responses' as const,
      discovered: [
        {
          id: 'anthropic/claude-3.7-sonnet',
          contextWindow: 200_000,
          reasoningModel: true,
          pricing: { inputPerMillion: 3, outputPerMillion: 15 },
          priceSource: 'models.dev' as const,
        },
        {
          id: 'anthropic/claude-sonnet-4',
          contextWindow: 200_000,
          reasoningModel: true,
          referencePricing: { source: 'anthropic', pricing: { inputPerMillion: 3, outputPerMillion: 15 } },
        },
        {
          id: 'openai/gpt-4o-mini',
          contextWindow: 128_000,
        },
      ],
      candidates: [
        {
          id: 'anthropic/claude-3.7-sonnet',
          contextWindow: 200_000,
          reasoningModel: true,
          pricing: { inputPerMillion: 3, outputPerMillion: 15 },
          priceSource: 'models.dev' as const,
        },
        {
          id: 'anthropic/claude-sonnet-4',
          contextWindow: 200_000,
          reasoningModel: true,
          referencePricing: { source: 'anthropic', pricing: { inputPerMillion: 3, outputPerMillion: 15 } },
        },
        {
          id: 'openai/gpt-4o-mini',
          contextWindow: 128_000,
        },
      ],
    });

    let resolved: ProviderWizardResult | undefined;
    const deps: ProviderWizardDeps = {
      workdir: process.cwd(),
      inspectPresets: vi.fn().mockResolvedValue(makePresetStatuses()),
      discoverModels,
      saveLogin,
      onSavedReload,
      resolveEndpoint,
      runModelTest,
      now: vi.fn().mockReturnValueOnce(1000).mockReturnValueOnce(1420),
    };
    const controller = createProviderWizardSession(
      deps,
      () => {},
      (res) => {
        resolved = res;
      },
    );
    const painter = createTerminalPainter(false);
    await flush();

    // Step 1: shows configured & ENV badges
    const step1 = stripAnsi(renderProviderWizardOverlay(controller.view(), 80, 20, 0, painter).join('\n'));
    expect(step1).toContain('OpenAI');
    expect(step1).toContain('● 已配置');
    expect(step1).toContain('ENV 就绪');

    // Filter and pick OpenRouter
    typeText(controller, 'openrouter');
    controller.handleKey('\r', key('return'));
    expect(controller.view().step).toBe('api-key');

    // Paste API key with whitespace, verify masked output never leaks secret
    const secret = 'sk-fixture-credential-keep-private';
    controller.handlePaste(`  ${secret}\n`);
    const keyView = stripAnsi(renderProviderWizardOverlay(controller.view(), 80, 20, 0, painter).join('\n'));
    expect(keyView).not.toContain(secret);
    expect(keyView).toContain(`(${secret.length} 字符)`);
    expect(keyView).toContain('已自动清理首尾空白');

    // Submit key -> probes -> lands on model-select
    controller.handleKey('\r', key('return'));
    await flush();
    expect(controller.view().step).toBe('model-select');

    // Search "sonnet", space-toggle 2 models, verify OpenCode-style footer
    typeText(controller, 'sonnet');
    controller.handleKey(' ', { name: 'space' });
    controller.handleKey(undefined, key('down'));
    controller.handleKey(' ', { name: 'space' });
    const modelView = stripAnsi(
      renderProviderWizardOverlay(controller.view(), 80, 20, 0, painter).join('\n'),
    );
    expect(modelView).toContain('Space 勾选  Enter 保存');
    expect(modelView).toContain('已选 2 个');
    expect(modelView).toContain('上游参考价 $3/$15 · models.dev/anthropic');

    // Focus on the second row must not change the first checked fallback.
    controller.handleKey('\r', key('return'));
    await flush();
    expect(saveLogin).toHaveBeenCalledTimes(1);
    expect(saveLogin.mock.calls[0]?.[0]).toMatchObject({
      providerId: 'openrouter',
      models: ['anthropic/claude-3.7-sonnet', 'anthropic/claude-sonnet-4'],
      preserveDefault: true,
      defaultModel: 'anthropic/claude-3.7-sonnet',
    });
    expect(onSavedReload).toHaveBeenCalledWith({
      provider: 'openrouter',
      defaultModel: 'anthropic/claude-3.7-sonnet',
      defaultProfile: 'openrouter/anthropic/claude-3.7-sonnet',
    });

    // Completion step defaults focus to [ 完成 ]
    expect(controller.view().step).toBe('done');
    expect(controller.view().doneFocus).toBe('finish');
    expect(controller.view().apiKeyLength).toBe(0);

    // Switch left to [ 测试连接 ] and trigger test
    controller.handleKey(undefined, key('left'));
    expect(controller.view().doneFocus).toBe('test');
    controller.handleKey('\r', key('return'));
    await flush();
    expect(runModelTest).toHaveBeenCalledWith(
      'https://openrouter.ai/api/v1',
      secret,
      'anthropic/claude-sonnet-4',
      'openai-responses',
      expect.any(AbortSignal),
      { reasoningModel: true, maxOutputTokens: 8192 },
    );
    const doneView = stripAnsi(renderProviderWizardOverlay(controller.view(), 80, 20, 0, painter).join('\n'));
    expect(doneView).toContain('模型连接测试通过 · 420ms');
    expect(doneView).toContain('[ 重新测试 ]');
    expect(controller.view().doneFocus).toBe('finish');

    // Press Enter on [ 完成 ] to close
    controller.handleKey('\r', key('return'));
    expect(resolved).toMatchObject({
      saved: true,
      provider: 'openrouter',
      defaultModel: 'anthropic/claude-3.7-sonnet',
      defaultProfile: 'openrouter/anthropic/claude-3.7-sonnet',
    });
  });

  it('saves around a workspace credential override and retries without saving again', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'saturn-provider-reload-'));
    try {
      const secret = 'fixture-key-' + 'k'.repeat(630);
      await writeFile(path.join(home, '.env'), 'SATURN_PROVIDER_OPENROUTER_API_KEY=workspace-key\n');
      const saveLogin = vi.fn(saveProviderLogin);
      const onSavedReload = vi
        .fn()
        .mockRejectedValueOnce(new CliError('INVALID_CONFIG', 'reload-diagnostic'))
        .mockResolvedValueOnce('deferred')
        .mockResolvedValueOnce(undefined);
      const model = { id: 'test-model' };
      const onResolve = vi.fn();
      const controller = createProviderWizardSession(
        {
          workdir: home,
          env: { SATURN_HOME: home },
          inspectPresets: async () => makePresetStatuses(),
          discoverModels: async () => ({
            protocol: 'openai-chat',
            discovered: [model],
            candidates: [model],
          }),
          saveLogin,
          onSavedReload,
        },
        () => {},
        onResolve,
      );
      await flush();
      typeText(controller, 'openrouter');
      controller.handleKey('\r', key('return'));
      controller.handlePaste(secret + '\n');
      expect(controller.view().apiKeyLength).toBe(secret.length);
      controller.handleKey('\r', key('return'));
      await flush();
      controller.handleKey('\r', key('return'));
      await expect.poll(() => controller.view().savedSummary?.reloadState).toBe('failed');
      expect(controller.view()).toMatchObject({ step: 'done', doneFocus: 'finish', apiKeyLength: 0 });
      expect(
        renderProviderWizardOverlay(controller.view(), 90, 16, 0, createTerminalPainter(false)).join('\n'),
      ).toContain('INVALID_CONFIG diagnosticId=reload-diagnostic');
      expect(saveLogin).toHaveBeenCalledTimes(1);
      expect(await readFile(path.join(home, 'credentials.env'), 'utf8')).toContain(
        `SATURN_PROVIDER_OPENROUTER_LOCAL_1_API_KEY=${secret}`,
      );
      const config = await readFile(path.join(home, 'config.toml'), 'utf8');
      expect(config).toContain('openrouter/test-model');
      expect(config).toContain('env:SATURN_PROVIDER_OPENROUTER_LOCAL_1_API_KEY');
      expect(config).not.toContain(secret);
      controller.handleKey(undefined, key('left'));
      controller.handleKey('\r', key('return'));
      await expect.poll(() => controller.view().savedSummary?.reloadState).toBe('deferred');
      expect(controller.view()).toMatchObject({ doneFocus: 'reload' });
      expect(controller.view().reloadError).toBeUndefined();
      controller.handleKey('\r', key('return'));
      await expect.poll(() => controller.view().savedSummary?.reloadState).toBe('active');
      expect(saveLogin).toHaveBeenCalledTimes(1);
      expect(onSavedReload).toHaveBeenCalledTimes(3);
      controller.cancel();
      expect(onResolve).toHaveBeenCalledWith(expect.objectContaining({ saved: true, reloadState: 'active' }));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('handles custom endpoint validation, fallback manual model entry, and auth failure recovery without saving on cancel', async () => {
    const saveLogin = vi.fn().mockResolvedValue(undefined);
    const discoverModels = vi
      .fn()
      .mockResolvedValueOnce({
        protocol: 'openai-chat' as const,
        discovered: [],
        candidates: [],
        authFailed: true,
      })
      .mockResolvedValueOnce({ protocol: 'openai-chat' as const, discovered: [], candidates: [] });

    let resolved: ProviderWizardResult | undefined;
    const controller = createProviderWizardSession(
      {
        workdir: process.cwd(),
        inspectPresets: vi.fn().mockResolvedValue(makePresetStatuses()),
        suggestName: vi
          .fn()
          .mockResolvedValue({ suggestion: 'gateway-example-com', used: new Set<string>() }),
        discoverModels,
        saveLogin,
      },
      () => {},
      (res) => {
        resolved = res;
      },
    );
    await flush();

    // Pick Custom
    typeText(controller, 'custom');
    controller.handleKey('\r', key('return'));
    expect(controller.view().step).toBe('custom-protocol');

    // Accept default openai-chat
    controller.handleKey('\r', key('return'));
    expect(controller.view().step).toBe('custom-endpoint');

    // Invalid URL stays inline with error
    typeText(controller, 'not-a-url');
    controller.handleKey('\r', key('return'));
    expect(controller.view().step).toBe('custom-endpoint');
    expect(controller.view().error).toContain('HTTP');

    // Replace with valid URL
    for (let i = 0; i < 12; i++) controller.handleKey(undefined, key('backspace'));
    typeText(controller, 'https://gateway.example.com/v1');
    controller.handleKey('\r', key('return'));
    await flush();
    expect(controller.view().step).toBe('custom-name');
    expect(controller.view().nameSuggestion).toBe('gateway-example-com');

    // Accept suggested name
    controller.handleKey('\r', key('return'));
    expect(controller.view().step).toBe('api-key');

    // Auth failure bounces back to api-key with inline error
    typeText(controller, 'sk-fixture-credential-keep-private');
    controller.handleKey('\r', key('return'));
    await flush();
    expect(controller.view().step).toBe('api-key');
    expect(controller.view().error).toContain('密钥无效');

    // Retry with unavailable discovery -> fallback to manual model
    controller.handleKey('\r', key('return'));
    await flush();
    expect(controller.view().step).toBe('probe-fallback');

    // Select "手动输入模型 ID"
    controller.handleKey(undefined, key('down'));
    controller.handleKey('\r', key('return'));
    expect(controller.view().step).toBe('model-manual');

    // Cancel via Ctrl+C -> does not save
    controller.handleKey(undefined, key('c', { ctrl: true }));
    expect(resolved).toEqual({ saved: false });
    expect(saveLogin).not.toHaveBeenCalled();
  });

  it('exposes /provider without subcommands and links /model empty state to provider wizard', async () => {
    const providerHint = SLASH_COMMAND_HINTS.find((h) => h.command === '/provider');
    expect(providerHint).toBeDefined();
    expect(providerHint?.argOptions).toBeUndefined();
    expect(providerHint?.submitWithoutArgs).toBe(true);

    const openProviderWizard = vi.fn().mockResolvedValue({
      saved: true,
      provider: 'openai',
      defaultModel: 'gpt-5',
      defaultProfile: 'openai/gpt-5',
      reloadState: 'active',
    });
    const promptChoice = vi.fn().mockResolvedValue('__saturn_add_provider__');
    const lines: string[] = [];
    const state: ReplState = {
      workdir: process.cwd(),
      skillRefs: [],
      permissionMode: 'default',
      runCursors: new Map(),
      host: { status: hostStatusFixture({ profiles: [] }), owned: true } as unknown as ReplState['host'],
    };
    const hooks: ReplHooks = {
      write: vi.fn(),
      writeLine: (line) => lines.push(line),
      submitAndFollow: vi.fn(),
      followRun: vi.fn(),
      ensureConnected: vi.fn(),
      refreshHostStatus: vi.fn(),
      promptChoice,
      openProviderWizard,
    };

    // /model with no profiles offers + 添加 Provider and launches wizard
    await handleSlashCommand('/model', state, hooks);
    expect(promptChoice).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '选择模型',
        options: [{ id: '__saturn_add_provider__', label: '+ 添加 Provider' }],
      }),
    );
    expect(openProviderWizard).toHaveBeenCalledTimes(1);
    expect(lines.at(-1)).toContain('openai/gpt-5');

    // /provider and /provider add both work
    await handleSlashCommand('/provider', state, hooks);
    await handleSlashCommand('/provider add', state, hooks);
    expect(openProviderWizard).toHaveBeenCalledTimes(3);
  });

  it('keeps model-select errors unclipped on short terminals, shows done button navigation hint, and handles Ctrl+U/W', () => {
    const p = createTerminalPainter(false);
    const modelLines = renderProviderWizardOverlay(
      {
        step: 'model-select',
        custom: false,
        presets: makePresetStatuses(),
        providerQuery: '',
        selectedIndex: 0,
        protocol: 'openai-responses',
        baseUrl: 'https://api.openai.com/v1',
        providerName: 'openai',
        nameSuggestion: 'openai',
        apiKeyLength: 10,
        pastedTrimmed: false,
        discovered: [],
        candidates: Array.from({ length: 10 }, (_, idx) => ({ id: `model-${idx + 1}` })),
        modelQuery: '',
        checkedModels: new Set(),
        manualModel: '',
        error: '保存配置失败：权限不足',
        doneFocus: 'finish',
        testState: { kind: 'idle' },
      },
      76,
      10,
      0,
      p,
    );
    expect(modelLines.join('\n')).toContain('保存配置失败：权限不足');

    const doneLines = renderProviderWizardOverlay(
      {
        step: 'done',
        custom: false,
        presets: makePresetStatuses(),
        providerQuery: '',
        selectedIndex: 0,
        protocol: 'openai-responses',
        baseUrl: 'https://api.openai.com/v1',
        providerName: 'openai',
        nameSuggestion: 'openai',
        apiKeyLength: 0,
        pastedTrimmed: false,
        discovered: [],
        candidates: [],
        modelQuery: '',
        checkedModels: new Set(),
        manualModel: '',
        savedSummary: {
          provider: 'openai',
          defaultModel: 'gpt-5',
          defaultProfile: 'openai/gpt-5',
          modelCount: 1,
          reloadState: 'active',
        },
        doneFocus: 'finish',
        testState: { kind: 'idle' },
      },
      76,
      14,
      0,
      p,
    );
    expect(doneLines.join('\n')).toContain('←/→ 或 Tab 切换按钮');
  });

  it('supports Ctrl+W and Ctrl+U word/line editing in wizard text steps', async () => {
    const controller = createProviderWizardSession(
      {
        workdir: process.cwd(),
        inspectPresets: vi.fn().mockResolvedValue(makePresetStatuses()),
        suggestName: vi.fn().mockResolvedValue({ suggestion: 'example-com', used: new Set<string>() }),
        discoverModels: vi
          .fn()
          .mockResolvedValue({ protocol: 'openai-chat', discovered: [], candidates: [] }),
        saveLogin: vi.fn(),
      },
      () => {},
      () => {},
    );
    await flush();

    // Enter Custom -> default protocol -> custom-endpoint
    typeText(controller, 'custom');
    controller.handleKey('\r', key('return'));
    controller.handleKey('\r', key('return'));
    expect(controller.view().step).toBe('custom-endpoint');

    typeText(controller, 'https://example.com/v1');
    controller.handleKey(undefined, key('w', { ctrl: true }));
    expect(controller.view().baseUrl).toBe('https://example.com/');
    controller.handleKey(undefined, key('u', { ctrl: true }));
    expect(controller.view().baseUrl).toBe('');

    // Re-enter endpoint -> accept name -> api-key
    typeText(controller, 'https://example.com/v1');
    controller.handleKey('\r', key('return'));
    await flush();
    controller.handleKey('\r', key('return'));
    expect(controller.view().step).toBe('api-key');

    typeText(controller, 'sk-alpha beta');
    controller.handleKey(undefined, key('w', { ctrl: true }));
    expect(controller.view().apiKeyLength).toBe('sk-alpha '.length);
    controller.handleKey(undefined, key('u', { ctrl: true }));
    expect(controller.view().apiKeyLength).toBe(0);
  });
});
