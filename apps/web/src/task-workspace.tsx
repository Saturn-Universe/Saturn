import { useState, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { rpc, working, type Assignment, type Session, type HistoryMessage } from './api.js';
import { useLocale } from './locale.js';
import { Dialog, Tabs, SearchSelect } from './controls.js';
import { TaskOrbit, SkyPreview, taskStatus } from './task-orbit.js';
import { TaskTrace } from './task-trace.js';
import { TaskEvidence } from './task-evidence.js';
import './task-workspace.css';

export const isTaskMode = (ref: string) => /^ctf@\d+$/.test(ref);

interface Props {
  mode: string | undefined;
  scope: string;
  root: string;
  org: boolean;
  viewer: boolean;
  sessionId: string;
  runId: string;
  sessions: Session[];
  title: string;
  status: string | undefined;
  agent: string;
  assignments: Assignment[];
  team: { id: string; status: string; agentSessionId?: string }[];
  switchAgent: (id: string) => void;
  messages: HistoryMessage[];
  back: () => void;
  open: (s: Session) => void;
  create: (title: string) => Promise<string>;
  busy: boolean;
  pending: number;
  alert: string;
  children: ReactNode;
  stickToBottom: { current: boolean };
}
type Task = { id: string; name: string; kind: 'competition' | 'other'; deadline: string; sessions: string[] };

function load(key: string): Task[] {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(raw)
      ? raw.filter(
          (t) =>
            t &&
            typeof t.id === 'string' &&
            typeof t.name === 'string' &&
            typeof t.deadline === 'string' &&
            ['competition', 'other'].includes(t.kind) &&
            Array.isArray(t.sessions) &&
            t.sessions.every((s: unknown) => typeof s === 'string'),
        )
      : [];
  } catch {
    return [];
  }
}

export function TaskWorkspace(props: Props) {
  if (!props.mode) return props.children;
  const storage = 'saturn.tasks.v1.' + JSON.stringify([props.scope, props.mode]);
  return <Directory key={storage} {...props} storage={storage} />;
}

