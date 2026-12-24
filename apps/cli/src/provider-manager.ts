import { isCancel } from '@clack/prompts';
import {
  isLoopbackProviderEndpoint,
  NO_PROVIDER_CREDENTIAL,
  normalizeProviderBaseUrl,
  providerIdSchema,
  providerPresets,
  providerPresetCredentialKeys,
  resolveCredentialMap,
  type ProviderProtocol,
} from '@saturn-universe/protocol';
import {
  editableProvider,
  layeredProviderNames,
  preflightProviderWrite,
  providerImpact,
  providerLoginChoices,
  removeProviderLogin,
  reusableProviderCredentialRefs,
  saveProviderLogin,
} from './auth-config.js';
import { AuthError } from './cli-diagnostics.js';
import { cliDisplay, cleanText } from './cli-display.js';
import { discoverProviderModels, wizardModelChoice } from './provider-catalog.js';
import { cachedEnrichment } from './provider-pricing.js';
import { glmPlan, supportsTextModel, type DiscoveredModel } from './provider-discovery.js';
import { customProtocols, providerWizard } from './provider-wizard.js';
import { validateProviderApiKey, validateProviderModels } from './provider-validation.js';
import {
  confirmProvider,
  ExitProviderMenu,
  inputStep,
  pickModels,
  PreviousStep,
  selectStep,
  serviceHome,
  type Stage,
} from './provider-terminal.js';

type Context = Pick<Parameters<typeof discoverProviderModels>[0], 'probe' | 'prices'> & {
  env: NodeJS.ProcessEnv;
  root: string;
};
type ProfileAction = (
  action: 'test' | 'use',
  profile: string,
  writeLine: (s: string) => void,
) => Promise<void>;
type Choices = Awaited<ReturnType<typeof providerLoginChoices>>;
const protocols: Record<(typeof customProtocols)[number], string> = {
  'openai-chat': 'OpenAI Chat',
  'openai-responses': 'OpenAI Responses',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
};
function groups(choices: Choices) {
  const map = new Map<string, { id: string; label: string; count: number; profiles: Choices }>();
  for (const item of choices) {
    if (!item.display.removable) continue;
    let group = map.get(item.providerId);
    if (!group) {
      const label = item.display.id + (item.providerId === item.display.id ? '' : ' #' + (map.size + 1));
      group = { label, id: item.providerId, count: 0, profiles: [] };
      map.set(item.providerId, group);
    }
    group.count++;
    group.profiles.push(item);
  }
  return [...map.values()];
}

async function remove(ctx: Context, id: string, label: string, choices: Choices, check: () => Promise<void>) {
  const impact = await providerImpact(id, ctx.env);
  if (impact.blocked) throw new AuthError('该服务仍被模型池使用，请先从模型池移除。');
  const details = [];
  if (impact.shared) details.push('此密钥仍用于其他服务，不会被删除。');
  if (impact.current) {
    const replacement = choices.find((c) => c.profileName === impact.replacement);
    details.push(
      !impact.replacement
        ? '删除后将不再有默认模型。'
        : replacement
          ? '默认模型将切换为 ' + replacement.display.profile + '。'
          : '删除后将更换默认模型。',
    );
  }
  if (impact.tasks) details.push('将清除 ' + impact.tasks + ' 项任务模型设置。');
  if (
    !(await confirmProvider('删除服务', '确认删除 ' + label + ' 及其 ' + impact.count + ' 个模型？', details))
  )
    return '';
  await removeProviderLogin(id, false, ctx.env, true, false, check);
  return '已删除服务 ' + label;
}

