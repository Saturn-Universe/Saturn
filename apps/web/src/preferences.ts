import { useState } from 'react';
import type { HostInfo, Identity } from './api.js';
import { useLocale } from './locale.js';

type Choice = { model: string; effort: string };
type Defaults = Choice & { mode: string };

function readChoice(key: string): Defaults {
  const empty = { model: '', effort: '', mode: '' };
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? 'null');
    for (const field of ['model', 'effort', 'mode'] as const) {
      if (typeof raw?.[field] === 'string') empty[field] = raw[field];
    }
  } catch {
    /* Storage is optional. */
  }
  return empty;
}

// Only preference identifiers belong here. The Host owns provider configuration.
export function usePreferences(scope: string, id: string, host: HostInfo, member: Identity | undefined) {
  const { t } = useLocale();
  const [cache] = useState(() => new Map<string, Defaults>());
  const [, render] = useState(0);
  const key = (session: string) => 'saturn.preferences.' + JSON.stringify([scope, session]);
  function read(session: string) {
    const k = key(session);
    if (!cache.has(k)) cache.set(k, readChoice(k));
    return cache.get(k)!;
  }
  function save(session: string, patch: Partial<Defaults>) {
    const value = { ...read(session), ...patch };
    cache.set(key(session), value);
    try {
      localStorage.setItem(key(session), JSON.stringify(value));
    } catch {
      /* Keep changes in memory. */
    }
    render((x) => x + 1);
  }
  const models = member
    ? (member.providers ?? []).map((item) => ({
        value: item.id,
        label: item.label + ' · ' + item.modelId,
        disabled: false,
      }))
    : [
        {
          value: '',
          label: t('Host default', 'Host 默认') + (host.modelId ? ' · ' + host.modelId : ''),
          disabled: false,
        },
        ...(host.profiles ?? []).map((item) => ({
          value: item.name,
          label:
            item.name +
            (item.modelId && !item.name.endsWith('/' + item.modelId) ? ' · ' + item.modelId : '') +
            (item.ready === false ? t(' (not ready)', '（未就绪）') : ''),
          disabled: item.ready === false,
        })),
      ];
  function resolve(choice: Choice) {
    const found = models.find((item) => item.value === choice.model && !item.disabled);
    const model = found?.value ?? models[0]?.value ?? '';
    const efforts = member
      ? []
      : ((model ? host.profiles?.find((p) => p.name === model)?.reasoningEfforts : host.reasoningEfforts) ??
        []);
    const effort = found && efforts.includes(choice.effort) ? choice.effort : '';
    return { model, effort, efforts, missing: !!choice.model && !found };
  }
  const saved = read('');
  const defaults = resolve(saved);
  const current = id ? resolve(read(id)) : defaults;
  const options = host.availableModes ?? [];
  const available =
    host.activeMode && !options.some((m) => m.ref === host.activeMode?.ref)
      ? [host.activeMode, ...options]
      : options;
  const allowed = member?.allowedModes;
  const modes = allowed ? available.filter((m) => allowed.includes(m.ref)) : available;
  const mode =
    modes.find((m) => m.ref === saved.mode)?.ref ??
    modes.find((m) => m.ref === host.activeMode?.ref)?.ref ??
    modes[0]?.ref ??
    '';
  return {
    models,
    current,
    defaults,
    mode,
    modes,
    chooseMode: (mode: string) => save('', { mode }),
    chooseModel: (model: string, session = id) => save(session, { model, effort: '' }),
    chooseEffort: (effort: string, session = id) =>
      save(session, { model: resolve(read(session)).model, effort }),
    initialize: (session: string) => save(session, { model: defaults.model, effort: defaults.effort }),
  };
}
export type Preferences = ReturnType<typeof usePreferences>;
