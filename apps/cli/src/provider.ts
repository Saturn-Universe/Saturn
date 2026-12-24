import { validateProviderApiKey, validateProviderModels } from './provider-validation.js';
export { validateProviderApiKey, validateProviderModels };
import { askChoice, terminalPrompt, type AuthPrompt } from './menu.js';
import { saturnUserAgent } from './version.js';
import { text as readText } from 'node:stream/consumers';
import { cachedEnrichment, enrichPrices, modelAlias } from './provider-pricing.js';
import { chooseFromPages, chooseManyFromPages, type ChoiceItem } from './choice-menu.js';
import { formatTokenCompact } from './usage.js';
import { parseArgs } from 'node:util';
import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';
import {
  geminiModelPath,
  isLoopbackProviderEndpoint,
  isOpenCodeGoEndpoint,
  lookupModelMetadata,
  NO_PROVIDER_CREDENTIAL,
  normalizeProviderBaseUrl,
  normalizeProviderProtocol,
  openCodeClientHeaders,
  providerIdSchema,
  credentialRefSchema,
  resolveCredentialMap,
  providerPresetCredentialKeys,
  providerPresets,
  userConfigPath,
  type ProviderPreset,
  type ProviderProtocol,
} from '@saturn-universe/protocol';
import {
  chooseDefault,
  preflightProviderWrite,
  configuredEndpoint,
  layeredProviderNames,
  listProviderLogins,
  providerLoginChoices,
  removeProviderLogin,
  renameProviderLogin,
  reusableProviderCredentialRefs,
  saveProviderLogin,
} from './auth-config.js';
import { AuthError } from './cli-diagnostics.js';
import { cliDisplay, cleanText } from './cli-display.js';
import { topicHelp } from './cli-help.js';
import {
  glmModels,
  glmPlan,
  inferProviderProtocol,
  probeProviderEndpoint,
  supportsTextModel,
  type DiscoveredModel,
} from './provider-discovery.js';
import { customProtocols, providerWizard } from './provider-wizard.js';
import { createVisionProbe } from './provider-vision.js';

export const addPresets = providerPresets;

export interface ProviderPresetStatus {
  readonly preset: ProviderPreset;
  readonly configured: boolean;
  readonly envKey?: string;
  readonly envValue?: string;
}

