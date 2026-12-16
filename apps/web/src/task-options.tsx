import { useState } from 'react';
import type { HostInfo } from './api.js';
import { useLocale } from './locale.js';
import { SearchSelect } from './controls.js';
import type { TaskOptions } from './task-groups.js';
import './task-options.css';

export interface TaskModels {
  org: boolean;
  host: HostInfo;
  models: { value: string; label: string; disabled: boolean }[];
}

export function TaskDefaults({
  options,
  value,
  change,
}: {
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
  const [open, setOpen] = useState(!!profile || !!limits.maxTotalTokens || !!limits.maxTurns);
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
  function number(key: 'maxTotalTokens' | 'maxTurns', label: string, max: number) {
    return (
      <label>
        {label}
        <input
          type="number"
          inputMode="numeric"
          placeholder={t('Mode default', '沿用 Mode')}
          min={1}
          max={max}
          step={1}
          value={value[key] ?? ''}
          onChange={(e) => {
            const next = { ...value };
            if (e.target.value) next[key] = Number(e.target.value);
            else delete next[key];
            change(next);
          }}
        />
      </label>
    );
  }
  return (
    <fieldset className="task-defaults">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <strong>{t('Advanced settings', '高级设置')}</strong>
        <span>
          {active?.label ?? t('Session defaults', '沿用会话')}　{open ? '−' : '＋'}
        </span>
      </button>
      {open && (
        <div className="task-options">
          <p className="muted">
            {t(
              'Applies to future runs across all sessions in this task.',
              '对该任务下所有会话的后续运行生效。',
            )}
          </p>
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
          <div className="task-pair">
            {number('maxTotalTokens', t('Token limit per run', '单次运行 Token 上限'), 10000000)}
            {!org && number('maxTurns', t('Turn limit per run', '单次运行轮次上限'), 10000)}
          </div>
          <p className="muted">
            {org
              ? t('The organization budget still applies.', '仍受组织预算限制。')
              : t('Blank limits use the Mode and Host defaults.', '留空时使用 Mode 和 Host 的默认限制。')}
          </p>
        </div>
      )}
    </fieldset>
  );
}
