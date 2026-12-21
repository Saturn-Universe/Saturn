import * as Accordion from '@radix-ui/react-accordion';
import * as Switch from '@radix-ui/react-switch';
import type { HostInfo } from './api.js';
import { useLocale } from './locale.js';
import { SearchSelect } from './controls.js';
import type { TaskOptions } from './task-groups.js';
import './task-options.css';

export interface TaskModels {
  org: boolean;
  host: HostInfo;
  mode: import('./api.js').Mode | undefined;
  models: { value: string; label: string; disabled: boolean }[];
}

export function TaskDefaults({
  section,
  options,
  value,
  change,
}: {
  section: number;
  options: TaskModels;
  value: TaskOptions;
  change: (next: TaskOptions) => void;
}) {
  const { t } = useLocale();
  const { models, host, org } = options;
  const active = models.find((m) => m.value === value.profile && !m.disabled);
  const efforts =
    active && !org ? (host.profiles?.find((p) => p.name === active.value)?.reasoningEfforts ?? []) : [];
  const { profile, effort, workerEffort, workerProfile, ...limits } = value;
  const worker = workerProfile ? models.find((m) => m.value === workerProfile && !m.disabled) : active;
  const workerEfforts = workerProfile
    ? (host.profiles?.find((p) => p.name === worker?.value)?.reasoningEfforts ?? [])
    : efforts;
  function reasoning(key: 'effort' | 'workerEffort', label: string) {
    const choices = ['', ...(key === 'workerEffort' ? workerEfforts : efforts)].map((v) => ({
      value: v,
      label: v || t('Mode default', '沿用 Mode'),
    }));
    return (
      <div>
        <span>{label}</span>
        <SearchSelect
          label={label}
          value={value[key] ?? ''}
          options={choices}
          searchable={false}
          onChange={(v) => {
            const next = { ...value };
            if (v) next[key] = v;
            else delete next[key];
            change(next);
          }}
        />
      </div>
    );
  }
  const labels: Record<string, string> = {
    maxTotalTokens: t('Token limit per run', '单次运行 Token 上限'),
    maxTurns: t('Turn limit per run', '单次运行轮次上限'),
    teamMaxConcurrency: t('Concurrent workers', '团队并行成员上限'),
    maxParallelTools: t('Parallel tools', '并行工具上限'),
    maxToolCalls: t('Tool calls per run', '单次工具调用上限'),
    thresholdRatio: t('Compaction threshold', '压缩触发比例'),
    enabled: t('Automatic compaction', '自动压缩'),
    modelMaxAttemptsPerCall: t('Model attempts', '模型单次请求尝试次数'),
    toolMaxAttemptsPerCall: t('Tool attempts', '工具单次调用尝试次数'),
    toolOutcomePolicy: t('Tool failure handling', '工具失败处理'),
    subagentMaxModelAttempts: t('Worker model attempts', '子代理模型尝试上限'),
    wallTimeMs: t('Run duration (ms)', '运行时长（毫秒）'),
    subagentWallTimeMs: t('Worker duration (ms)', '子代理运行时长（毫秒）'),
    toolTimeoutMs: t('Tool timeout (ms)', '工具超时（毫秒）'),
    transportBaseDelayMs: t('Network retry delay (ms)', '网络重试初始延迟（毫秒）'),
    transportMaxDelayMs: t('Network delay limit (ms)', '网络重试最大延迟（毫秒）'),
    minRecentSteps: t('Keep recent steps', '保留最近步骤数'),
    summaryTimeoutMs: t('Summary timeout (ms)', '摘要超时（毫秒）'),
    maxHeadroomTokens: t('Reserved tokens', '预留 Token 上限'),
    headroomRatio: t('Reserved fraction', '预留比例'),
    tailWindowRatio: t('Recent context fraction', '近期上下文占比'),
    preflightWindowRatio: t('Preflight fraction', '预检窗口占比'),
    maxHalvings: t('Maximum halvings', '最多减半次数'),
    minPrefixChars: t('Minimum prefix length', '最短前缀字符数'),
    maxSteps: t('Step limit', '步骤上限'),
    maxModelAttempts: t('Model attempts per run', '单次运行模型尝试上限'),
    baseDelayMs: t('Initial delay (ms)', '初始延迟（毫秒）'),
    maxDelayMs: t('Maximum delay (ms)', '最大延迟（毫秒）'),
    modelTimeoutMs: t('Model timeout (ms)', '模型超时（毫秒）'),
    shellTimeoutMs: t('Shell timeout (ms)', '命令超时（毫秒）'),
    streamIdleTimeoutMs: t('Stream timeout (ms)', '流式空闲超时（毫秒）'),
    requestTotalTimeoutMs: t('Request timeout (ms)', '请求总超时（毫秒）'),
  };
  const groups: Record<string, string> = {
    limits: t('Run limits', '运行限制'),
    retry: t('Retries', '重试策略'),
    compaction: t('Context compaction', '上下文压缩'),
    team: t('Tool settings', '工具配置'),
  };
  const fields = (host.modeTuning?.[options.mode?.ref ?? ''] ?? []).filter(
    (f) => !org || f.key === 'maxTotalTokens',
  );
  function renderField({ key, value: base, max }: (typeof fields)[number]) {
    const legacy = [
      'maxTotalTokens',
      'maxTurns',
      'teamMaxConcurrency',
      'maxParallelTools',
      'maxToolCalls',
    ].includes(key);
    const current = legacy ? value[key as 'maxTurns'] : value.tuning?.[key];
    function set(raw: string) {
      const next = { ...value };
      const target: Record<string, unknown> = legacy ? next : (next.tuning = { ...value.tuning });
      if (raw === '') delete target[key];
      else
        target[key] =
          typeof base === 'number' ? Number(raw) : typeof base === 'boolean' ? raw === 'true' : raw;
      if (next.tuning && !Object.keys(next.tuning).length) delete next.tuning;
      change(next);
    }
    const ratio = key.endsWith('Ratio');
    const choices = typeof base === 'boolean' ? ['true', 'false'] : ['agent_first', 'manual_review'];
    const choice = (v: string) =>
      ({
        true: t('On', '启用'),
        false: t('Off', '关闭'),
        agent_first: t('Agent decides', '由代理判断'),
        manual_review: t('Manual review', '人工复核'),
      })[v] ?? v;
    return (
      <label key={key}>
        {labels[key] ?? key.replace(/([A-Z])/g, ' $1')}
        {typeof base === 'number' ? (
          <input
            type="number"
            min={ratio ? 0.000001 : 1}
            step={ratio ? 'any' : 1}
            max={ratio ? 1 : (max ?? 2147483647)}
            placeholder={base === 0 ? t('No limit', '不限') : String(base)}
            value={String(current ?? '')}
            onChange={(e) => set(e.target.value)}
          />
        ) : (
          <select value={String(current ?? '')} onChange={(e) => set(e.target.value)}>
            <option value="">
              {t('Default', '默认')} · {choice(String(base))}
            </option>
            {choices.map((v) => (
              <option key={v} value={v}>
                {choice(v)}
              </option>
            ))}
          </select>
        )}
      </label>
    );
  }
  function checklist(key: 'disabledSkills' | 'disabledMcpServers', label: string, names: string[]) {
    const disabled = value[key] ?? [];
    return (
      <section className="tool-list">
        <h4>
          {label} · {names.filter((n) => !disabled.includes(n)).length} / {names.length}
        </h4>
        {!names.length && <p>{t('No entries discovered by this Host.', '当前 Host 未发现可用项。')}</p>}
        {names.map((name) => (
          <div className="tool-toggle" key={name}>
            <span>{name}</span>
            <Switch.Root
              aria-label={name}
              checked={!disabled.includes(name)}
              disabled={disabled.length >= 64 && !disabled.includes(name)}
              onCheckedChange={(checked) => {
                const next = { ...value };
                const blocked = checked ? disabled.filter((n) => n !== name) : [...disabled, name];
                if (blocked.length) next[key] = blocked;
                else delete next[key];
                change(next);
              }}
            >
              <Switch.Thumb />
            </Switch.Root>
          </div>
        ))}
      </section>
    );
  }
  return (
    <fieldset className="task-defaults" hidden={section === 0}>
      <div className="task-options">
        {section === 1 && (
          <>
            <div>
              <span>{t('Main model', '主代理模型')}</span>
              <SearchSelect
                label={t('Main model', '主代理模型')}
                value={profile ?? ''}
                options={[
                  { value: '', label: t('Use session model', '沿用会话模型') },
                  ...models.filter((m) => m.value),
                ]}
                onChange={(v) => change({ ...limits, ...(v ? { profile: v } : {}) })}
              />
            </div>
            {profile && !active && (
              <p role="alert">{t('Model unavailable. Select a replacement.', '模型不可用，请重新选择。')}</p>
            )}
            {org ? (
              <p className="muted">
                {t('Organization policy controls reasoning and delegation.', '推理和委派由组织策略控制。')}
              </p>
            ) : (
              <>
                <p className="muted">
                  {profile
                    ? t(
                        'An explicit model for an individual member takes precedence.',
                        '已为单个成员指定模型时，优先使用该成员的设置。',
                      )
                    : t(
                        'Select a main model to configure Workers separately.',
                        '选择主代理模型后，可单独指定子代理模型。',
                      )}
                </p>
                {profile && (
                  <div>
                    <span>{t('Worker model', '子代理模型')}</span>
                    <SearchSelect
                      label={t('Worker model', '子代理模型')}
                      value={workerProfile ?? ''}
                      options={[
                        { value: '', label: t('Mode default or main model', 'Mode 默认或主代理模型') },
                        ...models.filter((m) => m.value),
                      ]}
                      onChange={(v) =>
                        change({
                          ...limits,
                          profile,
                          ...(effort ? { effort } : {}),
                          ...(v ? { workerProfile: v } : {}),
                        })
                      }
                    />
                  </div>
                )}
                {workerProfile && !worker && (
                  <p role="alert">
                    {t('Worker model unavailable. Select a replacement.', '子代理模型不可用，请重新选择。')}
                  </p>
                )}
                {(!!efforts.length || !!workerEfforts.length) && (
                  <div className="task-pair">
                    {!!efforts.length && reasoning('effort', t('Main reasoning', '主代理推理强度'))}
                    {!!workerEfforts.length &&
                      reasoning('workerEffort', t('Worker reasoning', '子代理推理强度'))}
                  </div>
                )}
              </>
            )}
          </>
        )}
        <div hidden={section !== 2}>
          <p className="muted">
            {options.mode?.ref} ·{' '}
            {fields.length
              ? t('Blank fields inherit the values shown.', '留空沿用下方显示的默认值。')
              : t('No configurable fields reported by Host.', 'Host 未返回可配置项。')}
          </p>
          <Accordion.Root type="multiple" defaultValue={fields.length <= 8 ? Object.keys(groups) : ['team']}>
            {Object.entries(groups).map(([group, label]) => {
              const entries = fields.filter(
                (f) => (['maxParallelTools', 'maxToolCalls'].includes(f.key) ? 'team' : f.group) === group,
              );
              return entries.length || (group === 'team' && !org) ? (
                <Accordion.Item key={group} value={group} className="tuning-group">
                  <Accordion.Header>
                    <Accordion.Trigger>
                      {label}
                      <small>
                        {group === 'team' && !org
                          ? t('Team, skills and MCP', '团队、技能与 MCP')
                          : t(entries.length + ' options', entries.length + ' 项')}
                      </small>
                    </Accordion.Trigger>
                  </Accordion.Header>
                  <Accordion.Content className="tuning-body">
                    <div className="task-pair">{entries.map(renderField)}</div>
                    {group === 'team' && !org && (
                      <>
                        <p className="muted">
                          {t(
                            'Uncheck to exclude from this task. Mode permissions still apply.',
                            '取消勾选可在此任务中禁用。可用范围仍受 Mode 权限限制。',
                          )}
                        </p>
                        <div className="resource-checklists">
                          {checklist('disabledSkills', t('Skills', '技能'), [
                            ...new Set((host.discoveredSkills ?? []).map((s) => s.name)),
                          ])}
                          {checklist(
                            'disabledMcpServers',
                            t('MCP services', 'MCP 服务'),
                            (host.mcpServers ?? []).map((s) => s.id),
                          )}
                        </div>
                      </>
                    )}
                  </Accordion.Content>
                </Accordion.Item>
              ) : null;
            })}
          </Accordion.Root>
        </div>
      </div>
    </fieldset>
  );
}