export async function inspectProviderPresets(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<readonly ProviderPresetStatus[]> {
  const [used, credentials] = await Promise.all([
    layeredProviderNames(env, signal),
    resolveCredentialMap(root, env, signal),
  ]);
  return addPresets.map((preset) => {
    const envKey = providerPresetCredentialKeys(preset).find((key) => credentials.values.get(key)?.trim());
    const envValue = envKey ? credentials.values.get(envKey) : undefined;
    return {
      preset,
      configured: used.has(preset.id),
      ...(envKey && envValue ? { envKey, envValue } : {}),
    };
  });
}

export async function suggestCustomProviderName(
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<{ readonly suggestion: string; readonly used: ReadonlySet<string> }> {
  const used = await layeredProviderNames(env, signal);
  const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '');
  let n = 1;
  while (used.has(`custom-${n}`)) n++;
  const domain =
    host.includes('.') && !isIP(host) && !host.endsWith('.localhost') && !host.endsWith('.local')
      ? host.replaceAll('.', '-').replace(/-+$/, '')
      : undefined;
  const suggestion = domain && providerIdSchema.safeParse(domain).success ? domain : `custom-${n}`;
  return { suggestion, used };
}

export async function discoverProviderModels(options: {
  readonly providerId: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly explicitProtocol?: ProviderProtocol;
  readonly preset?: ProviderPreset;
  readonly signal?: AbortSignal;
  readonly probe?: typeof probeProviderEndpoint;
  readonly prices?: typeof enrichPrices;
}): Promise<{
  readonly protocol: ProviderProtocol;
  readonly discovered: readonly DiscoveredModel[];
  readonly candidates: readonly DiscoveredModel[];
  readonly warning?: string;
  readonly authFailed?: boolean;
}> {
  const { providerId: id, baseUrl, apiKey, explicitProtocol, preset, signal } = options;
  const openCodeModelsUrl = baseUrl === preset?.defaultBaseUrl ? preset?.openCodeModelsUrl : undefined;
  const preferredProtocol =
    explicitProtocol ??
    (preset?.id === 'custom'
      ? 'openai-chat'
      : baseUrl === preset?.defaultBaseUrl
        ? preset?.defaultProtocol
        : undefined) ??
    inferProviderProtocol(baseUrl);
  const probe = options.probe ?? probeProviderEndpoint;
  const prices = options.prices ?? enrichPrices;
  const result = await probe(baseUrl, apiKey, { preferredProtocol, ...(signal ? { signal } : {}) });
  signal?.throwIfAborted();
  const filtered = result.models.filter((model) => (id + '/' + model.id).length <= 200);
  const protocol = explicitProtocol ?? result.protocol;
  const discovered =
    result.authFailed ||
    glmPlan(baseUrl) === 'coding' ||
    (openCodeModelsUrl && !needsAnthropicCacheLookup(filtered, protocol))
      ? filtered
      : await prices(baseUrl, filtered, undefined, signal, protocol);
  const candidates = discovered.filter(supportsTextModel);
  return {
    protocol,
    discovered,
    candidates,
    ...(result.warning ? { warning: result.warning } : {}),
    ...(result.authFailed ? { authFailed: true } : {}),
  };
}

function needsAnthropicCacheLookup(models: readonly DiscoveredModel[], protocol: ProviderProtocol): boolean {
  return models.some((model) => (model.protocol ?? protocol) === 'anthropic' && !model.promptCacheAuto);
}

export function formatDiscoveredModelLabel(model: DiscoveredModel): string {
  return modelChoice(model).label;
}

export function formatDiscoveredModelCost(model: DiscoveredModel): string | undefined {
  return modelCost(model);
}

export function formatDiscoveredModelCapabilities(model: DiscoveredModel): string {
  const context =
    model.contextWindow === undefined
      ? '上下文未知'
      : `${formatTokenCompact(model.contextWindow)} 上下文${model.contextSource === 'builtin' ? '（内置参考）' : model.contextSource === 'models.dev' ? '（models.dev）' : model.contextSource ? '（网关）' : ''}`;
  const vision =
    model.images === undefined
      ? '视觉未知'
      : model.imagesSource === 'builtin'
        ? model.images
          ? '视觉（内置支持）'
          : '视觉（内置不支持）'
        : model.images
          ? '视觉（网关支持）'
          : '视觉（网关不支持）';
  return `${context} · ${vision}`;
}

interface ProviderOptions {
  readonly prices?: typeof enrichPrices;
  readonly testModel?: typeof testModel;
  readonly testVision?: typeof testModelVision;
  readonly env?: NodeJS.ProcessEnv;
  readonly root?: string;
  readonly probe?: typeof probeProviderEndpoint;
  readonly prompt?: AuthPrompt;
  readonly writeLine?: (line: string) => void;
}

function providerId(value: string | undefined): string {
  const parsed = providerIdSchema.safeParse(value);
  if (!parsed.success)
    throw new AuthError('请选择有效的服务商编号，或提供由字母、数字、连字符组成的名称。', 'USAGE');
  return parsed.data;
}

function parseProviderArgs(args: string[]) {
  const [action = 'list', ...rest] = args;
  try {
    if (['help', '--help', '-h'].includes(action) && !rest.length) return { action: 'help' } as const;
    if (action === 'list' && !rest.length) return { action } as const;
    if (action === 'rename' && rest.length === 2) return { action, old: rest[0], next: rest[1] } as const;
    if (action === 'use' && rest.length <= 1) return { action, profile: rest[0] } as const;
    if (action === 'test') {
      const { positionals, values } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { vision: { type: 'boolean' }, config: { type: 'string' } },
      });
      if (positionals.length <= 1)
        return {
          action,
          profile: positionals[0],
          vision: !!values.vision,
          configFile: values.config,
        } as const;
    }
    if (action === 'remove') {
      const { positionals, values } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { 'keep-config': { type: 'boolean' } },
      });
      if (positionals.length === 1)
        return { action, id: positionals[0]!, keep: !!values['keep-config'] } as const;
    }
    if (action === 'add') {
      const { positionals, values } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          provider: { type: 'string' },
          name: { type: 'string' },
          'base-url': { type: 'string' },
          'credential-ref': { type: 'string' },
          'api-key-stdin': { type: 'boolean' },
          'api-key': { type: 'string' },
          protocol: { type: 'string' },
          model: { type: 'string' },
          models: { type: 'string' },
          default: { type: 'string' },
          'no-probe': { type: 'boolean' },
          offline: { type: 'boolean' },
          online: { type: 'boolean' },
          'no-auth': { type: 'boolean' },
        },
      });
      if (
        positionals.length <= 1 &&
        (!positionals[0] || !values.provider || positionals[0] === values.provider) &&
        !(values.default !== undefined && values.model !== undefined)
      )
        return { action, id: values.provider ?? positionals[0], values } as const;
    }
  } catch {
    // parseArgs errors can quote arguments, including a mistyped credential flag.
  }
  throw new AuthError(
    ['add', 'use', 'test', 'remove', 'list', 'rename'].includes(action)
      ? `参数无法识别。运行 saturn provider ${action} --help 查看用法。`
      : '参数无法识别。运行 saturn provider --help 查看用法。',
    'USAGE',
  );
}

