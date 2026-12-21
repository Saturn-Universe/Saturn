import { McpServices } from './mcp-services.js';
import { Wiki } from './wiki.js';
import { taskStatus } from './task-orbit.js';
import { Notebook, type Capture } from './notebook.js';
import { LocalExtensions } from './local-extensions.js';
import { competitionView } from './task-workspace.js';
import { useRef, useState, useEffect } from 'react';
import {
  modeSessions,
  rpc,
  type HostInfo,
  type Session,
  type HistoryMessage,
  type SessionDetails,
} from './api.js';
import { useLocale } from './locale.js';
import { Dialog, Tabs, SearchSelect } from './controls.js';
import { listTasks, load, taskStorage, type Task } from './task-groups.js';
import { TaskEvidence } from './task-evidence.js';
import { ArtifactShelf } from './artifact-shelf.js';
import { TaskTrace } from './task-trace.js';

export type ResourceView = 'knowledge' | 'skills' | 'mcp' | 'queue' | 'files' | 'usage';
interface CenterProps {
  mode: string | undefined;
  view?: ResourceView;
  root: string;
  scope: string;
  sessions: Session[];
  current: string;
  host: HostInfo;
  org: boolean;
  close: () => void;
  open: (s: Session) => void;
}

export function ResourceCenter({
  mode,
  view,
  root,
  scope,
  sessions,
  current,
  host,
  org,
  close,
  open,
}: CenterProps) {
  const { t, zh } = useLocale();
  const notebook = useRef<Capture>(null);
  const [personal, showPersonal] = useState(false);
  const [selectedTab, change] = useState('files');
  const tab = view ?? selectedTab;
  const [extra, extend] = useState<Session[]>([]);
  const [busy, setBusy] = useState(false);
  const [more, setMore] = useState(true);
  const [error, fail] = useState(false);
  const [selected, choose] = useState(current);
  const [group, pick] = useState('');
  const items = [
    { value: 'files', label: t('Artifacts', '产物库') },
    { value: 'knowledge', label: t('Knowledge', '知识库') },
    { value: 'activity', label: t('Activity & usage', '活动与用量') },
    { value: 'skills', label: t('Skills', '技能') },
    { value: 'mcp', label: view ? t('MCP services', 'MCP 服务') : 'MCP' },
    ...(view
      ? [
          { value: 'queue', label: t('Activity queue', '活动队列') },
          { value: 'usage', label: t('Usage', '用量统计') },
        ]
      : []),
  ];
  const all = [...new Map([...sessions, ...extra].map((s) => [s.id, s])).values()];
  const modes = host.availableModes ?? [];
  const [synced, setSynced] = useState(new Map<string, Task[]>());
  const refs = JSON.stringify([
    ...new Set(
      all
        .map((s) => s.modeRef)
        .filter(
          (r): r is string => !!r && r === mode && modes.some((m) => m.ref === r && competitionView(m)),
        ),
    ),
  ]);
  useEffect(() => {
    let active = true;
    async function read() {
      for (const ref of JSON.parse(refs) as string[]) {
        if (!active) return;
        try {
          const tasks = await listTasks(root, ref);
          if (active) setSynced((previous) => new Map(previous).set(ref, tasks));
        } catch {
          if (active) fail(true);
        }
      }
    }
    void read();
    return () => {
      active = false;
    };
  }, [root, refs]);
  const groups = modes
    .filter((m) => m.ref === mode && competitionView(m))
    .flatMap((m) => {
      const rows = all.filter((s) => s.modeRef === m.ref);
      if (!rows.length) return [];
      const ids = new Set(rows.map((s) => s.id));
      const saved = (synced.get(m.ref) ?? load(taskStorage(scope, m.ref))).filter((task) =>
        task.sessions.some((id) => ids.has(id)),
      );
      const known = new Set(saved.flatMap((g) => g.sessions));
      return [
        ...saved,
        ...rows
          .filter((s) => !known.has(s.id))
          .map((s) => ({ id: 'legacy:' + s.id, name: s.title || s.id, sessions: [s.id] })),
      ].map((task) => ({ ...task, id: JSON.stringify([m.ref, task.id]) }));
    });
  const task = groups.find((g) => g.id === group);
  const session = all.find((s) => s.id === selected) ?? all[0];
  async function older() {
    setBusy(true);
    fail(false);
    try {
      const result = await modeSessions(root, mode, sessions.length + extra.length);
      extend((prev) => [...prev, ...result]);
      setMore(result.length === 30);
    } catch {
      fail(true);
    } finally {
      setBusy(false);
    }
  }
  const files = tab === 'files';
  const inventory = tab === 'skills' || tab === 'mcp';
  const body = (
    <div className="resource-center">
      {!view && (
        <div className="resource-nav">
          <Tabs label={t('Resource views', '资源视图')} items={items} value={tab} onChange={change} />
        </div>
      )}
      <div
        className="resource-scroll"
        key={tab}
        role={view ? 'region' : 'tabpanel'}
        aria-label={items.find((i) => i.value === tab)?.label}
      >
        <div className="resource-head">
          <small title={root}>
            {t('Workspace', '工作区')}　/　{root.split(/[\\/]/).filter(Boolean).at(-1) || root}
          </small>
          {view && (
            <button className="secondary" onClick={close}>
              {t('Back to task view', '返回任务视图')}
            </button>
          )}
          <h3>{items.find((i) => i.value === tab)?.label}</h3>
        </div>
        {tab === 'knowledge' && !org && (
          <Tabs
            label={t('Source', '来源')}
            items={[
              { value: 'wiki', label: t('Knowledge Wiki', '中心知识库') },
              { value: 'personal', label: t('Session notes', '会话与笔记') },
            ]}
            value={personal ? 'personal' : 'wiki'}
            onChange={(v) => showPersonal(v === 'personal')}
          />
        )}
        {tab === 'knowledge' && !org && !personal ? (
          <Wiki key={mode} root={root} mode={mode ?? 'default@1'} />
        ) : tab === 'queue' ? (
          <section className="activity-queue">
            {all.length === 0 && <p className="muted">{t('No active sessions.', '暂无活跃会话。')}</p>}
            {all.map((row) => (
              <button key={row.id} onClick={() => open(row)}>
                <strong>{row.title || row.id}</strong>
                <small>
                  {row.latestRunStatus ? taskStatus(row.latestRunStatus, zh) : t('No runs', '未运行')}
                </small>
                <span>↗</span>
              </button>
            ))}
            {more && sessions.length === 30 && (
              <button disabled={busy} onClick={() => void older()}>
                {t('Load older sessions', '加载更多会话')}
              </button>
            )}
            {error && <p role="alert">{t('Could not load sessions.', '无法加载会话。')}</p>}
          </section>
        ) : tab === 'mcp' && !org ? (
          <McpServices key={root} host={host} root={root} />
        ) : inventory ? (
          <Inventory root={root} host={host} skills={tab === 'skills'} org={org} />
        ) : (
          <>
            <div className="resource-tools">
              {files ? (
                <SearchSelect
                  label={t('Scope', '范围')}
                  value={task?.id ?? ''}
                  onChange={pick}
                  options={[
                    { value: '', label: t('Entire workspace', '整个工作区') },
                    ...groups.map((g) => ({ value: g.id, label: g.name })),
                  ]}
                />
              ) : (
                session && (
                  <SearchSelect
                    label={t('Session', '会话')}
                    value={session.id}
                    onChange={choose}
                    options={all.map((s) => ({ value: s.id, label: s.title || s.id }))}
                  />
                )
              )}
              {more && sessions.length === 30 && (
                <button className="secondary" disabled={busy} onClick={() => void older()}>
                  {t('Load older sessions', '加载更多会话')}
                </button>
              )}
              {!files && session && (
                <button className="resource-refresh" onClick={() => open(session)}>
                  {t('Open conversation', '打开对话')} ↗
                </button>
              )}
            </div>
            {error && (
              <p role="alert">
                {t('Could not load older sessions. Try again.', '无法加载更早的会话，请重试。')}
              </p>
            )}
            {tab === 'knowledge' && (
              <Notebook
                ref={notebook}
                key={scope}
                scope={scope}
                sessions={all}
                current={session?.id ?? ''}
                choose={choose}
              />
            )}
            {files ? (
              <ArtifactShelf root={root} {...(task ? { sessionIds: task.sessions } : {})} />
            ) : session ? (
              <SessionResources
                capture={(title, body) => notebook.current?.add(title, body)}
                key={session.id}
                session={session}
                root={root}
                org={org}
                activity={tab === 'activity' || tab === 'usage'}
                usageOnly={tab === 'usage'}
              />
            ) : (
              <p className="resource-empty">{t('No active sessions.', '暂无活跃会话。')}</p>
            )}
          </>
        )}
      </div>
    </div>
  );
  return view ? (
    body
  ) : (
    <Dialog title={t('Resources', '资源中心')} close={close}>
      {body}
    </Dialog>
  );
}