function Directory(p: Props & { storage: string }) {
  const { t, zh } = useLocale();
  const [tasks, setTasks] = useState(() => load(p.storage));
  const [temporary, setTemporary] = useState(false);
  const [extra, setExtra] = useState<Session[]>([]);
  const [more, setMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState('');
  const [query, search] = useState('');
  const [filter, choose] = useState('all');
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    function update(e: StorageEvent) {
      if (e.key === p.storage) setTasks(load(p.storage));
    }
    window.addEventListener('storage', update);
    return () => window.removeEventListener('storage', update);
  }, [p.storage]);
  function save(task: Task) {
    const next = [task, ...(temporary ? tasks : load(p.storage)).filter((old) => old.id !== task.id)];
    setTasks(next);
    try {
      localStorage.setItem(p.storage, JSON.stringify(next));
      setTemporary(false);
    } catch {
      setTemporary(true);
    }
  }
  const rows = Array.from(new Map([...extra, ...p.sessions].map((s) => [s.id, s])).values()).filter(
    (s) => s.modeRef === p.mode,
  );
  const bindings = new Map<string, Task>();
  for (const task of tasks) for (const id of task.sessions) bindings.set(id, task);
  // Legacy sessions remain discoverable without creating metadata or mutating history.
  const taskFor = (session: string, title: string): Task =>
    bindings.get(session) ?? {
      id: 'legacy:' + session,
      name: title,
      kind: 'other',
      deadline: '',
      sessions: [session],
    };
  const groups = new Map<string, { task: Task; items: Session[] }>();
  for (const row of rows) {
    const task = taskFor(row.id, row.title);
    if (!groups.has(task.id)) groups.set(task.id, { task, items: [] });
    groups.get(task.id)!.items.push(row);
  }
  const visible = [...groups.values()].filter(
    ({ task, items }) =>
      (filter === 'all' || task.kind === filter) &&
      [task.name, ...items.map((s) => s.title)].some((v) =>
        v.toLowerCase().includes(query.trim().toLowerCase()),
      ),
  );
  async function next() {
    setLoading(true);
    setFailure('');
    try {
      const { result } = await rpc<Session[]>(
        { type: 'session.list', folder: 'active', limit: 30, offset: p.sessions.length + extra.length },
        p.root ? { workspaceRoot: p.root } : {},
      );
      setExtra((old) => [...old, ...result]);
      setMore(result.length === 30);
    } catch {
      setFailure(t('Unable to load older sessions. Try again.', '无法加载更早的会话，请重试。'));
    } finally {
      setLoading(false);
    }
  }
  async function start(task: Task, title: string) {
    if (saving) return;
    setSaving(true);
    try {
      const id = await p.create(title);
      save({ ...task, sessions: [...task.sessions, id] });
      setCreating(false);
    } finally {
      setSaving(false);
    }
  }
  const warning = temporary ? (
    <p role="status">
      {t('Browser storage unavailable. Grouping is temporary.', '浏览器存储不可用，分组仅临时生效。')}
    </p>
  ) : null;
  const hint = t(
    'Groups and dates are saved in this browser for this workspace.',
    '分组和日期仅保存在此浏览器的当前工作区。',
  );
  if (p.sessionId) {
    const task = taskFor(p.sessionId, p.title);
    return (
      <Detail
        key={p.sessionId}
        {...p}
        task={task}
        siblings={rows.filter((s) => task.sessions.includes(s.id))}
        save={save}
        hint={hint}
        warning={warning}
        start={start}
        saving={saving}
      />
    );
  }
  const featured = visible.find((g) => g.items.some((s) => working(s.latestRunStatus))) ?? visible[0];
  const featuredSession = featured?.items.find((s) => working(s.latestRunStatus)) ?? featured?.items[0];
  return (
    <section className="tasks-scroll" data-task-home>
      <div className="tasks-home">
        <div className="tasks-heading">
          <div>
            <small>Saturn　/　CTF</small>
            <h1>{t('Task space', '任务空间')}</h1>
          </div>
          {!p.viewer && (
            <button className="primary" disabled={p.busy} onClick={() => setCreating(true)}>
              ＋ {t('New competition', '新建比赛')}
            </button>
          )}
        </div>
        {warning}
        {(p.alert || failure) && <p role="alert">{p.alert || failure}</p>}
        <div className="tasks-sky">
          <div>
            <small>
              {featuredSession
                ? working(featuredSession.latestRunStatus)
                  ? t('In progress', '进行中')
                  : t('Recently updated', '最近更新')
                : t('Getting started', '开始使用')}
            </small>
            <h2>{featured?.task.name ?? t('Your task space', '你的任务空间')}</h2>
            {featuredSession ? (
              <button onClick={() => p.open(featuredSession)}>{t('Enter cockpit', '进入作战舱')} ↗</button>
            ) : (
              <p>{t('Competitions and other tasks appear here.', '比赛和其他任务会集中显示在这里。')}</p>
            )}
          </div>
          <SkyPreview />
        </div>
        <div className="tasks-filter">
          <Tabs
            label={t('Task type', '任务分类')}
            items={[
              { value: 'all', label: t('All', '全部') },
              { value: 'competition', label: t('Competitions', 'CTF 比赛') },
              { value: 'other', label: t('Other tasks', '其他任务') },
            ]}
            value={filter}
            onChange={choose}
          />
          <input
            type="search"
            aria-label={t('Search tasks', '搜索任务')}
            placeholder={t('Find a task or session', '搜索任务或会话')}
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </div>
        {!visible.length && (
          <p className="muted">
            {query || filter !== 'all'
              ? t('No matching tasks.', '没有匹配的任务。')
              : t('No active tasks yet.', '暂无活跃任务。')}
          </p>
        )}
        <div className="task-cards">
          {visible.map(({ task, items }) => (
            <article key={task.id} data-task-id={task.id}>
              <small>
                {task.kind === 'competition' ? t('CTF competition', 'CTF 比赛') : t('Other task', '其他任务')}
                {task.deadline ? '　·　' + task.deadline.replace('T', ' ') : ''}
              </small>
              <h2>{task.name}</h2>
              {items.map((s) => (
                <button key={s.id} data-task-session={s.id} onClick={() => p.open(s)}>
                  <span>{s.title === task.name ? t('Open session', '打开会话') : s.title}</span>
                  <small>
                    {s.latestRunStatus ? taskStatus(s.latestRunStatus, zh) : t('No runs', '尚未运行')}　↗
                  </small>
                </button>
              ))}
            </article>
          ))}
        </div>
        {p.sessions.length >= 30 && more && (
          <button className="secondary" disabled={loading} onClick={() => void next()}>
            {t('Load older sessions', '加载更多会话')}
          </button>
        )}
        <p className="muted">{hint}</p>
      </div>
      {creating && (
        <Dialog
          title={t('New task', '新建任务')}
          close={() => {
            if (!saving) setCreating(false);
          }}
        >
          <TaskForm
            hint={hint}
            saving={saving}
            submit={async (draft) => start({ ...draft, id: crypto.randomUUID(), sessions: [] }, draft.name)}
          />
        </Dialog>
      )}
    </section>
  );
}