export async function removeFromTerminal(
  ctx: Context,
  id: string,
  keep: boolean,
  check: () => Promise<void>,
) {
  const choices = await providerLoginChoices(ctx.env, ctx.root);
  const group = groups(choices).find((g) => g.id === id);
  if (!group) throw new AuthError('未找到可管理的服务。');
  try {
    if (!keep) return await remove(ctx, id, group.label, choices, check);
    if (!(await confirmProvider('移除密钥', '确认移除 ' + group.label + ' 的密钥并保留服务配置？')))
      return '';
    await removeProviderLogin(id, true, ctx.env, true, false, check);
    return '已移除密钥。';
  } catch (error) {
    if (error instanceof ExitProviderMenu) return '';
    throw error;
  }
}

async function setup(
  ctx: Context,
  action: 'add' | 'edit' | 'models',
  check: () => Promise<void>,
  target?: string,
) {
  const { env, root } = ctx;
  const ids = await layeredProviderNames(env);
  const edit = action === 'edit',
    manage = action === 'models';
  const preset =
    action === 'add' && !target
      ? providerPresets[
          await selectStep(
            { title: '添加服务' },
            '选择服务商',
            providerPresets.map((p) => (p.id === 'custom' ? '自定义 Custom' : p.label)),
            0,
            true,
          )
        ]
      : providerPresets.find((p) => p.id === target);
  const custom = action === 'add' && preset?.id === 'custom';
  const original = custom ? undefined : (target ?? preset?.id);
  const previous = original && ids.has(original) ? await editableProvider(original, env, root) : undefined;
  if (action !== 'add' && !previous) throw new AuthError('该服务已变更，请重新选择。');
  let id = original ?? '',
    url = previous?.baseURL ?? preset?.defaultBaseUrl ?? '';
  let protocol: ProviderProtocol = previous?.protocol ?? preset?.defaultProtocol ?? 'openai-chat';
  let models = previous?.models ?? [];
  const prices = ctx.prices ?? cachedEnrichment(env);
  let ref: string | undefined,
    apiKey = '';
  let step = manage ? 4 : edit || custom ? 0 : 3;
  const start = step;
  const title = edit ? '编辑服务' : '添加服务';
  let retry = false;
  const stage = (): Stage => ({
    title,
    progress: step + 1 + ' / ' + (edit ? 4 : 5),
    done: (
      [
        ['服务名称', id],
        ['接口地址', url],
        ['协议', protocol],
      ] as [string, string][]
    ).slice(0, step),
  });
  const validKey = (key: string) => validateProviderApiKey(key, id, url);
  const { values } = await resolveCredentialMap(root, env);

  let discovered: readonly DiscoveredModel[] = [];
  for (;;) {
    try {
      if (step === 0) {
        id = await inputStep(stage(), '服务名称', id, false, (value) =>
          !providerIdSchema.safeParse(value).success
            ? '请输入有效的服务名称'
            : ids.has(value) && value !== previous?.id
              ? '服务名称已存在'
              : undefined,
        );
        step++;
        continue;
      }
      if (step === 1) {
        url = normalizeProviderBaseUrl(
          await inputStep(stage(), '接口地址', url, false, (v) =>
            normalizeProviderBaseUrl(v) ? undefined : '请输入完整的 HTTP 或 HTTPS 地址',
          ),
        )!;
        step++;
        continue;
      }
      if (step === 2) {
        protocol =
          customProtocols[
            await selectStep(
              stage(),
              '选择协议',
              customProtocols.map((p) => protocols[p]),
              Math.max(
                0,
                customProtocols.findIndex((p) => p === protocol),
              ),
            )
          ]!;
        step++;
        continue;
      }
      if (step === 3) {
        apiKey = '';
        ref = undefined;
        const sameOrigin = previous && new URL(previous.baseURL).origin === new URL(url).origin;
        const presetKeys =
          preset?.defaultBaseUrl && new URL(preset.defaultBaseUrl).origin === new URL(url).origin
            ? providerPresetCredentialKeys(preset)
            : [];
        const refs = await reusableProviderCredentialRefs(previous?.id ?? id, url, presetKeys, env);
        const reusable =
          sameOrigin && previous.ref !== NO_PROVIDER_CREDENTIAL
            ? previous.ref
            : refs.find((r) => values.get(r.slice(4))?.trim());
        const choices: { label: string; ref?: string }[] = [];
        if (reusable && values.get(reusable.slice(4))?.trim())
          choices.push({ label: '使用现有密钥', ref: reusable });
        if (isLoopbackProviderEndpoint(url)) choices.push({ label: '无需密钥', ref: NO_PROVIDER_CREDENTIAL });
        choices.push({ label: '输入新密钥' });
        if (!retry && choices.length > 1)
          ref =
            choices[
              await selectStep(
                stage(),
                'API 密钥',
                choices.map((c) => c.label),
              )
            ]!.ref;
        if (ref) apiKey = ref === NO_PROVIDER_CREDENTIAL ? '' : values.get(ref.slice(4))!;
        else
          apiKey = await inputStep(
            stage(),
            retry ? '鉴权失败，请重新输入 API 密钥' : 'API 密钥',
            '',
            true,
            validKey,
          );
        retry = false;
        if (edit) {
          const issue = ref !== NO_PROVIDER_CREDENTIAL && validKey(apiKey);
          if (issue) throw new AuthError(issue);
          break;
        }
        step++;
        continue;
      }
      if (manage && previous) {
        ref = previous.ref;
        apiKey = ref === NO_PROVIDER_CREDENTIAL ? '' : (values.get(ref.slice(4)) ?? '');
        if (ref !== NO_PROVIDER_CREDENTIAL && !apiKey) throw new AuthError('缺少密钥，请按 E 编辑服务。');
      }
      const problem = ref !== NO_PROVIDER_CREDENTIAL && validKey(apiKey);
      if (problem) throw new AuthError(problem);
      await check();
      const result = await providerWizard.fetchModels((signal) =>
        discoverProviderModels({
          providerId: id,
          baseUrl: url,
          apiKey,
          signal,
          prices,
          ...(custom || previous ? { explicitProtocol: protocol } : {}),
          ...(preset && preset.defaultBaseUrl === url ? { preset } : {}),
          ...(ctx.probe ? { probe: ctx.probe } : {}),
        }),
      );
      if (result?.authFailed) {
        if (manage) throw new AuthError('鉴权失败，请按 E 编辑服务。');
        retry = true;
        step = 3;
        continue;
      }
      if (result) protocol = result.protocol;
      discovered = result?.discovered ?? [];
      const candidates = new Map((result?.candidates ?? []).map((m) => [m.id, m]));
      for (const model of previous?.models ?? [])
        if (!candidates.has(model)) candidates.set(model, { id: model });
      const safe = (s: string) => cleanText(apiKey ? s.replaceAll(apiKey, '[redacted]') : s);
      if (result?.candidates.length) {
        const choices = [...candidates.values()].map((model) => {
          const item = wizardModelChoice(model, protocol);
          return { ...item, label: safe(item.label), hint: safe(item.hint) };
        });
        models = await pickModels(choices, previous?.models, safe(id));
      } else {
        const manual = await inputStep(
          { title: '手动添加模型', progress: safe(id) },
          '未获取到模型列表，请输入模型 ID（逗号分隔）',
          models.join(','),
          false,
          (v) => (!v ? '请至少填写一个模型' : undefined),
        );
        models = [...new Set(manual.split(/[,，]/).map((s) => s.trim()))];
      }
      break;
    } catch (error) {
      if (!(error instanceof PreviousStep) || step === start) throw error;
      retry = false;
      step--;
    }
  }
  const problem = validateProviderModels(id, models, protocol, discovered, apiKey);
  if (problem) throw new AuthError(problem);
  const known = new Map(discovered.map((m) => [m.id, m]));
  const first = models.find((m) => supportsTextModel(known.get(m) ?? { id: m }));
  if (!first) throw new AuthError('请至少选择一个对话模型。');
  if (
    previous?.defaultModel &&
    !models.includes(previous.defaultModel) &&
    !(await confirmProvider('保存更改', '当前默认模型已取消勾选，确认保存？', [
      '默认模型将切换为 ' + id + '/' + first + '。',
    ]))
  )
    return '';
  const manual = models.filter((m) => !known.has(m)).map((id) => ({ id }));
  if (!edit && manual.length && glmPlan(url) !== 'coding')
    discovered = [...discovered, ...(await prices(url, manual, undefined, undefined, protocol))];
  const warnings = await saveProviderLogin(
    {
      providerId: id,
      baseUrl: url,
      protocol,
      apiKey,
      models,
      discovered,
      checkSnapshot: check,
      expectedExisting: !!previous,
      ...(ref ? { credentialRef: ref } : {}),
      ...(custom || edit ? { explicitProtocol: protocol } : {}),
      ...(edit && previous ? { renameFrom: previous.id } : {}),
      defaultModel: first,
      preserveDefault: true,
    },
    env,
    root,
  );
  return (
    (previous ? '已保存 ' : '已添加 ') +
    id +
    ' · ' +
    models.length +
    ' 个模型' +
    (warnings.length ? ' · 部分参数使用默认值' : '')
  );
}