type Usage = {
  modelId?: string;
  total?: { inputTokens: number; outputTokens: number; cachedInputTokens: number };
  avgOutputTokensPerSec?: number;
};
type History = { messages: HistoryMessage[]; nextBefore?: string; through?: string };
function SessionResources({
  capture,
  session,
  root,
  activity,
  usageOnly,
  org,
}: {
  capture: Capture['add'];
  session: Session;
  root: string;
  activity: boolean;
  usageOnly: boolean;
  org: boolean;
}) {
  const { t } = useLocale();
  const [state, show] = useState<{ history: History; run: string; usage?: Usage | undefined }>();
  const [error, fail] = useState(false);
  const [loading, setLoading] = useState(false);
  const [revision, retry] = useState(0);
  useEffect(() => {
    let live = true;
    const options = { workspaceRoot: root },
      sessionId = session.id;
    fail(false);
    show(undefined);
    void Promise.all([
      rpc<History>({ type: 'session.history', sessionId, limit: 24 }, options),
      rpc<SessionDetails>({ type: 'session.query', sessionId }, options),
      activity ? rpc<Usage>({ type: 'session.usage', sessionId }, options).catch(() => undefined) : undefined,
    ]).then(
      ([history, detail, usage]) => {
        if (!live) return;
        if (detail.result.id !== sessionId) {
          fail(true);
          return;
        }
        show({ history: history.result, run: detail.result.latestRun?.id ?? '', usage: usage?.result });
      },
      () => {
        if (live) fail(true);
      },
    );
    return () => {
      live = false;
    };
  }, [revision, session.id, root, activity]);
  async function earlier() {
    if (!state?.history.nextBefore || loading) return;
    setLoading(true);
    try {
      const { result } = await rpc<History>(
        {
          type: 'session.history',
          sessionId: session.id,
          limit: 24,
          before: state.history.nextBefore,
          through: state.history.through,
        },
        { workspaceRoot: root },
      );
      show({
        ...state,
        history: {
          ...result,
          messages: [
            ...new Map([...result.messages, ...state.history.messages].map((m) => [m.id, m])).values(),
          ],
        },
      });
    } catch {
      fail(true);
    } finally {
      setLoading(false);
    }
  }
  if (error)
    return (
      <p role="alert">
        {t('Session unavailable.', '无法读取会话。')}{' '}
        <button className="secondary" onClick={() => retry((v) => v + 1)}>
          {t('Retry', '重试')}
        </button>
      </p>
    );
  if (!state) return <p role="status">{t('Loading…', '正在加载…')}</p>;
  const { history, run, usage } = state;
  const stats = usage?.total;
  return (
    <>
      {activity && (
        <div className="resource-metrics">
          {[
            [t('Input tokens', '输入词元'), stats?.inputTokens],
            [t('Output tokens', '输出词元'), stats?.outputTokens],
            [t('Cached input', '缓存输入'), stats?.cachedInputTokens],
            ['TPS', usage?.avgOutputTokensPerSec],
          ].map(([label, value]) => (
            <div key={label}>
              <small>{label}</small>
              <strong>{value?.toLocaleString() ?? '—'}</strong>
            </div>
          ))}
        </div>
      )}
      {!usageOnly && history.nextBefore && (
        <button className="secondary" disabled={loading} onClick={() => void earlier()}>
          {t('Load earlier messages', '加载更早的消息')}
        </button>
      )}
      {usageOnly ? null : activity ? (
        <TaskTrace
          root={root}
          sessionId={session.id}
          agent={t('Main agent', '主代理')}
          messages={history.messages}
        />
      ) : (
        <>
          <p className="muted">
            {t(
              'Structured facts from the latest Run. Select a fact to trace its source.',
              '展示最近一次运行中的结构化事实。选择事实可查看来源和证据。',
            )}
          </p>
          <TaskEvidence
            capture={capture}
            kind="facts"
            root={root}
            org={org}
            messages={history.messages}
            runId={run}
            sessionId={session.id}
          />
        </>
      )}
    </>
  );
}