function TaskForm({
  task,
  hint,
  saving,
  submit,
}: {
  task?: Task;
  hint: string;
  saving: boolean;
  submit: (t: Pick<Task, 'name' | 'kind' | 'deadline'>) => Promise<void>;
}) {
  const { t } = useLocale();
  const [name, setName] = useState(task?.name ?? '');
  const [kind, setKind] = useState(task?.kind ?? 'competition');
  const [deadline, setDeadline] = useState(task?.deadline ?? '');
  const [notice, setNotice] = useState('');
  return (
    <form
      className="task-form"
      onChange={() => setNotice('')}
      onSubmit={async (e) => {
        e.preventDefault();
        if (!name.trim() || saving) return;
        try {
          await submit({ name: name.trim(), kind, deadline });
          if (task) setNotice(t('Saved', '已保存'));
        } catch {
          setNotice(
            t(
              'Could not create the session. Check access and try again.',
              '无法创建会话，请检查权限后再试。',
            ),
          );
        }
      }}
    >
      <label>
        {t('Task name', '任务名称')}
        <input
          autoFocus={!task}
          required
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t('Winter workshop', '例如，冬季训练营')}
        />
      </label>
      <Tabs
        label={t('Category', '分类')}
        value={kind}
        items={[
          { value: 'competition', label: t('CTF competition', 'CTF 比赛') },
          { value: 'other', label: t('Other task', '其他任务') },
        ]}
        onChange={(v) => {
          setKind(v);
          setNotice('');
        }}
      />
      <label>
        {t('Deadline (optional, local time)', '截止时间（可选，本地时间）')}
        <input type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
      </label>
      <p className="muted">{hint}</p>
      <div>
        <button className="primary" disabled={saving || !name.trim()}>
          {task ? t('Save changes', '保存设置') : t('Create task', '创建任务')}
        </button>{' '}
        <span role="status">{notice}</span>
      </div>
    </form>
  );
}

