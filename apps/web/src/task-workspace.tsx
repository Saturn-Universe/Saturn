import * as Sections from '@radix-ui/react-tabs';
import { ArtifactShelf } from './artifact-shelf.js';
import { taskStorage, type Task, type TaskGroups, type TaskOptions } from './task-groups.js';
import type { TaskModels } from './task-options.js';
import { RequestError } from './api.js';
import {
  Activity,
  lazy,
  Suspense,
  useState,
  useLayoutEffect,
  useRef,
  useEffect,
  type ReactNode,
} from 'react';
import { modeSessions, working, type Assignment, type Session, type HistoryMessage } from './api.js';
import { useLocale } from './locale.js';
import { Dialog, Tabs, SearchSelect } from './controls.js';
import { TaskOrbit, SkyPreview, taskStatus } from './task-orbit.js';
import { TaskTrace } from './task-trace.js';
import { TaskEvidence } from './task-evidence.js';
import './task-workspace.css';
const TaskDefaults = lazy(() => import('./task-options.js').then((m) => ({ default: m.TaskDefaults })));

export const competitionView = (mode: import('./api.js').Mode) =>
  mode.webWorkspace?.views.find((v) => v.component === 'competitions');

interface Props {
  mode: string | undefined;
  directory: TaskGroups;
  options: TaskModels;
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
  create: (title: string, bind: (session: string) => Promise<void>) => Promise<string>;
  busy: boolean;
  pending: number;
  alert: string;
  children: ReactNode;
  stickToBottom: { current: boolean };
}
export function TaskWorkspace(props: Props) {
  if (!props.mode) return props.children;
  const storage = taskStorage(props.scope, props.mode);
  return <Directory key={storage} {...props} />;
}