export async function runProviderCommand(args: string[], options: ProviderOptions = {}): Promise<void> {
  const json = args.includes('--json');
  args = args.filter((arg) => arg !== '--json');
  const env = options.env ?? process.env;
  const root = options.root ?? process.cwd();
  const print = options.writeLine ?? ((value: string) => process.stdout.write(value + '\n'));
  const result = (value: unknown, message: string) =>
    print(json ? JSON.stringify({ ok: true, result: value }) : message);
  const progress = json ? () => {} : print;
  const tty = !json && process.stdin.isTTY && process.stdout.isTTY;
  const prompt = !json
    ? (options.prompt ?? (tty ? terminalPrompt(process.stdin, process.stdout) : undefined))
    : undefined;
  try {
    const profiles = () => listProviderLogins(env, root);
    const metadataNotice = (p: Awaited<ReturnType<typeof profiles>>[number]) => {
      const sources = p.metadataSources;
      return sources &&
        [sources.contextWindow, sources.maxOutputTokens, sources.reasoningModel].includes('default')
        ? '部分模型参数未知，使用默认值（--json 查看）'
        : '';
    };
    const describe = (p: Awaited<ReturnType<typeof profiles>>[number]) =>
      [p.profile, p.selected ? '当前默认' : '', p.configured ? '已配置' : '缺少密钥', metadataNotice(p)]
        .filter(Boolean)
        .join(' · ');
    const renderProviders = (items: Awaited<ReturnType<typeof profiles>>) => {
      if (!process.stdout.isTTY || options.writeLine || json) return items.map(describe).join('\n');
      const ui = cliDisplay();
      return [
        ui.title('Providers', String(items.length)),
        '',
        ...items.map(
          (p) =>
            '  ' +
            ui.paint(p.selected ? 'accent' : 'secondary', (p.selected ? '● ' : '  ') + cleanText(p.profile)) +
            '  ' +
            ui.paint(p.configured ? 'muted' : 'status.error', p.configured ? '已配置' : '缺少密钥') +
            (p.selected ? '  默认' : '') +
            (metadataNotice(p) ? '  ' + ui.paint('muted', metadataNotice(p)) : ''),
        ),
        ...(!items.length
          ? ['  运行 ' + ui.paint('secondary', 'saturn provider add') + ' 连接第一个 Provider。']
          : []),
      ].join('\n');
    };
    let maskedEdit: ((text: string) => string) | undefined;
    let checkSnapshot: (() => Promise<void>) | undefined;
    if (!args.length && prompt) {
      const choices = await providerLoginChoices(env, root);
      const items = choices.map((choice) => choice.display);
      print(renderProviders(items) || '还没有 AI 服务。');
      const actions = items.length ? ['add', 'test', 'use', 'edit', 'remove', 'back'] : ['add', 'back'];
      const actionLabels: Record<string, string> = {
        add: '添加服务',
        test: '测试模型',
        use: '更换默认模型',
        edit: '修改服务',
        remove: '删除服务',
        back: '返回',
      };
      const action =
        actions[
          await askChoice(
            prompt,
            print,
            '管理 AI 服务',
            actions.map((action) => actionLabels[action]!),
          )
        ]!;
      if (action === 'back') return;
      if (action === 'remove') checkSnapshot = await preflightProviderWrite(env, root);
      args = [action === 'edit' ? 'add' : action];
      if (action === 'edit' || action === 'remove') {
        const providers = new Map<string, (typeof items)[number]>();
        for (const { providerId, display } of choices) {
          if (display.removable && (!providers.has(providerId) || display.selected))
            providers.set(providerId, display);
        }
        const entries = [...providers];
        const labels = entries.map(([id, display], index) =>
          id === display.id
            ? display.id
            : `${display.id} #${index + 1} · ${display.model}${display.selected ? ' · 当前默认' : ''}`,
        );
        const index = await askChoice(prompt, print, '选择服务', labels);
        const [id, display] = entries[index]!;
        if (action === 'remove') {
          if ((await prompt.question('确认删除 ' + labels[index] + '？输入 y 确认：')).toLowerCase() !== 'y')
            return;
          await removeProviderLogin(providerId(id), false, env, true, false, checkSnapshot);
          return result({ provider: display.id }, '已删除服务。');
        }
        if (display.id !== id) maskedEdit = (text) => text.replaceAll(id, display.id);
        args.push(id);
      }
    }
    const command = parseProviderArgs(args);
    if (['use', 'rename', 'remove'].includes(command.action))
      checkSnapshot ??= await preflightProviderWrite(env, root);
    switch (command.action) {
      case 'help':
        return result({ help: topicHelp('provider') }, topicHelp('provider'));
      case 'list': {
        const items = await profiles();
        return result(items, renderProviders(items) || '还没有 AI 服务。运行 saturn provider add 开始设置。');
      }
      case 'use':
      case 'test': {
        const configFile = command.action === 'test' ? command.configFile : undefined;
        let profile = command.profile;
        if (!profile) {
          if (!prompt)
            throw new AuthError(
              `请指定模型。运行 saturn provider ${command.action} --help 查看用法。`,
              'USAGE',
            );
          const items = (await providerLoginChoices(env, root, configFile)).filter(
            (p) => p.display.configured && supportsTextModel({ id: p.modelId }),
          );
          const index = await chooseFromPages(
            prompt,
            print,
            'Model',
            items.map(({ display }) => ({
              label: display.profile,
              ...(display.selected ? { detail: '当前默认' } : {}),
            })),
          );
          profile = items[index]!.profileName;
        }
        if (command.action === 'use') {
          const active = await chooseDefault(profile, root, env, checkSnapshot);
          return result(
            { profile, active },
            active ? '已设置默认模型。' : '已设置用户默认模型，当前 Host 仍按其模型配置运行。',
          );
        }
        const entry = await configuredEndpoint(profile, root, env, configFile);
        if (command.vision) {
          const vision = await (options.testVision ?? testModelVision)(
            entry.baseUrl,
            entry.key,
            entry.model,
            entry.protocol,
            entry.limits,
          );
          const outcome = {
            verified: '视觉测试通过，模型正确识别了测试图。',
            unsupported: '当前模型路由明确拒绝图片输入。',
            unknown: '未能确认当前模型路由的视觉能力。',
          }[vision.status];
          const reason =
            vision.status === 'unknown'
              ? {
                  connection: '服务连接失败。',
                  authentication: '请检查密钥及模型权限。',
                  rate_limit: '服务限流或额度不足。',
                  rejected: '服务拒绝了测试请求。',
                  incorrect_answer: '模型未正确识别测试图。',
                }[vision.reason]
              : '';
          return result({ profile, tested: true, vision }, outcome + reason);
        }
        await (options.testModel ?? testModel)(
          entry.baseUrl,
          entry.key,
          entry.model,
          entry.protocol,
          undefined,
          entry.limits,
        );
        return result({ profile, tested: true }, '模型连接测试通过。');
      }
      case 'remove':
        await removeProviderLogin(providerId(command.id), command.keep, env, false, false, checkSnapshot);
        return result({ provider: command.id }, command.keep ? '已移除密钥。' : '已删除服务。');
      case 'rename': {
        const old = providerId(command.old);
        const provider = providerId(command.next);
        await renameProviderLogin(old, provider, env, checkSnapshot);
        return result({ old, provider }, `已将服务 ${old} 重命名为 ${provider}。`);
      }
      case 'add': {
        const flags = command.values;
        if (flags.online && flags.offline)
          throw new AuthError('--offline 与 --online 不能同时使用。', 'USAGE');
        const mode = flags.online ? 'online' : flags.offline || flags['no-probe'] ? 'offline' : 'auto';
        const named = flags.name || (command.id && command.id !== 'custom');
        const endpoint = flags['base-url'] || addPresets.find(({ id }) => id === command.id)?.defaultBaseUrl;
        const explicitAuth =
          flags['no-auth'] ||
          flags['credential-ref'] ||
          flags['api-key'] !== undefined ||
          flags['api-key-stdin'];
        const model = flags.model || flags.models || flags.default;
        const wizard = tty && !options.prompt && !(named && endpoint && explicitAuth && model);
        if (wizard) {
          prompt?.close();
          providerWizard.start();
        }
        try {
          const { defaultModel, ...added } = await login(
            command,
            env,
            root,
            progress,
            options.prompt && !json ? prompt : undefined,
            wizard,
            options.probe ?? probeProviderEndpoint,
            mode === 'offline'
              ? cachedEnrichment(env, mode)
              : (options.prices ?? cachedEnrichment(env, mode)),
            !!maskedEdit,
          );
          const warnings = added.warnings ?? [];
          const messages = maskedEdit ? warnings.map(maskedEdit) : warnings;
          if (wizard && defaultModel) {
            const profile = `${added.provider}/${defaultModel}`;
            providerWizard.finish(maskedEdit ? maskedEdit(profile) : profile, userConfigPath(env));
            for (const warning of messages) progress(warning);
            return;
          }
          return result(added, ['已保存 AI 服务。', ...messages].join('\n'));
        } catch (error) {
          if (!wizard) throw error;
          providerWizard.cancel(error);
        }
      }
    }
  } catch (error) {
    if ((error as { code?: string })?.code === 'INVALID_CONFIG' && !(error instanceof AuthError)) {
      const { ProviderConfigError } = await import('@saturn-universe/runtime-host');
      if (error instanceof ProviderConfigError) {
        const { source, field, hint } = error;
        throw new AuthError(error.message, 'INVALID_CONFIG', { source, field, hint });
      }
      throw new AuthError('请检查 Provider 配置和环境变量。');
    }
    throw error;
  } finally {
    prompt?.close();
  }
}