function Detail(
  p: Props & {
    task: Task;
    siblings: Session[];
    save: (task: Task) => void;
    hint: string;
    warning: ReactNode;
    start: (task: Task, title: string) => Promise<void>;
    saving: boolean;
  },
) {
  const { t, zh } = useLocale();
  const [tab, setTab] = useState('cockpit');
  const [pane, setPane] = useState('conversation');
  const [adding, add] = useState(false);
  const [issue, setIssue] = useState('');
  const chat = tab === 'cockpit' && pane === 'conversation';
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (chat && p.stickToBottom.current) {
      const thread = box.current?.querySelector('.thread');
      if (thread) thread.scrollTop = thread.scrollHeight;
    }
  }, [chat, p.stickToBottom]);
  const members = p.team.some((m) => m.id === 'main')
    ? p.team
    : [{ id: 'main', status: p.status ?? 'idle' }, ...p.team];
  const agent = (id: string) => {
    if (id !== 'main' && !p.team.some((m) => m.id === id && m.agentSessionId)) return;
    p.switchAgent(id);
    setTab('cockpit');
    setPane('conversation');
  };
  const units = p.assignments.length ? p.assignments : members;
  const complete = units.filter((m) => m.status === 'completed').length;
  const viewKey = JSON.stringify([p.sessionId, p.runId, p.agent]);
  const options = p.siblings.map((s) => ({ value: s.id, label: s.title }));
  if (!options.some((s) => s.value === p.sessionId)) options.unshift({ value: p.sessionId, label: p.title });
  return (
    <section className="task-detail" data-task-id={p.task.id} data-task-detail data-task-run={p.runId}>
      <div className="task-path">
        <button data-task-back onClick={p.back}>
          ← {t('Tasks', '任务空间')}
        </button>
        <span>/</span>
        <strong>{p.task.name}</strong>
        {p.task.deadline && <small>{p.task.deadline.replace('T', ' ')}</small>}
      </div>
      <div className="task-top">
        <Tabs
          label={t('Task views', '任务视图')}
          value={tab}
          onChange={setTab}
          items={[
            { value: 'cockpit', label: t('Cockpit', '作战舱') },
            { value: 'orbit', label: t('Orbit', '星轨看板') },
            { value: 'outputs', label: t('Outputs', '产物库') },
            { value: 'settings', label: t('Settings', '任务设置') },
          ]}
        />
      </div>
      {p.warning}
      <div className="task-session">
        <SearchSelect
          label={t('Session', '会话')}
          value={p.sessionId}
          options={options}
          onChange={(id) => {
            const row = p.siblings.find((s) => s.id === id);
            if (row) p.open(row);
          }}
        />
        {!p.viewer && (
          <button
            className="secondary"
            disabled={p.busy || p.saving}
            onClick={() => add(true)}
            aria-label={t('Add session', '添加会话')}
          >
            ＋
          </button>
        )}
        <small className="task-status" title={p.runId}>
          {p.status ? taskStatus(p.status, zh) : t('No runs', '尚未运行')}
        </small>
        {!chat && (p.pending > 0 || p.alert) && (
          <button className="secondary" onClick={() => agent('main')}>
            {p.pending ? t('Review', '待审批') : t('Notice', '通知')}
          </button>
        )}
      </div>
      {tab === 'cockpit' && (
        <>
          <div className="task-agents" aria-label={t('Agents', '代理会话')}>
            {members.map((m) => (
              <button
                key={m.id}
                data-task-agent={m.id}
                aria-pressed={p.agent === m.id}
                disabled={m.id !== 'main' && !m.agentSessionId}
                onClick={() => agent(m.id)}
              >
                <i data-live={working(m.status)} />
                {m.id === 'main' ? t('Main agent', '主代理') : m.id}
              </button>
            ))}
          </div>
          <div className="task-sub">
            <Tabs
              label={t('Session views', '会话视图')}
              value={pane}
              onChange={setPane}
              items={[
                { value: 'conversation', label: t('Conversation', '对话') },
                { value: 'timeline', label: t('Timeline', '轨迹') },
                { value: 'facts', label: t('Facts', '事实图谱') },
              ]}
            />
          </div>
        </>
      )}
      <div className="task-chat" hidden={!chat} ref={box}>
        {p.children}
      </div>
      {!chat && (
        <div className="tasks-scroll" key={tab + pane} role="tabpanel">
          <div className="task-body">
            {tab === 'orbit' ? (
              <>
                <p className="muted">
                  {p.assignments.length
                    ? t('Assignments in the latest Run', '最近一次运行的分工完成进度')
                    : t('Member completion in the latest Run', '最近一次运行的成员完成进度')}
                </p>
                <TaskOrbit
                  members={p.runId ? members : []}
                  selected={p.agent}
                  onSelect={agent}
                  title={t('Orbit board', '星轨看板')}
                  done={complete}
                  total={p.runId ? units.length : 0}
                />
                {!!p.assignments.length && (
                  <section className="task-items">
                    <h3>{t('Assignments', '任务分工')}</h3>
                    {p.assignments.map((job, index) => (
                      <button
                        key={JSON.stringify([job.memberId, job.turnId, index])}
                        disabled={
                          job.memberId !== 'main' &&
                          !members.some((m) => m.id === job.memberId && m.agentSessionId)
                        }
                        onClick={() => agent(job.memberId)}
                      >
                        <strong>{job.memberId}</strong>
                        <span>{job.task}</span>
                        <small>{taskStatus(job.status, zh)}</small>
                      </button>
                    ))}
                  </section>
                )}
              </>
            ) : tab === 'settings' ? (
              <>
                <h2>{t('Task settings', '任务设置')}</h2>
                {p.viewer ? (
                  <p>{t('Read-only access', '仅可查看')}</p>
                ) : (
                  <TaskForm
                    task={p.task}
                    saving={p.saving}
                    hint={p.hint}
                    submit={async (values) => p.save({ ...p.task, ...values })}
                  />
                )}
                <dl className="task-ids">
                  {[
                    ['Task', p.task.id],
                    ['Session', p.sessionId],
                    ['Run', p.runId || '—'],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
              </>
            ) : tab === 'outputs' || pane === 'facts' ? (
              <TaskEvidence
                key={viewKey}
                kind={tab === 'outputs' ? 'outputs' : 'facts'}
                messages={p.messages}
                sessionId={p.sessionId}
                runId={p.runId}
                root={p.root}
                org={p.org}
              />
            ) : (
              <TaskTrace key={viewKey} messages={p.messages} agent={p.agent} />
            )}
          </div>
        </div>
      )}
      {adding && (
        <Dialog
          title={t('Add session', '添加会话')}
          close={() => {
            if (!p.saving) add(false);
          }}
        >
          <form
            className="task-form"
            onSubmit={async (e) => {
              e.preventDefault();
              const name = String(new FormData(e.currentTarget).get('title') ?? '').trim();
              if (!name) return;
              try {
                await p.start(p.task, name);
              } catch {
                setIssue(t('Could not create session', '无法创建会话'));
              }
            }}
          >
            <label>
              {t('Session title', '会话名称')}
              <input autoFocus name="title" maxLength={80} required pattern=".*\S.*" />
            </label>
            <button className="primary" disabled={p.saving}>
              {t('Create session', '创建会话')}
            </button>
            {issue && <p role="alert">{issue}</p>}
          </form>
        </Dialog>
      )}
    </section>
  );
}
