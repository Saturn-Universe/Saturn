import type { ReactNode } from 'react';
import type { Agent, Metrics } from './api.js';
import { useLocale } from './locale.js';
import './inspector.css';

function compact(tokens: number) {
  const million = tokens >= 1_000_000;
  if (tokens < 1000) return String(tokens);
  const scaled = tokens / (million ? 1_000_000 : 1000);
  return (
    String(scaled >= (million ? 10 : 100) ? Math.round(scaled) : Number(scaled.toFixed(1))) +
    (million ? 'M' : 'k')
  );
}

// Keep the same last-turn basis and rounding as renderDockMetadata in apps/cli/src/tui.ts.
export function MetricsPanel({ metrics }: { metrics?: Metrics | undefined }) {
  const { t, language } = useLocale();
  const {
    lastInputTokens: input,
    lastOutputTokens: output,
    lastCachedInputTokens: cached,
    contextWindow: limit,
    outputTokensPerSec: speed,
  } = metrics ?? {};
  const used = input === undefined ? undefined : input + (output ?? 0);
  const percent = (n: number, total: number, cap: number) =>
    Math.min(cap, Math.max(0, Math.round((n / total) * 100)));
  const context =
    limit !== undefined && limit > 0 && used !== undefined ? percent(used, limit, 999) : undefined;
  const hit =
    input !== undefined && input > 0 && cached !== undefined ? percent(cached, input, 100) : undefined;
  const n = (x?: number) => x?.toLocaleString(language) ?? '—';
  const pct = (x?: number) => (x === undefined ? '—' : x + '%');
  const title = t('Model usage', '模型用量');
  if (input === undefined && output === undefined && cached === undefined && !(speed && speed > 0))
    return (
      <section className="usage-monitor" aria-label={title}>
        <h3>{title}</h3>
        <p className="muted">{t('Usage will appear after a model response.', '模型响应后会显示用量。')}</p>
      </section>
    );
  return (
    <section className="usage-monitor" aria-label={title}>
      <h3>{title}</h3>
      <div className="usage-heading">
        <span>{t('Context', '上下文')} · CTX</span>
        <strong title={n(used) + ' / ' + n(limit)}>
          {context === undefined ? '—' : compact(used!) + ' / ' + compact(limit!)}
        </strong>
      </div>
      {context !== undefined && (
        <div
          className="usage-mesh"
          aria-hidden="true"
          data-level={context >= 85 ? 'high' : context >= 60 ? 'medium' : 'normal'}
        >
          {Array.from({ length: 100 }, (_, i) => (
            <i key={i} data-filled={i < context} />
          ))}
        </div>
      )}
      <div className="usage-heading">
        <small>{t('Last turn', '最近一轮')}</small>
        <small>
          {pct(context)} {t('used', '已用')}
        </small>
      </div>
      <dl className="usage-tokens">
        <div>
          <dt>{t('Input tokens', '输入词元')}</dt>
          <dd>{n(input)}</dd>
        </div>
        <div>
          <dt>{t('Output tokens', '输出词元')}</dt>
          <dd>{n(output)}</dd>
        </div>
        <div>
          <dt>{t('Cached input', '缓存输入')}</dt>
          <dd>{n(cached)}</dd>
        </div>
      </dl>
      <dl className="usage-signals">
        <div>
          <dt>{t('Cache hit rate', '缓存命中率')}</dt>
          <dd>{pct(hit)}</dd>
          {hit !== undefined && (
            <progress
              aria-label={t('Cache hit rate', '缓存命中率')}
              value={hit}
              max={100}
              data-level={hit >= 75 ? 'high' : hit >= 40 ? 'medium' : 'low'}
            />
          )}
        </div>
        <div>
          <dt>{t('Output speed', '生成速度')}</dt>
          <dd>
            {speed !== undefined && speed > 0 ? Math.round(speed) : '—'} <small>t/s</small>
          </dd>
        </div>
      </dl>
    </section>
  );
}

export type TeamMember = {
  id: string;
  parent: string | null;
  status: string;
  agentSessionId?: string | undefined;
};
const phases: Record<string, [string, string]> = {
  waiting: ['Waiting', '等待中'],
  idle: ['Idle', '空闲'],
  queued: ['Queued', '排队中'],
  created: ['Created', '已创建'],
  running: ['Running', '运行中'],
  paused: ['Paused', '已暂停'],
  completed: ['Completed', '已完成'],
  failed: ['Failed', '失败'],
  interrupted: ['Interrupted', '已中断'],
  stopped: ['Stopped', '已停止'],
  cancelling: ['Stopping', '停止中'],
  cancelled: ['Cancelled', '已取消'],
  thinking: ['Thinking', '思考中'],
  streaming: ['Writing', '输出中'],
  tool: ['Using tool', '调用工具'],
  waiting_approval: ['Needs approval', '待审批'],
  compacting: ['Compacting', '压缩中'],
  retrying: ['Retrying', '重试中'],
};

export function AgentTree({
  members,
  agents,
  status,
  selected,
  onSelect,
}: {
  members: readonly TeamMember[];
  agents?: Record<string, Agent> | undefined;
  status?: string | undefined;
  selected: string;
  onSelect: (id: string) => void;
}) {
  const { t } = useLocale();
  if (!members.length && !status && !agents?.main)
    return <p className="muted">{t('No active execution', '当前没有运行中的任务')}</p>;
  const byId = new Map(members.map((m) => [m.id, m]));
  const main = byId.get('main') ?? { id: 'main', parent: null, status: status ?? 'idle' };
  const children = new Map<string, TeamMember[]>();
  for (const m of byId.values()) {
    if (m.id === 'main') continue;
    const parent = m.parent && byId.has(m.parent) ? m.parent : 'main';
    const siblings = children.get(parent) ?? [];
    siblings.push(m);
    children.set(parent, siblings);
  }
  const visited = new Set<string>();
  function branch(m: TeamMember): ReactNode {
    if (visited.has(m.id)) return null;
    visited.add(m.id);
    const agent = agents?.[m.id];
    const phase = agent?.phase ?? m.status;
    const label = Object.hasOwn(phases, phase) ? t(...phases[phase]!) : phase;
    const name = m.id === 'main' ? t('Main agent', '主代理') : m.id;
    const nested = children.get(m.id);
    return (
      <li key={m.id}>
        <button
          type="button"
          className="inspector-agent"
          aria-pressed={selected === m.id}
          title={[name, label, agent?.currentTool].filter(Boolean).join(' · ')}
          onClick={() => onSelect(m.id)}
        >
          <span className="agent-dot" aria-hidden="true" data-phase={phase} />
          <span className="agent-label">{name}</span>
          <small>{label}</small>
          {agent?.currentTool && <code>{agent.currentTool}</code>}
        </button>
        {nested && <ul>{nested.map(branch)}</ul>}
      </li>
    );
  }
  return (
    <ul className="inspector-members">
      {branch(main)}
      {members.map(branch)}
    </ul>
  );
}