interface TestLimits {
  reasoningModel?: boolean;
  maxOutputTokens?: number;
}

function reasoningTruncated(protocol: ProviderProtocol, value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const body = value as Record<string, unknown>;
  const present = (text: unknown) => typeof text === 'string' && !!text.trim();
  if (protocol === 'anthropic')
    return (
      body.stop_reason === 'max_tokens' &&
      Array.isArray(body.content) &&
      body.content.some((part) => part?.type === 'thinking' && present(part.thinking))
    );
  return (
    protocol === 'openai-chat' &&
    Array.isArray(body.choices) &&
    body.choices.some(
      (choice) => choice?.finish_reason === 'length' && present(choice.message?.reasoning_content),
    )
  );
}

function modelTestRequest(
  protocol: ProviderProtocol,
  key: string,
  model: string,
  maxTokens: number,
  vision?: ReturnType<typeof createVisionProbe>,
): { path: string; headers: Record<string, string>; body: object } {
  const prompt = vision?.prompt ?? 'Reply OK.';
  const picture = vision ? `data:image/png;base64,${vision.image}` : undefined;
  const text = { type: 'text', text: prompt };

  const bearer: Record<string, string> = key ? { Authorization: 'Bearer ' + key } : {};
  switch (protocol) {
    case 'openai-responses':
      return {
        path: '/responses',
        headers: bearer,
        body: {
          model,
          input: picture
            ? [
                {
                  role: 'user',
                  content: [
                    { type: 'input_text', text: prompt },
                    { type: 'input_image', image_url: picture },
                  ],
                },
              ]
            : prompt,
          max_output_tokens: maxTokens,
          store: false,
        },
      };
    case 'openai-chat':
      return {
        path: '/chat/completions',
        headers: bearer,
        body: {
          model,
          messages: [
            {
              role: 'user',
              content: picture ? [text, { type: 'image_url', image_url: { url: picture } }] : prompt,
            },
          ],
          max_tokens: maxTokens,
        },
      };
    case 'anthropic':
      return {
        path: '/messages',
        headers: { ...(key ? { 'x-api-key': key } : {}), 'anthropic-version': '2023-06-01' },
        body: {
          model,
          messages: [
            {
              role: 'user',
              content: vision
                ? [
                    text,
                    {
                      type: 'image',
                      source: { type: 'base64', media_type: 'image/png', data: vision.image },
                    },
                  ]
                : prompt,
            },
          ],
          max_tokens: maxTokens,
        },
      };
    case 'gemini': {
      const path = geminiModelPath(model);
      if (!path) throw new AuthError('请提供有效的 Gemini 模型名称。', 'USAGE');
      return {
        path: '/' + path + ':generateContent',
        headers: key ? { 'x-goog-api-key': key } : {},
        body: {
          contents: [
            {
              role: 'user',
              parts: vision
                ? [{ text: prompt }, { inline_data: { mime_type: 'image/png', data: vision.image } }]
                : [{ text: prompt }],
            },
          ],
          generationConfig: { maxOutputTokens: maxTokens },
        },
      };
    }
  }
}