function Directory(p: Props) {
  const { t, zh } = useLocale();
  const { tasks, ready, save, read, warning: syncWarning } = p.directory;
  const [extra, setExtra] = useState<Session[]>([]);
  const [more, setMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState('');
  const [query, search] = useState('');
  const [cards, setCards] = useState(false);
  const [filter, choose] = useState('all');
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reloaded, markReloaded] = useState(0);
  useEffect(() => {
    if (p.sessionId || creating || saving || !ready) return;
    const sync = () => void read();
    window.addEventListener('focus', sync);
    return () => window.removeEventListener('focus', sync);
  }, [p.sessionId, creating, saving, ready, read]);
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
      const result = await modeSessions(p.root, p.mode, p.sessions.length + extra.length);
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
      await p.create(title, async (id) => {
        try {
          await save({ ...task, sessions: [...task.sessions, id] });
        } catch (error) {
          setFailure(
            t(
              'The session was created but not grouped. Look under Other tasks.',
              '会话已创建但未能分组，可在「其他任务」中找到。',
            ),
          );
          setCreating(false);
          throw error;
        }
      });
      setCreating(false);
    } finally {
      setSaving(false);
    }
  }
  const warning = syncWarning ? (
    <p role="alert">
      {syncWarning}{' '}
      <button
        type="button"
        className="secondary"
        onClick={async () => {
          await read();
          markReloaded((v) => v + 1);
        }}
      >
        {t('Reload tasks', '重新加载任务')}
      </button>
    </p>
  ) : p.sessionId && failure ? (
    <p role="alert">{failure}</p>
  ) : null;

  if (!ready && !warning) return <p className="muted">{t('Loading tasks…', '正在加载任务…')}</p>;
  if (p.sessionId) {
    const task = taskFor(p.sessionId, p.title);
    return (
      <Detail
        key={p.sessionId}
        {...p}
        task={task}
        reloaded={reloaded}
        siblings={rows.filter((s) => task.sessions.includes(s.id))}
        save={async (task) => {
          setSaving(true);
          try {
            await save(task);
          } finally {
            setSaving(false);
          }
        }}
        warning={warning}
        start={start}
        saving={saving || !ready}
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
            <small>{p.options.mode?.displayName}</small>
            <h1>{p.options.mode && competitionView(p.options.mode)?.label}</h1>
          </div>
          {!p.viewer && (
            <button className="primary" disabled={p.busy || !ready} onClick={() => setCreating(true)}>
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
            <h2>{featured?.task.name ?? t('Your first competition', '创建第一场比赛')}</h2>
            {featuredSession ? (
              <>
                <p>
                  {t('Sessions', '会话')} {featured!.items.length}　·　
                  {featuredSession.latestRunStatus
                    ? taskStatus(featuredSession.latestRunStatus, zh)
                    : t('No runs', '尚未运行')}
                </p>
                <button onClick={() => p.open(featuredSession)}>{t('Enter cockpit', '继续比赛')} ↗</button>
              </>
            ) : (
              <p>
                {t(
                  'Start with a name, then choose models and tools.',
                  '填写比赛名称，选择模型和工具后开始。',
                )}
              </p>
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
          <div className="task-tools">
            <input
              type="search"
              aria-label={t('Search tasks', '搜索任务')}
              placeholder={t('Find a task or session', '搜索任务或会话')}
              value={query}
              onChange={(e) => search(e.target.value)}
            />
            <button
              aria-label={t('Card view', '卡片视图')}
              aria-pressed={cards}
              title={t('Switch view', '切换视图')}
              onClick={() => setCards(!cards)}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
              >
                <path
                  d={cards ? 'M3 5h18M3 12h18M3 19h18' : 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z'}
                />
              </svg>
            </button>
          </div>
        </div>
        {!visible.length && (
          <p className="muted">
            {query || filter !== 'all'
              ? t('No matching tasks.', '没有匹配的任务。')
              : t('No active tasks yet.', '暂无活跃任务。')}
          </p>
        )}
        <div className={cards ? 'task-cards' : 'task-entries'}>
          {visible.map(({ task, items }) => {
            const done = items.filter((i) => i.latestRunStatus === 'completed').length;
            return (
              <article key={task.id} data-task-id={task.id}>
                {cards && (
                  <div className="task-art">
                    <SkyPreview />
                  </div>
                )}
                {items.map((session, index) => (
                  <button key={session.id} data-task-session={session.id} onClick={() => p.open(session)}>
                    <span aria-hidden="true" className="task-mark">
                      <svg
                        width="20"
                        height="20"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                      >
                        <circle cx="12" cy="12" r="7" />
                        <ellipse cx="12" cy="12" rx="11" ry="3" transform="rotate(-30 12 12)" />
                      </svg>
                    </span>
                    <span className="task-label">
                      <strong>{index ? session.title : task.name}</strong>
                      <small>
                        {task.kind === 'competition'
                          ? t('CTF competition', 'CTF 比赛')
                          : t('Other task', '其他任务')}
                        {!index && session.title !== task.name ? ' · ' + session.title : ''}
                        {task.deadline ? '　·　' + task.deadline.replace('T', ' ') : ''}
                      </small>
                    </span>
                    {!index && (
                      <span className="task-progress">
                        <small>
                          {t('Sessions', '会话')} {done} / {items.length}
                        </small>
                        <progress value={done} max={items.length} />
                      </span>
                    )}
                    <small>
                      {session.latestRunStatus
                        ? taskStatus(session.latestRunStatus, zh)
                        : t('No runs', '尚未运行')}
                    </small>
                    <span aria-hidden="true">›</span>
                  </button>
                ))}
              </article>
            );
          })}
        </div>
        {p.sessions.length >= 30 && more && (
          <button className="secondary" disabled={loading} onClick={() => void next()}>
            {t('Load older sessions', '加载更多会话')}
          </button>
        )}
      </div>
      {creating && (
        <Dialog
          title={t('New task', '新建比赛')}
          close={() => {
            if (!saving) setCreating(false);
          }}
        >
          <TaskForm
            options={p.options}
            saving={saving}
            submit={async (draft) => start({ ...draft, id: crypto.randomUUID(), sessions: [] }, draft.name)}
          />
        </Dialog>
      )}
    </section>
  );
}

function TaskForm({
  options,
  task,

  saving,
  submit,
}: {
  options: TaskModels;
  task?: Task;

  saving: boolean;
  submit: (t: Pick<Task, 'name' | 'kind' | 'deadline'> & TaskOptions) => Promise<void>;
}) {
  const { t } = useLocale();
  const [name, setName] = useState(task?.name ?? '');
  const [kind, setKind] = useState(task?.kind ?? 'competition');
  const [deadline, setDeadline] = useState(task?.deadline ?? '');
  const [section, setSection] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  function goTo(index: number) {
    if (form.current?.reportValidity()) {
      setSection(index);
      form.current.closest('dialog, .tasks-scroll')?.scrollTo(0, 0);
    }
  }
  const [notice, setNotice] = useState('');
  const [defaults, change] = useState<TaskOptions>(() => {
    if (!task) return {};
    const {
      id: _id,
      name: _name,
      deadline: _deadline,
      kind: _kind,
      sessions: _sessions,
      revision: _revision,
      ...rest
    } = task;
    return rest;
  });
  return (
    <form
      className="task-form"
      ref={form}
      onInvalid={(event) => setSection((event.target as HTMLInputElement).type === 'number' ? 2 : 0)}
      onChange={() => setNotice('')}
      onSubmit={async (e) => {
        e.preventDefault();
        if (!name.trim() || saving) return;
        if (!task && section < 2) {
          goTo(section + 1);
          return;
        }
        try {
          await submit({ name: name.trim(), kind, deadline, ...defaults });
          if (task) setNotice(t('Saved', '已保存'));
        } catch (error) {
          setNotice(
            error instanceof RequestError && error.code === 'TASK_CONFLICT'
              ? t(
                  'Task changed elsewhere. Reload tasks before editing again.',
                  '任务在别处已更新，请重新加载后再编辑。',
                )
              : t('Could not save. Check model availability and access.', '保存失败，请检查模型和权限。'),
          );
        }
      }}
    >
      <Sections.Root className="task-sections" value={String(section)} onValueChange={(v) => goTo(Number(v))}>
        <Sections.List
          className={task ? 'edit-sections' : 'task-steps'}
          aria-label={t('Configuration', '配置分区')}
        >
          {[t('Basics', '基本信息'), t('Model roles', '模型分工'), t('Advanced settings', '高级配置')].map(
            (label, i) => (
              <Sections.Trigger
                key={label}
                value={String(i)}
                aria-pressed={section === i}
                disabled={saving || (i !== 0 && !name.trim()) || (!task && i > section + 1)}
              >
                {!task && <span aria-hidden="true">{i < section ? '✓' : i + 1}</span>}
                {label}
              </Sections.Trigger>
            ),
          )}
        </Sections.List>
        {!task && (
          <div className="task-step-title">
            <strong>
              {
                [
                  t('Name and schedule', '名称与时间'),
                  t('Choose your models', '分配模型'),
                  t('Review and create', '确认配置并创建'),
                ][section]
              }
            </strong>
            <small>
              {
                [
                  t('You can change these details later.', '创建后仍可在任务设置里修改。'),
                  t(
                    'Keep the defaults or choose a different model for workers.',
                    '可以使用默认模型，也可以给子代理单独指定模型。',
                  ),
                  name +
                    ' · ' +
                    (defaults.profile || t('Session model', '会话模型')) +
                    (deadline ? ' · ' + deadline.replace('T', ' ') : ''),
                ][section]
              }
            </small>
          </div>
        )}
        <Sections.Content value="0" className="task-basics">
          <label>
            {t('Task name', kind === 'competition' ? '比赛名称' : '任务名称')}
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
        </Sections.Content>
        {section !== 0 && (
          <Sections.Content value={String(section)}>
            <Suspense fallback={<p>{t('Loading settings…', '正在加载设置…')}</p>}>
              <TaskDefaults
                section={section}
                options={options}
                value={defaults}
                change={(v) => {
                  change(v);
                  setNotice('');
                }}
              />
            </Suspense>
          </Sections.Content>
        )}
      </Sections.Root>
      <div className="task-save">
        {!task && section > 0 && (
          <button type="button" onClick={() => goTo(section - 1)}>
            ← {t('Previous', '上一步')}
          </button>
        )}
        {task && (
          <span className="save-scope">
            {t('Applies to future runs in this competition', '仅影响本场比赛后续运行')}
          </span>
        )}
        <button type="submit" className="primary" disabled={saving || !name.trim()}>
          {saving
            ? t('Saving…', '保存中…')
            : task
              ? t('Save changes', '保存设置')
              : section < 2
                ? t('Next', '下一步')
                : t('Create task', '创建任务')}
        </button>{' '}
        <span role="status">{notice}</span>
      </div>
    </form>
  );
}

function Detail(
  p: Props & {
    task: Task;
    reloaded: number;
    siblings: Session[];
    save: (task: Task) => Promise<void>;

    warning: ReactNode;
    start: (task: Task, title: string) => Promise<void>;
    saving: boolean;
  },
) {
  const { t, zh } = useLocale();
  const [tab, setTab] = useState('cockpit');
  const [visitedSettings, visitSettings] = useState(false);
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
        <button data-task-back aria-label={t('Back to tasks', '返回任务')} onClick={p.back}>
          ←
        </button>

        <strong>{p.task.name}</strong>
        {p.task.deadline && <small>{p.task.deadline.replace('T', ' ')}</small>}
        <div className="task-session">
          {(options.length > 1 || options[0]?.label !== p.task.name) && (
            <SearchSelect
              label={t('Session', '会话')}
              value={p.sessionId}
              options={options}
              onChange={(id) => {
                const row = p.siblings.find((s) => s.id === id);
                if (row) p.open(row);
              }}
            />
          )}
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
          {!chat && tab !== 'settings' && (p.pending > 0 || p.alert) && (
            <button className="secondary" onClick={() => agent('main')}>
              {p.pending ? t('Review', '待审批') : t('Notice', '通知')}
            </button>
          )}
        </div>
      </div>
      <div className="task-top">
        <Tabs
          label={t('Task views', '任务视图')}
          value={tab}
          onChange={(next) => {
            if (next === 'settings') visitSettings(true);
            setTab(next);
          }}
          items={[
            { value: 'cockpit', label: t('Cockpit', '对话') },
            { value: 'orbit', label: t('Orbit', '星轨看板') },
            { value: 'outputs', label: t('Outputs', '产物库') },
            { value: 'settings', label: t('Settings', '设置') },
          ]}
        />
      </div>
      {p.warning}
      {visitedSettings && (
        <Activity mode={tab === 'settings' ? 'visible' : 'hidden'}>
          <div className="tasks-scroll" role="tabpanel">
            <div className="task-body task-settings">
              <h2>
                {p.task.name} <small>{t('Task settings', '比赛设置')}</small>
              </h2>
              {p.viewer ? (
                <p>{t('Read-only access', '仅可查看')}</p>
              ) : (
                <TaskForm
                  key={p.task.id + ':' + p.reloaded}
                  options={p.options}
                  task={p.task}
                  saving={p.saving}
                  submit={async (values) =>
                    p.save({
                      id: p.task.id,
                      sessions: p.task.sessions,
                      ...(p.task.revision ? { revision: p.task.revision } : {}),
                      ...values,
                    })
                  }
                />
              )}
            </div>
          </div>
        </Activity>
      )}
      <div className="task-workbench" hidden={tab === 'settings'}>
        {' '}
        {tab === 'cockpit' && (
          <div className="task-agents" aria-label={t('Agents', '代理会话')}>
            <small>{t('Main agent', '主代理')}</small>
            {members.map((m, i) => (
              <div key={m.id}>
                {i === 1 && <small>WORKERS · {members.length - 1}</small>}
                <button
                  data-task-agent={m.id}
                  aria-pressed={p.agent === m.id}
                  disabled={m.id !== 'main' && !m.agentSessionId}
                  onClick={() => agent(m.id)}
                >
                  <i data-live={working(m.status)} data-complete={m.status === 'completed'} />
                  {m.id === 'main' ? 'Main' : m.id}
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="task-stage">
          {tab === 'cockpit' && (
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
          )}
          <div className="task-chat" hidden={!chat} ref={box}>
            {p.children}
          </div>
          {!chat && tab !== 'settings' && (
            <div className="tasks-scroll" key={tab + pane} role="tabpanel">
              <div className="task-body">
                {tab === 'orbit' ? (
                  <>
                    <TaskOrbit
                      members={p.runId ? members : []}
                      selected={p.agent}
                      onSelect={agent}
                      title={t('Orbit board', '星轨看板')}
                      done={complete}
                      deadline={p.task.deadline}
                      assignmentCount={p.assignments.length}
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
                ) : tab === 'outputs' || pane === 'facts' ? (
                  <>
                    {tab === 'outputs' && <ArtifactShelf root={p.root} sessionIds={p.task.sessions} />}
                    <TaskEvidence
                      key={viewKey}
                      kind={tab === 'outputs' ? 'outputs' : 'facts'}
                      messages={p.messages}
                      sessionId={p.sessionId}
                      runId={p.runId}
                      root={p.root}
                      org={p.org}
                    />
                  </>
                ) : (
                  <TaskTrace
                    root={p.root}
                    sessionId={p.sessionId}
                    key={viewKey}
                    messages={p.messages}
                    agent={p.agent}
                  />
                )}
              </div>
            </div>
          )}
        </div>
      </div>{' '}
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