function Inventory({
  root,
  host: initial,
  skills,
  org,
}: {
  root: string;
  host: HostInfo;
  skills: boolean;
  org: boolean;
}) {
  const { t } = useLocale();
  const [query, search] = useState('');
  const [page, move] = useState(0);
  const [fresh, update] = useState<HostInfo>();
  const [status, progress] = useState<'idle' | 'busy' | 'failed' | 'ready'>('idle');
  const host = fresh ?? initial;
  async function refresh() {
    progress('busy');
    try {
      const { result } = await rpc<HostInfo>({ type: 'host.status' }, { workspaceRoot: root });
      update(result);
      progress('ready');
    } catch {
      progress('failed');
    }
  }
  const known = host.discoveredSkills ?? [];
  const labels: Record<string, string> = {
    ready: t('Ready', '就绪'),
    unavailable: t('Unavailable', '不可用'),
    auth_required: t('Sign-in required', '需要登录'),
    trust_required: t('Trust required', '需要信任'),
    pending_trust: t('Pending trust', '等待信任'),
  };
  const rows = skills
    ? [
        ...known.map((s) => ({ name: s.name, detail: s.description, scope: s.scope })),
        ...(host.skills ?? [])
          .filter((ref) => !known.some((s) => s.ref === ref || s.name === ref))
          .map((name) => ({ name, detail: '', scope: 'config' })),
      ]
    : (host.mcpServers ?? []).map((s) => ({
        name: s.id,
        scope: s.scope ?? 'MCP',
        detail: [s.transport, labels[s.discovery] ?? s.discovery, s.toolCount + ' ' + t('tools', '个工具')]
          .filter(Boolean)
          .join(' · '),
      }));
  const matches = rows.filter((row) =>
    (row.name + ' ' + row.detail).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const index = Math.min(page, Math.max(0, Math.ceil(matches.length / 12) - 1));
  return (
    <>
      {!org && skills && <LocalExtensions available={known.map((s) => s.name)} />}
      <div className="resource-tools">
        <input
          type="search"
          placeholder={t('Search this list', '搜索当前列表')}
          aria-label={t('Search inventory', '搜索清单')}
          value={query}
          onChange={(e) => {
            search(e.target.value);
            move(0);
          }}
        />
        <button className="secondary" onClick={() => void refresh()} disabled={status === 'busy'}>
          {t('Refresh Host status', '刷新 Host 状态')}
        </button>
        <small role="status">
          {status === 'failed'
            ? t('Host unavailable · showing previous results', '无法连接 Host，显示上次结果')
            : status === 'ready'
              ? t('Updated', '已更新')
              : status === 'busy'
                ? t('Checking…', '检查中…')
                : ''}
        </small>
        <small>
          {matches.length} {t('results', '项')}
        </small>
      </div>
      {!matches.length && (
        <p className="resource-empty">
          {org && !rows.length
            ? t('No inventory shared with your account.', '当前账号没有获授权的清单。')
            : t('Nothing to show.', '没有可显示的记录。')}
        </p>
      )}
      {matches.slice(index * 12, index * 12 + 12).map((r, i) => (
        <div className="resource-row" key={i}>
          <div className="resource-label">
            <strong>{r.name}</strong>
            <small>{r.detail}</small>
          </div>
          <small>
            {r.scope}
            {skills &&
              ' · ' +
                (known.some((s) => s.name === r.name)
                  ? t('Discovered', '已发现')
                  : t('Configured', '已配置'))}
          </small>
        </div>
      ))}
      {matches.length > 12 && (
        <div className="resource-tools">
          <button className="secondary" disabled={!index} onClick={() => move(index - 1)}>
            ← {t('Previous', '上一页')}
          </button>
          <small>{index + 1}</small>
          <button
            className="secondary"
            disabled={(index + 1) * 12 >= matches.length}
            onClick={() => move(index + 1)}
          >
            {t('Next', '下一页')} →
          </button>
        </div>
      )}
    </>
  );
}