function modelReply(protocol: ProviderProtocol, value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const body = value as Record<string, unknown>;
  const text = (part: unknown): string => (typeof part === 'string' ? part.trim() : '');
  switch (protocol) {
    case 'openai-responses':
      if ((body.status !== 'completed' && body.status !== 'incomplete') || !Array.isArray(body.output))
        return '';
      return body.output
        .flatMap((item) =>
          item?.type === 'message' && Array.isArray(item.content)
            ? item.content.map((part: { type?: string; text?: unknown } | null) =>
                part?.type === 'output_text' ? text(part.text) : '',
              )
            : [],
        )
        .filter(Boolean)
        .join('\n');
    case 'openai-chat':
      return Array.isArray(body.choices)
        ? (body.choices.map((choice) => text(choice?.message?.content)).find(Boolean) ?? '')
        : '';
    case 'anthropic':
      return Array.isArray(body.content)
        ? body.content
            .map((part) => (part?.type === 'text' ? text(part.text) : ''))
            .filter(Boolean)
            .join('\n')
        : '';
    case 'gemini':
      return Array.isArray(body.candidates)
        ? (body.candidates
            .map((candidate) =>
              Array.isArray(candidate?.content?.parts)
                ? candidate.content.parts
                    .map((part: { thought?: boolean; text?: unknown } | null) =>
                      part?.thought !== true ? text(part?.text) : '',
                    )
                    .filter(Boolean)
                    .join('\n')
                : '',
            )
            .find(Boolean) ?? '')
        : '';
  }
}