export async function manageProviders(ctx: Context, runProfile: ProfileAction, addOnly?: string) {
  // Keep the console in raw mode across asynchronous configuration writes.
  // Otherwise a pending cooked ReadConsole can swallow the next shortcut on Windows.
  const input = process.stdin;
  const wasRaw = !!input.isRaw;
  const flowing = input.readableFlowing === true;
  input.setRawMode(true);
  try {
    await runMenu(ctx, runProfile, addOnly);
  } finally {
    if (!flowing) input.pause();
    input.setRawMode(wasRaw);
  }
}

async function runMenu(ctx: Context, runProfile: ProfileAction, addOnly?: string) {
  const { env, root } = ctx;
  const ui = cliDisplay();
  let index = 0,
    message = '';
  for (;;) {
    let inMenu = false;
    try {
      if (addOnly !== undefined) {
        const check = await preflightProviderWrite(env, root, addOnly || undefined);
        const saved = await setup(ctx, 'add', check, addOnly || undefined);
        if (saved) process.stdout.write(ui.success(saved) + '\n');
        return;
      }
      const choices = await providerLoginChoices(env, root);
      const providers = groups(choices);
      const selected = await serviceHome(providers, index, message);
      inMenu = true;
      index = selected.index;
      message = '';
      const { action } = selected;
      if (action === 'exit') return;
      const item = providers[index];
      if (action === 'use' || action === 'test') {
        const profiles = item!.profiles.filter(
          (p) => p.display.configured && supportsTextModel({ id: p.modelId }),
        );
        if (!profiles.length) throw new AuthError('没有已配置的对话模型。');
        const i = await selectStep(
          { title: action === 'use' ? '切换默认模型' : '测试模型' },
          item!.label,
          profiles.map((p) => p.display.model),
          0,
          true,
        );
        await runProfile(action, profiles[i]!.profileName, (s) => {
          message = ui.success(s);
        });
        continue;
      }
      const check = await preflightProviderWrite(env, root);
      if (
        action !== 'add' &&
        action !== 'remove' &&
        item!.profiles.some((p) => p.display.id !== p.providerId || p.modelId !== p.display.model)
      )
        throw new AuthError('此服务包含隐藏字段，请在配置文件中编辑。');
      const result =
        action === 'remove'
          ? await remove(ctx, item!.id, item!.label, choices, check)
          : await setup(ctx, action, check, action === 'add' ? undefined : item!.id);
      if (result) message = ui.success(result);
    } catch (error) {
      if (error instanceof ExitProviderMenu) return;
      if (error instanceof PreviousStep || isCancel(error)) {
        if (addOnly !== undefined) return;
        continue;
      }
      if (inMenu && error instanceof AuthError) {
        message = ui.paint('status.error', '! ' + cleanText(error.detail));
        continue;
      }
      throw error;
    }
  }
}