async function requestModelTest(
  baseUrl: string,
  key: string,
  model: string,
  protocol: ProviderProtocol,
  vision?: ReturnType<typeof createVisionProbe>,
  signal?: AbortSignal,
  maxTokens = 128,
) {
  const endpoint = normalizeProviderBaseUrl(baseUrl);
  if (!endpoint) throw new AuthError('EndPoint 需要完整的 HTTP 或 HTTPS URL。', 'USAGE');
  if (!key && !isLoopbackProviderEndpoint(endpoint)) throw new AuthError('远程服务需要 API Key。', 'USAGE');
  const url = new URL(endpoint);
  const { path, headers, body } = modelTestRequest(protocol, key, model, maxTokens, vision);
  const timeout = AbortSignal.timeout(15000);
  try {
    return await fetch(endpoint + path, {
      method: 'POST',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': saturnUserAgent,
        ...headers,
        ...(url.origin === 'https://opencode.ai' ? openCodeClientHeaders : {}),
        ...(isOpenCodeGoEndpoint(url) ? { 'x-opencode-session': randomUUID() } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch {
    signal?.throwIfAborted();
    throw new AuthError('服务连接超时或地址不可达，请检查地址后重试。');
  }
}

export async function testModel(
  baseUrl: string,
  key: string,
  model: string,
  protocol: ProviderProtocol = 'openai-responses',
  signal?: AbortSignal,
  limits: TestLimits = {},
) {
  const reasoning = limits.reasoningModel ?? lookupModelMetadata(model)?.reasoningModel;
  const cap = Math.min(limits.maxOutputTokens ?? 8192, 8192);
  let budget = Math.min(reasoning ? 4096 : 128, cap);
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const response = await requestModelTest(baseUrl, key, model, protocol, undefined, signal, budget);
    if (!response.ok) {
      await response.body?.cancel();
      if ([401, 403].includes(response.status)) throw new AuthError('密钥无效或没有使用此模型的权限。');
      if (response.status === 429) throw new AuthError('服务限流或额度不足，请稍后重试。');
      throw new AuthError(`模型测试失败（HTTP ${response.status}），请检查所选模型与服务地址。`);
    }
    const body: unknown = await response.json().catch(() => null);
    signal?.throwIfAborted();
    if (modelReply(protocol, body)) return;
    if (!reasoningTruncated(protocol, body))
      throw new AuthError('模型没有返回有效的对话响应，请更换模型或检查服务地址。');
    const retryBudget = Math.min(reasoning ? 8192 : 4096, cap);
    if (attempt || retryBudget <= budget)
      throw new AuthError(
        '模型推理耗尽了 max_tokens（' +
          budget +
          '），未输出可见文本。请检查 max_output_tokens 或降低推理强度。',
      );
    budget = retryBudget;
  }
}

type VisionTestResult =
  | { status: 'verified' | 'unsupported' }
  | {
      status: 'unknown';
      reason: 'connection' | 'authentication' | 'rate_limit' | 'rejected' | 'incorrect_answer';
    };

function rejectsImageInput(value: unknown) {
  if (typeof value !== 'object' || value === null || !('error' in value)) return false;
  const error = value.error;
  if (typeof error !== 'object' || error === null) return false;
  if (
    'code' in error &&
    typeof error.code === 'string' &&
    /^(?:image_input_not_supported|unsupported_image_input|vision_not_supported)$/.test(error.code)
  )
    return true;
  return (
    'message' in error &&
    typeof error.message === 'string' &&
    /(?:not support|doesn't support|no support for|unsupported) (?:for )?(?:image inputs?|vision)|(?:image input|vision) (?:is )?not supported|不支持(?:图片|图像|视觉)输入/i.test(
      error.message,
    )
  );
}

export async function testModelVision(
  baseUrl: string,
  key: string,
  model: string,
  protocol: ProviderProtocol = 'openai-responses',
  limits: TestLimits = {},
): Promise<VisionTestResult> {
  const probe = createVisionProbe();
  const response = await requestModelTest(
    baseUrl,
    key,
    model,
    protocol,
    probe,
    undefined,
    Math.min(
      limits.maxOutputTokens ?? 4096,
      (limits.reasoningModel ?? lookupModelMetadata(model)?.reasoningModel) ? 4096 : 768,
    ),
  ).catch(() => undefined);
  if (!response) return { status: 'unknown', reason: 'connection' };
  if (response.status === 401 || response.status === 403 || response.status === 429) {
    await response.body?.cancel();
    return { status: 'unknown', reason: response.status === 429 ? 'rate_limit' : 'authentication' };
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    if ([400, 415, 422].includes(response.status) && rejectsImageInput(body))
      return { status: 'unsupported' };
    return { status: 'unknown', reason: 'rejected' };
  }
  return probe.matches(modelReply(protocol, body))
    ? { status: 'verified' }
    : { status: 'unknown', reason: 'incorrect_answer' };
}

function parseProtocol(value: string): ProviderProtocol {
  const protocol = normalizeProviderProtocol(value);
  if (!protocol) throw new AuthError('Choose one of the supported provider protocols.', 'USAGE');
  return protocol;
}

function selection(value: string): string[] {
  return [...new Set(value.split(',').map((part) => part.trim()))];
}

async function login(
  command: Extract<ReturnType<typeof parseProviderArgs>, { action: 'add' }>,
  env: NodeJS.ProcessEnv,
  root: string,
  line: (value: string) => void,
  prompt: AuthPrompt | undefined,
  wizard: boolean,
  probe: typeof probeProviderEndpoint,
  prices: typeof enrichPrices,
  maskedEdit: boolean,
) {
  const flags = command.values;
  const checkSnapshot = await preflightProviderWrite(env, root, command.id);
  let requestedId = command.id ?? (flags['base-url'] ? flags.name : undefined);
  if (requestedId === undefined && wizard) {
    requestedId = await providerWizard.selectProvider(addPresets);
  } else if (requestedId === undefined && prompt) {
    requestedId =
      addPresets[
        await askChoice(
          prompt,
          line,
          'Provider',
          addPresets.map((preset) => preset.label),
        )
      ]!.id;
  }
  const custom = requestedId === 'custom';
  const preset = providerPresets.find((item) => item.id === requestedId);
  const defaultUrl = preset?.defaultBaseUrl;
  if (!wizard && !prompt) {
    const missing = [
      ...(!flags.name && (!requestedId || custom) ? ['--name'] : []),
      ...(!flags['base-url'] && !defaultUrl ? ['--base-url'] : []),
      ...((flags['no-probe'] || flags.offline) &&
      !(preset?.glmPlan && !flags['base-url']) &&
      flags.models === undefined &&
      flags.model === undefined &&
      flags.default === undefined
        ? ['--model 或 --models']
        : []),
    ];
    if (missing.length) throw new AuthError(`缺少参数 ${missing.join('、')}。`, 'USAGE');
  }
  const explicitProtocol =
    flags.protocol !== undefined
      ? parseProtocol(flags.protocol)
      : custom && wizard
        ? await providerWizard.selectProtocol()
        : custom && prompt
          ? customProtocols[
              await askChoice(
                prompt,
                line,
                'Protocol',
                ['openai-chat (推荐)', ...customProtocols.slice(1)],
                0,
              )
            ]
          : undefined;
  const rawUrl =
    flags['base-url'] ??
    defaultUrl ??
    (wizard ? await providerWizard.endpoint(explicitProtocol) : await prompt?.question('EndPoint: '));
  const baseUrl = rawUrl && normalizeProviderBaseUrl(rawUrl);
  if (!baseUrl) throw new AuthError('EndPoint 需要完整的 HTTP 或 HTTPS URL。', 'USAGE');
  let expectedExisting: boolean | undefined;
  if (flags.name !== undefined) requestedId = flags.name;
  else if (custom && (wizard || prompt)) {
    const { suggestion, used } = await suggestCustomProviderName(baseUrl, env);
    for (;;) {
      const name =
        (wizard
          ? await providerWizard.providerName(suggestion, (value) =>
              providerIdSchema.safeParse(value).success ? undefined : 'Enter a valid provider name.',
            )
          : await prompt!.question(`Enter provider name [${suggestion}]: `)
        ).trim() || suggestion;
      if (!providerIdSchema.safeParse(name).success) {
        line('请输入有效的服务名称。');
        continue;
      }
      expectedExisting = used.has(name);
      if (
        !expectedExisting ||
        (wizard
          ? await providerWizard.overwriteProvider(name)
          : (await prompt!.question(`更新现有服务 ${name}？输入 y 确认：`)).trim().toLowerCase() === 'y')
      ) {
        requestedId = name;
        break;
      }
    }
  }
  const id = providerId(requestedId);
  if (flags['api-key-stdin'] && (flags['api-key'] !== undefined || process.stdin.isTTY))
    throw new AuthError('请通过管道提供密钥。', 'USAGE');
  const openCodeModelsUrl = baseUrl === defaultUrl ? preset?.openCodeModelsUrl : undefined;
  const directKey = flags['api-key-stdin'] || flags['api-key'] !== undefined;
  if (
    (flags['no-auth'] && flags['credential-ref'] !== undefined) ||
    ((flags['no-auth'] || flags['credential-ref'] !== undefined) && directKey)
  )
    throw new AuthError('请选择一种凭据方式：--credential-ref、--api-key-stdin 或 --no-auth。', 'USAGE');
  let reference = flags['no-auth'] ? NO_PROVIDER_CREDENTIAL : flags['credential-ref'];
  if (reference !== undefined && !credentialRefSchema.safeParse(reference).success)
    throw new AuthError('请使用 env:变量名 引用密钥。', 'USAGE');
  const local = isLoopbackProviderEndpoint(baseUrl);
  if (!reference && !directKey && local && wizard && (await providerWizard.useLocalWithoutKey()))
    reference = NO_PROVIDER_CREDENTIAL;
  if (reference === NO_PROVIDER_CREDENTIAL && !local)
    throw new AuthError('--no-auth 仅支持 localhost 或 loopback IP 地址。', 'USAGE');
  const presetOrigin = defaultUrl && new URL(defaultUrl).origin;
  const offeredRefs =
    !directKey && !reference
      ? await reusableProviderCredentialRefs(
          id,
          baseUrl,
          preset && presetOrigin === new URL(baseUrl).origin ? providerPresetCredentialKeys(preset) : [],
          env,
        )
      : [];
  const credentials =
    offeredRefs.length || (reference && reference !== NO_PROVIDER_CREDENTIAL)
      ? (await resolveCredentialMap(root, env)).values
      : undefined;
  const offeredRef = offeredRefs.find((ref) => credentials?.get(ref.slice(4))?.trim());
  if (offeredRef) {
    const key = maskedEdit ? '[redacted]' : offeredRef.slice(4);
    const reuse = wizard
      ? await providerWizard.reuseCredential(key)
      : prompt
        ? (await askChoice(prompt, line, '选择凭据方式', [`使用现有凭据 $${key}`, '手动输入 API Key'], 1)) ===
          0
        : true;
    if (reuse) reference = offeredRef;
  }
  const configuredKey =
    reference && reference !== NO_PROVIDER_CREDENTIAL ? credentials?.get(reference.slice(4)) : undefined;
  if (reference && reference !== NO_PROVIDER_CREDENTIAL && !configuredKey?.trim())
    throw new AuthError('指定的环境变量没有密钥。');
  const promptForKey = (retry = false) =>
    wizard
      ? providerWizard.apiKey(retry)
      : prompt?.question(
          retry ? '鉴权失败，请重新输入 API Key：' : local ? 'API Key（按 Enter 跳过）：' : 'API Key: ',
          true,
        );
  let apiKey =
    reference === NO_PROVIDER_CREDENTIAL
      ? ''
      : (configuredKey ??
        (flags['api-key-stdin'] ? (await readText(process.stdin)).trimEnd() : flags['api-key']) ??
        (await promptForKey()));
  if (apiKey === undefined)
    throw new AuthError(
      `缺少凭据，请使用 --credential-ref 或 --api-key-stdin${local ? '，本机端点可用 --no-auth' : ''}。`,
      'USAGE',
    );
  if (!reference && !directKey && local && prompt && apiKey === '') reference = NO_PROVIDER_CREDENTIAL;
  const validateKey = (key: string) => {
    const error = validateProviderApiKey(key, id, baseUrl);
    if (error) throw new AuthError(error, 'USAGE');
  };
  if (reference !== NO_PROVIDER_CREDENTIAL) validateKey(apiKey);

  const preferredProtocol =
    explicitProtocol ??
    (custom ? 'openai-chat' : baseUrl === defaultUrl ? preset?.defaultProtocol : undefined) ??
    inferProviderProtocol(baseUrl);
  let protocol = preferredProtocol;
  const plan = glmPlan(baseUrl);
  let discovered: readonly DiscoveredModel[] = plan ? glmModels(plan) : [];
  const defaultFlag = flags.default ?? flags.model;
  if (
    !flags['no-probe'] &&
    !flags.offline &&
    (openCodeModelsUrl ||
      (preset?.subscriptionGateway && baseUrl === defaultUrl) ||
      (flags.models === undefined && defaultFlag === undefined))
  ) {
    const discover = async (key: string, signal?: AbortSignal) => {
      const result = await probe(baseUrl, key, { preferredProtocol, ...(signal ? { signal } : {}) });
      signal?.throwIfAborted();
      if (result.authFailed) return result;
      const candidates = result.models.filter((model) => (id + '/' + model.id).length <= 200);
      const detectedProtocol = explicitProtocol ?? result.protocol;
      const models =
        plan === 'coding' || (openCodeModelsUrl && !needsAnthropicCacheLookup(candidates, detectedProtocol))
          ? candidates
          : await prices(baseUrl, candidates, undefined, signal, detectedProtocol);
      return { ...result, models };
    };
    for (;;) {
      if (!wizard) line('读取模型…');
      const key = apiKey;
      const result = wizard
        ? await providerWizard.fetchModels((signal) => discover(key, signal))
        : await discover(key);
      if (!result) break;
      if (!result.authFailed) {
        discovered = result.models;
        protocol = explicitProtocol ?? result.protocol;
        if (!wizard && result.warning)
          line(plan ? result.warning : '无法完全确认服务能力，请确认服务地址和模型权限。');
        break;
      }
      const replacement = await promptForKey(true);
      if (replacement === undefined) throw new AuthError('模型列表返回鉴权失败，请检查密钥及访问权限。');
      validateKey(replacement);
      apiKey = replacement;
      reference = undefined;
    }
  }

  const candidates = discovered.filter(supportsTextModel);
  const knownModel = new Map(discovered.map((model) => [model.id, model]));
  const requestedDefault =
    defaultFlag !== undefined && !knownModel.has(defaultFlag) && defaultFlag.startsWith(`${id}/`)
      ? defaultFlag.slice(id.length + 1)
      : defaultFlag;
  let models: string[];
  let chosen: string | undefined;
  if (flags.models !== undefined) models = selection(flags.models);
  else if (requestedDefault !== undefined) models = [requestedDefault];
  else if (wizard) {
    chosen = candidates.length
      ? await providerWizard.selectModel(candidates.map((model) => wizardModelChoice(model, protocol)))
      : (await providerWizard.manualModel()).trim();
    models = [chosen];
  } else if (prompt && candidates.length) {
    const selected = await chooseManyFromPages(prompt, line, modelPickerTitle, candidates.map(modelChoice));
    models = selected.map((index) => candidates[index]!.id);
    chosen = models[0];
  } else if (prompt) {
    line(discovered.length ? '模型列表中没有可选的对话模型。' : '未能获取模型列表。');
    models = selection(await prompt.question('Model ID: '));
  } else if (plan && candidates.length) {
    chosen = candidates.find(({ id }) => id === 'glm-5.4')?.id ?? candidates[0]!.id;
    models = [chosen];
  } else models = candidates.length === 1 ? [candidates[0]!.id] : [];
  if (!models.length && !prompt && !wizard)
    throw new AuthError('请用 --model 或 --models 指定模型。', 'USAGE');
  const modelError = validateProviderModels(id, models, protocol, discovered, apiKey);
  if (modelError) throw new AuthError(modelError, 'USAGE');

  const selectable = models.filter((model) => supportsTextModel(knownModel.get(model) ?? { id: model }));
  const choicesFor = (items: readonly string[]) =>
    items.map((model) => modelChoice(knownModel.get(model) ?? { id: model }));
  const defaultSelection =
    (flags.models !== undefined ? defaultFlag : requestedDefault) ??
    chosen ??
    (prompt && selectable.length > 1
      ? selectable[await chooseFromPages(prompt, line, modelPickerTitle, choicesFor(selectable))]
      : prompt || wizard
        ? selectable[0]
        : undefined);
  const defaultModel =
    defaultSelection === undefined || models.includes(defaultSelection)
      ? defaultSelection
      : defaultSelection.startsWith(`${id}/`)
        ? defaultSelection.slice(id.length + 1)
        : defaultSelection;
  if (defaultModel !== undefined && !models.includes(defaultModel))
    throw new AuthError('默认模型必须来自已选择的模型。', 'USAGE');
  if ((prompt || wizard) && (defaultModel === undefined || !selectable.includes(defaultModel)))
    throw new AuthError('请选择可用于对话的默认模型。', 'USAGE');
  {
    const manual = models.filter((model) => !knownModel.has(model)).map((model) => ({ id: model }));
    if (manual.length && plan !== 'coding')
      discovered = [...discovered, ...(await prices(baseUrl, manual, undefined, undefined, protocol))];
  }
  const warnings = await saveProviderLogin(
    {
      providerId: id,
      checkSnapshot,
      baseUrl,
      protocol,
      ...(explicitProtocol ? { explicitProtocol } : {}),
      apiKey,
      ...(reference ? { credentialRef: reference } : {}),
      models,
      discovered,
      ...(expectedExisting === undefined ? {} : { expectedExisting }),
      ...(defaultModel === undefined ? {} : { defaultModel }),
    },
    env,
    root,
  );
  return { provider: id, models, tested: false, ...(warnings.length ? { warnings } : {}), defaultModel };
}

const modelPickerTitle = 'Model · 上下文 / USD/1M（入/出）';

function modelChoice(model: DiscoveredModel): ChoiceItem {
  const shortId = model.id.split('/').at(-1) ?? model.id;
  const { displayName } = model;
  const displayAlias = displayName && modelAlias(displayName);
  const label =
    displayAlias && displayAlias !== modelAlias(model.id) && displayAlias !== modelAlias(shortId)
      ? `${model.id} · ${displayName}`
      : model.id;
  return {
    label,
    detail: `${formatDiscoveredModelCapabilities(model)} · ${modelCost(model) ?? '价格未知'}`,
    ...(model.displayName ? { search: model.displayName } : {}),
  };
}

function modelCost(model: DiscoveredModel): string | undefined {
  const reference = model.referencePricing;
  if (reference)
    return `上游参考价 $${reference.pricing.inputPerMillion}/$${reference.pricing.outputPerMillion} · models.dev/${reference.source}`;
  if (model.pricing) {
    const cost = `$${model.pricing.inputPerMillion}/$${model.pricing.outputPerMillion}`;
    if (model.priceSource === 'models.dev-estimate') return `上游参考价 ${cost} · models.dev`;
    if (model.priceSource === undefined) return `内置参考价 ${cost}`;
    return cost;
  }
}

function wizardModelChoice(model: DiscoveredModel, protocol: ProviderProtocol) {
  const metadata = [
    model.protocol ?? protocol,
    formatDiscoveredModelCapabilities(model),
    (model.reasoningModel ?? !!model.reasoningEfforts?.length) && 'reasoning',
    modelCost(model) ?? '价格未知',
  ];
  return { value: model.id, label: modelChoice(model).label, hint: metadata.filter(Boolean).join(' · ') };
}
