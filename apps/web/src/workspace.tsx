import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import Markdown from 'react-markdown';
import { follow, request, rpc, working } from './api.js';
import type {
  Agent,
  Auth,
  HistoryMessage,
  HostInfo,
  Metrics,
  Progress,
  Session,
  SessionDetails,
} from './api.js';
import { useUI } from './store.js';
import { useLocale } from './locale.js';
import { Shell } from './shell.js';
import { Dialog, Menu, SearchSelect, Tabs } from './controls.js';
import { NavigationItem } from './sidebar.js';

type Profile = { name: string; modelId: string; ready?: boolean };
type TeamMember = { id: string; parent: string | null; status: string };
type History = { messages: HistoryMessage[]; nextBefore?: string };

export function Brand() {
  return (
    <div className="brand">
      <img src="/saturn.svg" alt="" />
      <span>
        Saturn<span className="brand-dot">.</span>
      </span>
    </div>
  );
}
export function ThemeButton() {
  const { t } = useLocale();
  const theme = useUI((ui) => ui.theme);
  const toggle = useUI((ui) => ui.toggleTheme);
  return (
    <button
      className="icon-button"
      onClick={toggle}
      aria-label={t('Toggle theme', '切换主题')}
      title={
        theme === 'obsidian'
          ? t('Switch to Warm Ivory', '切换到暖象牙')
          : t('Switch to Obsidian', '切换到黑曜石')
      }
    >
      {theme === 'obsidian' ? '☼' : '☾'}
    </button>
  );
}
function Message({ message }: { message: HistoryMessage }) {
  const { t } = useLocale();
  if (message.role === 'thinking')
    return (
      <details className="tool-card">
        <summary>{t('Reasoning', '思考摘要')}</summary>
        <p>{message.text}</p>
      </details>
    );
  if (message.role === 'tool')
    return (
      <details className="tool-card">
        <summary>
          <span>⌘ {message.toolName ?? t('Tool call', '工具调用')}</span>
          <small>{message.toolStatus}</small>
        </summary>
        <pre>{message.toolArguments}</pre>
        <pre>{message.toolOutput ?? message.text}</pre>
      </details>
    );
  return (
    <article className={'message ' + message.role}>
      <div className="message-author">{message.role === 'user' ? t('You', '你') : 'Saturn'}</div>
      <div className="markdown">
        <Markdown
          skipHtml
          disallowedElements={['img']}
          components={{
            a: ({ href, children }) => (
              <a href={href} target="_blank" rel="noreferrer noopener">
                {children}
              </a>
            ),
          }}
        >
          {message.text}
        </Markdown>
      </div>
    </article>
  );
}

export function Workspace({
  auth,
  logout,
  organization,
}: {
  auth: Exclude<Auth, { mode: 'org'; authenticated: false }>;
  logout: () => void;
  organization: ReactNode;
}) {
  const { t, language, change } = useLocale();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [section, setSection] = useState('general');
  const { theme, toggleTheme, page, panel, setPage, setPanel, setMenu } = useUI();
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 860px)');
    const collapse = () => {
      if (narrow.matches && useUI.getState().panel === 'context') setPanel(undefined);
    };
    narrow.addEventListener('change', collapse);
    return () => narrow.removeEventListener('change', collapse);
  }, [setPanel]);
  const member = auth.mode === 'org' ? auth.member : undefined;
  const admin = member?.role === 'org_admin';
  const viewer = member?.role === 'viewer';
  const roots = auth.mode === 'org' ? member?.allowedWorkspaces : auth.workspaces;
  const [root, setRoot] = useState(roots?.[0] ?? '');
  const [sessions, setSessions] = useState<Session[]>([]);
  const [id, setId] = useState('');
  const [host, setHost] = useState<HostInfo>({});
  const [hostError, setHostError] = useState('');
  const [details, setDetails] = useState<SessionDetails>();
  const [history, setHistory] = useState<History>({ messages: [] });
  const [older, setOlder] = useState<HistoryMessage[]>([]);
  const [olderCursor, setOlderCursor] = useState<string>();
  const [progress, setProgress] = useState<Progress>();
  const [runId, setRunId] = useState('');
  const [team, setTeam] = useState<TeamMember[]>([]);
  const [provider, setProvider] = useState('');
  const [profile, setProfile] = useState('');
  const [mode, setMode] = useState('');
  const [online, setOnline] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const [busy, setBusy] = useState(false);
  const [extraSessions, setExtraSessions] = useState(false);
  const [personal, setPersonal] = useState<Record<string, unknown>>();
  const cursor = useRef('0');
  const tail = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const generation = useRef(0);
  const currentSession = useRef('');
  const currentRun = useRef('');
  currentRun.current = runId;
  const command = useCallback(
    <T,>(input: { type: string; [key: string]: unknown }, options = {}) =>
      rpc<T>(input, { ...(root ? { workspaceRoot: root } : {}), ...options }),
    [root],
  );
  const notice = (failure: unknown) =>
    setError(failure instanceof Error ? failure.message : t('Request failed', '请求失败'));

  const refresh = useCallback(async () => {
    const version = generation.current;
    await Promise.all([
      command<HostInfo>({ type: 'host.status' }).then(
        ({ result }) => {
          if (version !== generation.current) return;
          setHost(result);
          setHostError('');
        },
        (reason: Error) => {
          if (version === generation.current) setHostError(reason.message);
        },
      ),
      command<Session[]>({ type: 'session.list', limit: 30 }).then(
        ({ result }) => {
          if (version !== generation.current) return;
          if (!extraSessions) setSessions(result);
        },
        () => {},
      ),
    ]);
  }, [command, extraSessions]);

  const syncSession = useCallback(
    async (sessionId: string, version: number) => {
      if (!sessionId) return;
      await Promise.all([
        command<History>({ type: 'session.history', sessionId, limit: 24 }).then(({ result }) => {
          if (version === generation.current && currentSession.current === sessionId) setHistory(result);
        }),
        command<SessionDetails>({ type: 'session.query', sessionId }).then(({ result }) => {
          if (version !== generation.current || currentSession.current !== sessionId) return;
          setDetails(result);
          if (result.latestRun?.id && !currentRun.current) setRunId(result.latestRun.id);
        }),
      ]).catch((reason: Error) => {
        if (version === generation.current && currentSession.current === sessionId) setError(reason.message);
      });
    },
    [command],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!member || !settingsOpen) return;
    let active = true;
    void request<Record<string, unknown>>('/api/org/me').then(
      (data) => {
        if (active) setPersonal(data);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [member, settingsOpen]);

  useEffect(() => {
    if (!auth.authenticated || (member && !root)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    const workspaceRoot = root || undefined;
    const base = workspaceRoot ? { workspaceRoot } : {};
    let counter = 0;
    const synchronize = () => {
      if (!active) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const version = generation.current;
        if (++counter % 4 === 1) void refresh();
        void syncSession(currentSession.current, version);
        if (runId)
          void command<{ members: TeamMember[] }>({ type: 'team.query', runId }).then(
            ({ result }) => {
              if (active) setTeam(result.members);
            },
            () => {},
          );
      }, 160);
    };
    const stop = follow(
      () => [
        { subscriptionId: 'workspace', ...base },
        ...(runId ? [{ subscriptionId: 'run', ...base, runId, after: cursor.current }] : []),
      ],
      (connected) => {
        setOnline(connected);
        if (!connected && member) window.dispatchEvent(new Event('saturn-session'));
      },
      (updates) => {
        for (const update of updates) {
          if (update.type === 'run.progress' && update.runId === runId) {
            const next = update.result as Progress;
            cursor.current = next.cursor;
            setProgress(next);
            // The snapshot completes after its journal events.
            if (!working(next.status) || next.hasMore) synchronize();
          }
          if (update.type === 'workspace.events' || update.type === 'subscription.ready') synchronize();
          if (update.type === 'subscription.error' && update.code === 'HOST_UNAVAILABLE')
            setHostError(t('Workspace Host is unavailable', '工作区 Host 不可用'));
        }
      },
      synchronize,
    );
    return () => {
      active = false;
      clearTimeout(timer);
      stop();
    };
  }, [auth.authenticated, command, member, refresh, root, runId, syncSession]);

  useEffect(() => {
    if (stickToBottom.current) tail.current?.scrollIntoView({ block: 'end' });
  }, [history, progress?.draft?.text, id]);

  const action = async (fn: () => Promise<void>) => {
    setError('');
    setWarning('');
    setBusy(true);
    try {
      await fn();
    } catch (reason) {
      notice(reason);
    } finally {
      setBusy(false);
    }
  };
  function select(sessionId: string, suppliedRun = '') {
    generation.current++;
    currentSession.current = sessionId;
    stickToBottom.current = true;
    setId(sessionId);
    setDetails(undefined);
    setOlder([]);
    setOlderCursor(undefined);
    setHistory({ messages: [] });
    setProgress(undefined);
    setTeam([]);
    setRunId(suppliedRun);
    cursor.current = '0';
    setMenu(false);
    setError('');
    if (sessionId) void syncSession(sessionId, generation.current);
  }
  async function create(title: string) {
    const { result: workspaces } = await command<{ id: string }[]>({ type: 'workspace.query' });
    const workspaceId =
      workspaces[0]?.id ??
      (await command<{ workspaceId: string }>({ type: 'workspace.create', rootUri: 'file:///' })).result
        .workspaceId;
    const selected = mode || host.activeMode?.ref || host.availableModes?.[0]?.ref;
    const { result } = await command<{ sessionId: string }>(
      { type: 'session.create', workspaceId, title },
      selected && member ? { modeRef: selected } : {},
    );
    if (!member && selected && selected !== host.activeMode?.ref)
      await command({ type: 'session.mode.select', sessionId: result.sessionId, modeRef: selected });
    select(result.sessionId);
    await refresh();
    return { workspaceId, sessionId: result.sessionId };
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    const text = prompt.trim();
    if (!text) return;
    await action(async () => {
      let sessionId = id;
      let workspaceId = sessions.find((session) => session.id === id)?.workspaceId;
      if (!sessionId) ({ workspaceId, sessionId } = await create(text.slice(0, 72)));
      if (!workspaceId) {
        const workspaces = await command<{ id: string }[]>({ type: 'workspace.query' });
        workspaceId = workspaces.result[0]?.id;
      }
      if (!workspaceId) throw new Error(t('Workspace is unavailable', '工作区不可用'));
      const providerId = provider || member?.providers?.[0]?.id;
      const reply = await command<{ runId: string }>(
        {
          type: 'run.submit',
          input: {
            workspaceId,
            sessionId,
            content: [{ type: 'text', text }],
            ...(!member && profile ? { profile } : {}),
          },
        },
        providerId ? { providerId } : {},
      );
      if (reply.warnings?.length) setWarning('Budget warning · ' + reply.warnings.join(', '));
      stickToBottom.current = true;
      setPrompt('');
      setTeam([]);
      setProgress(undefined);
      cursor.current = '0';
      setRunId(reply.result.runId);
      void syncSession(sessionId, generation.current);
    });
  }

  const currentTitle = sessions.find((item) => item.id === id)?.title ?? t('Workspace', '工作区');
  const modes = host.availableModes ?? [];
  const selectedMode = details?.modeRef || mode || host.activeMode?.ref || modes[0]?.ref;
  const active = working(progress?.status ?? details?.latestRun?.status);
  const metrics = progress?.telemetry?.main ?? progress?.liveAgents?.main;
  const canSubmit = Boolean(!viewer && auth.authenticated && (!member || (root && member.providers?.length)));
  const messages = [
    ...older,
    ...history.messages.filter((message) => !older.some((old) => old.id === message.id)),
  ];
  return (
    <Shell
      modeRef={selectedMode}
      brand={<Brand />}
      title={page === 'organization' && admin ? t('Organization', '组织管理') : currentTitle}
      workspace={{
        navigation: (
          <>
            <nav className="navigation" aria-label={t('Main', '主导航')}>
              {admin && (
                <NavigationItem
                  label={t('Organization', '组织管理')}
                  current={page === 'organization'}
                  onSelect={() => setPage('organization')}
                />
              )}
              {admin && (
                <NavigationItem
                  label={t('Workspace', '工作区')}
                  current={page === 'workspace' && !id}
                  onSelect={() => setPage('workspace')}
                />
              )}
            </nav>
            <div className="sidebar-title">
              <h2>{t('Sessions', '对话')}</h2>
              {!viewer && (
                <button
                  className="icon-button"
                  aria-label={t('New session', '新建对话')}
                  title={t('New session', '新建对话')}
                  disabled={busy || Boolean(hostError) || !auth.authenticated}
                  onClick={() => {
                    setPage('workspace');
                    void action(async () => {
                      await create(t('New session', '新建对话'));
                    });
                  }}
                >
                  +
                </button>
              )}
            </div>
            <nav className="sessions" aria-label={t('Sessions', '对话')}>
              {sessions.map((session) => (
                <NavigationItem
                  key={session.id}
                  current={page === 'workspace' && session.id === id}
                  label={session.title || t('Untitled session', '未命名对话')}
                  onSelect={() => {
                    if (session.id !== id) select(session.id);
                    setPage('workspace');
                  }}
                />
              ))}
              {sessions.length === 0 && <p className="muted">{t('No sessions', '暂无对话')}</p>}
              {sessions.length >= 30 && sessions.length % 30 === 0 && (
                <button
                  onClick={() =>
                    void action(async () => {
                      const { result } = await command<Session[]>({
                        type: 'session.list',
                        limit: 30,
                        offset: sessions.length,
                      });
                      setExtraSessions(true);
                      setSessions((list) => [
                        ...list,
                        ...result.filter((item) => !list.some((old) => old.id === item.id)),
                      ]);
                    })
                  }
                >
                  {t('More sessions', '更多对话')}
                </button>
              )}
            </nav>
          </>
        ),
        content:
          page === 'organization' && admin ? (
            organization
          ) : (
            <>
              <div
                className="thread"
                onScroll={(event) => {
                  const node = event.currentTarget;
                  stickToBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 100;
                }}
              >
                {!messages.length && !progress?.draft && (
                  <div className="empty-state">
                    <img src="/saturn.svg" alt="" />
                    <h1>{t('What are we working on?', '今天想做点什么？')}</h1>
                    {!auth.authenticated && (
                      <p>
                        {t('Run saturn web to open a new login link.', '运行 saturn web 获取新的登录链接。')}
                      </p>
                    )}
                    {auth.authenticated && hostError && (
                      <p>
                        {hostError} <button onClick={() => void refresh()}>{t('Retry', '重试')}</button>
                      </p>
                    )}
                    {member && !roots?.length && <p>{t('No workspaces assigned.', '尚未分配工作区。')}</p>}
                  </div>
                )}
                <div className="messages">
                  {(olderCursor || (!older.length && history.nextBefore)) && (
                    <button
                      className="secondary"
                      onClick={() =>
                        void action(async () => {
                          const version = generation.current;
                          const { result } = await command<History>({
                            type: 'session.history',
                            sessionId: id,
                            limit: 24,
                            before: olderCursor ?? history.nextBefore,
                          });
                          if (generation.current !== version) return;
                          setOlder((current) => [...result.messages, ...current]);
                          setOlderCursor(result.nextBefore);
                        })
                      }
                    >
                      Earlier messages
                    </button>
                  )}
                  {messages.map((item) => (
                    <Message key={item.id} message={item} />
                  ))}
                  {progress?.draft?.text && working(progress.status) && (
                    <Message message={{ id: 'stream', role: 'assistant', text: progress.draft.text }} />
                  )}
                  {!member &&
                    progress?.pendingApprovals
                      ?.filter((approval) => !approval.operator)
                      .map((approval) => (
                        <div className="tool-card approval" key={approval.approvalId}>
                          <span>
                            {t('Approve ', '是否允许 ')}
                            {approval.toolName}
                            {t('?', '？')}
                          </span>
                          {[true, false].map((approved) => (
                            <button
                              key={String(approved)}
                              onClick={() =>
                                void action(async () => {
                                  await command({
                                    type: 'tool.approval.resolve',
                                    resume: true,
                                    decision: {
                                      approvalId: approval.approvalId,
                                      toolCallId: approval.toolCallId,
                                      approved,
                                      decidedBy: 'web-owner',
                                      decidedAt: new Date().toISOString(),
                                      reason: approved ? 'Approved in WebUI' : 'Denied in WebUI',
                                    },
                                  });
                                })
                              }
                            >
                              {approved ? t('Allow', '允许') : t('Deny', '拒绝')}
                            </button>
                          ))}
                        </div>
                      ))}
                  <div ref={tail} />
                </div>
              </div>
              <div className="composer-wrap">
                {error && (
                  <p className="form-error" role="alert">
                    {error}
                  </p>
                )}
                {warning && (
                  <p className="form-warning" role="status">
                    {warning}
                  </p>
                )}
                {viewer ? (
                  <p className="muted">{t('Read-only access', '仅可查看')}</p>
                ) : (
                  <form className="composer" onSubmit={(event) => void submit(event)}>
                    <textarea
                      aria-label={t('Message', '消息')}
                      rows={2}
                      placeholder={t('Describe a task or ask a question…', '给 Saturn 发消息…')}
                      value={prompt}
                      disabled={!canSubmit}
                      onChange={(event) => setPrompt(event.target.value)}
                      onKeyDown={(event) => {
                        if (
                          event.key === 'Enter' &&
                          !event.shiftKey &&
                          !event.nativeEvent.isComposing &&
                          !busy &&
                          !active &&
                          canSubmit
                        ) {
                          event.preventDefault();
                          event.currentTarget.form?.requestSubmit();
                        }
                      }}
                    />
                    <div className="composer-actions">
                      {member ? (
                        <SearchSelect
                          label={t('Provider', '服务商')}
                          value={provider || member.providers?.[0]?.id || ''}
                          onChange={setProvider}
                          options={
                            member.providers?.map((item) => ({
                              value: item.id,
                              label: item.label + ' · ' + item.modelId,
                            })) ?? []
                          }
                        />
                      ) : (
                        <ProfileSelect
                          profiles={host.profiles ?? []}
                          profile={profile}
                          onChange={setProfile}
                        />
                      )}
                      {active && runId ? (
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          onClick={() =>
                            void action(async () => {
                              await command({ type: 'run.cancel', runId, reason: 'Stopped in WebUI' });
                            })
                          }
                        >
                          {t('Stop', '停止')}
                        </button>
                      ) : (
                        <button
                          type="submit"
                          className="primary"
                          disabled={busy || !canSubmit || !prompt.trim()}
                        >
                          {t('Send', '发送')} <span aria-hidden="true">↑</span>
                        </button>
                      )}
                    </div>
                  </form>
                )}
              </div>
            </>
          ),
        inspector: panel === 'context' && page === 'workspace' && (
          <aside className="inspection" aria-label={t('Context', '运行概览')}>
            <header className="inspection-title">
              <h2>{t('Context', '运行概览')}</h2>
              <button
                className="icon-button"
                aria-label={t('Close panel', '关闭面板')}
                onClick={() => setPanel(undefined)}
              >
                ×
              </button>
            </header>
            {
              <>
                <MetricsPanel metrics={metrics} />
                <section>
                  <h3>{t('Agent Tree', '协作成员')}</h3>
                  <AgentTree
                    members={team}
                    agents={progress?.liveAgents}
                    status={progress?.status ?? details?.latestRun?.status}
                  />
                </section>
              </>
            }
          </aside>
        ),
      }}
      footer={
        <>
          {page === 'workspace' && modes.length > 0 && (
            <div className="mode-switch">
              <SearchSelect
                label={t('Session mode', '会话 Mode')}
                searchable
                value={selectedMode ?? ''}
                options={modes.map((m) => ({ value: m.ref, label: m.displayName || m.ref }))}
                disabled={viewer || busy || active}
                onChange={(ref) => {
                  if (!id) setMode(ref);
                  else if (ref !== selectedMode)
                    void action(async () => {
                      await command({ type: 'session.mode.select', sessionId: id, modeRef: ref });
                      if (currentSession.current === id)
                        setDetails((current) => ({ ...current, id, modeRef: ref }));
                    });
                }}
              />
            </div>
          )}
          <div className="rail-settings">
            <button
              type="button"
              onClick={() => {
                setMenu(false);
                setSection('general');
                setSettingsOpen(true);
              }}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                aria-hidden="true"
              >
                <path d="M2 6h6m4 0h6M2 14h2m4 0h10" />
                <circle cx="10" cy="6" r="2" />
                <circle cx="6" cy="14" r="2" />
              </svg>
              {t('Settings', '设置')}
            </button>
            <ThemeButton />
          </div>
          <div className="sidebar-footer">
            <span className={'connection ' + (online ? 'online' : '')}>
              <i />
              {online ? t('Connected', '已连接') : t('Disconnected', '未连接')}
            </span>
            {member && (
              <div className="identity">
                <strong>{member.displayName}</strong>
                <button onClick={logout}>{t('Sign out', '退出登录')}</button>
              </div>
            )}
          </div>
        </>
      }
      actions={
        <>
          {page === 'workspace' && (
            <button
              className="icon-button context-button"
              aria-label={t('Toggle context', '切换运行概览')}
              aria-expanded={panel === 'context'}
              title={t('Context', '运行概览')}
              onClick={() => setPanel(panel === 'context' ? undefined : 'context')}
            >
              <svg
                width="17"
                height="17"
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                aria-hidden="true"
              >
                <rect x="2" y="3" width="16" height="14" rx="2" />
                <path d="M13 3v14" />
              </svg>
            </button>
          )}
          <Menu
            label={t('Workspace menu', '工作区菜单')}
            trigger={<span aria-hidden="true">•••</span>}
            items={[
              { label: t('Settings', '设置'), onSelect: () => setSettingsOpen(true) },
              {
                label: t('Keyboard shortcuts', '快捷键'),
                onSelect: () => {
                  setSection('keys');
                  setSettingsOpen(true);
                },
              },
            ]}
          />
          {settingsOpen && (
            <Dialog title={t('Settings', '设置')} close={() => setSettingsOpen(false)}>
              <div className="preferences">
                <Tabs
                  label={t('Preferences', '偏好设置')}
                  value={section}
                  onChange={setSection}
                  items={[
                    { value: 'general', label: t('Appearance', '外观') },
                    { value: 'workspace', label: t('Workspace', '工作区') },
                    { value: 'keys', label: t('Shortcuts', '快捷键') },
                  ]}
                />
                {section === 'keys' ? (
                  <dl className="budget-summary">
                    <dt>{t('Send', '发送')}</dt>
                    <dd>Enter</dd>
                    <dt>{t('New line', '换行')}</dt>
                    <dd>Shift + Enter</dd>
                    <dt>{t('Close overlay', '关闭浮层')}</dt>
                    <dd>Esc</dd>
                    <dt>{t('Next control', '下一个控件')}</dt>
                    <dd>Tab</dd>
                  </dl>
                ) : section === 'general' ? (
                  <>
                    <section>
                      <h3>{t('Theme', '主题')}</h3>
                      <div className="theme-grid">
                        {(['obsidian', 'ivory'] as const).map((name) => (
                          <button
                            key={name}
                            type="button"
                            aria-pressed={theme === name}
                            onClick={() => {
                              if (theme !== name) toggleTheme();
                            }}
                          >
                            <span className={'swatch ' + name} aria-hidden="true">
                              <i />
                              <i />
                              <i />
                            </span>
                            {name === 'ivory' ? t('Warm Ivory', '暖象牙') : t('Obsidian', '黑曜石')}{' '}
                            {theme === name ? '✓' : ''}
                          </button>
                        ))}
                      </div>
                      <h3>{t('Language', '语言')}</h3>{' '}
                      <SearchSelect
                        label={t('Language', '语言')}
                        value={language}
                        options={[
                          { value: 'zh-CN', label: '简体中文' },
                          { value: 'en', label: 'English' },
                        ]}
                        onChange={(v) => change(v === 'en' ? 'en' : 'zh-CN')}
                      />
                    </section>
                  </>
                ) : (
                  <>
                    {' '}
                    {roots && roots.length > 0 && (
                      <section>
                        <h3>{t('Workspace', '工作区')}</h3>
                        <SearchSelect
                          searchable
                          options={roots.map((value) => ({ value, label: value }))}
                          label={t('Workspace directory', '工作区目录')}
                          value={root}
                          onChange={(next) => {
                            if (next === root) return;
                            currentSession.current = '';
                            generation.current++;
                            setRoot(next);
                            setSessions([]);
                            setHost({});
                            setId('');
                            setDetails(undefined);
                            setHistory({ messages: [] });
                            setOlder([]);
                            setOlderCursor(undefined);
                            setRunId('');
                            setProgress(undefined);
                            setTeam([]);
                            setMode('');
                            setExtraSessions(false);
                            cursor.current = '0';
                          }}
                        />
                      </section>
                    )}
                    {member ? (
                      <>
                        <section>
                          <h3>{t('Available Modes', '可用 Mode')}</h3>
                          {member.allowedModes?.map((value) => (
                            <p key={value}>{value}</p>
                          ))}
                        </section>
                        <section>
                          <h3>{t('Available Providers', '可用服务商')}</h3>
                          {member.providers?.map((item) => (
                            <p key={item.id}>
                              {item.label} · {item.modelId}
                            </p>
                          ))}
                        </section>
                        {personal && (
                          <section>
                            <h3>{t('Personal budget', '个人预算')}</h3>
                            <PersonalBudget data={personal} />
                          </section>
                        )}
                      </>
                    ) : (
                      <section>
                        <h3>{t('Host profile', '模型配置')}</h3>
                        <ProfileSelect
                          profiles={host.profiles ?? []}
                          profile={profile}
                          onChange={setProfile}
                        />
                      </section>
                    )}
                  </>
                )}{' '}
              </div>
            </Dialog>
          )}
        </>
      }
    />
  );
}

function ProfileSelect({
  profiles,
  profile,
  onChange,
}: {
  profiles: Profile[];
  profile: string;
  onChange: (value: string) => void;
}) {
  const { t } = useLocale();
  return (
    <SearchSelect
      searchable
      label={t('Model profile', '模型配置')}
      value={profile}
      onChange={onChange}
      options={[
        { value: '', label: t('Default profile', '默认配置') },
        ...profiles.map((item) => ({
          value: item.name,
          label: item.name + ' · ' + item.modelId,
          disabled: item.ready === false,
        })),
      ]}
    />
  );
}
function MetricsPanel({ metrics }: { metrics?: Metrics | undefined }) {
  const { t } = useLocale();
  const n = (value?: number) => (typeof value === 'number' ? new Intl.NumberFormat().format(value) : '—');
  return (
    <section className="metric-grid" aria-label={t('Live metrics', '实时用量')}>
      <div className="context-meter">
        <div>
          <span>CTX</span>
          <strong>
            {n(metrics?.windowInputTokens)} / {n(metrics?.contextWindow)}
          </strong>
        </div>
        <progress
          aria-label={t('Context usage', '上下文用量')}
          max={metrics?.contextWindow || 1}
          value={metrics?.windowInputTokens || 0}
        />
      </div>
      <div>
        <span>Tokens</span>
        <strong>
          {n(metrics?.lastInputTokens)} / {n(metrics?.lastOutputTokens)}
        </strong>
      </div>
      <div>
        <span>Cache</span>
        <strong>{n(metrics?.lastCachedInputTokens)}</strong>
      </div>
      <div>
        <span>TPS</span>
        <strong>{metrics?.outputTokensPerSec?.toFixed(1) ?? '—'}</strong>
      </div>
    </section>
  );
}
function AgentTree({
  members,
  agents,
  status,
}: {
  members: TeamMember[];
  agents?: Record<string, Agent> | undefined;
  status?: string | undefined;
}) {
  const { t } = useLocale();
  if (!members.length && !status)
    return <p className="muted">{t('No active execution', '当前没有运行中的任务')}</p>;
  const nodes = members.length ? members : [{ id: 'main', parent: null, status: status ?? 'idle' }];
  function branch(parent: string | null, visited: readonly string[]): ReactNode {
    const children = nodes.filter((node) => node.parent === parent && !visited.includes(node.id));
    return (
      children.length > 0 && (
        <ul className="agent-tree">
          {children.map((node) => (
            <li key={node.id}>
              <div>
                <span>{node.id === 'main' ? t('Main agent', '主代理') : node.id}</span>
                <small>{agents?.[node.id]?.phase ?? node.status}</small>
              </div>
              {agents?.[node.id]?.currentTool && <small>{agents[node.id]?.currentTool}</small>}
              {branch(node.id, [...visited, node.id])}
            </li>
          ))}
        </ul>
      )
    );
  }
  return branch(null, []);
}
function PersonalBudget({ data }: { data: Record<string, unknown> }) {
  const { t } = useLocale();
  const usage = data.usage as
    | { daily: { tokens: number; cost: number }; monthly: { tokens: number; cost: number } }
    | undefined;
  const format = (value: unknown) =>
    typeof value === 'number' ? value.toLocaleString() : t('Unlimited', '不限');
  if (!usage) return null;
  return (
    <dl className="budget-summary">
      <dt>{t('Daily tokens', '每日词元')}</dt>
      <dd>
        {format(usage.daily.tokens)} / {format(data.dailyTokenLimit)}
      </dd>
      <dt>{t('Monthly tokens', '每月词元')}</dt>
      <dd>
        {format(usage.monthly.tokens)} / {format(data.monthlyTokenLimit)}
      </dd>
      <dt>{t('Daily cost', '每日费用')}</dt>
      <dd>
        ${usage.daily.cost.toFixed(4)} / {format(data.dailyCostLimitUsd)}
      </dd>
      <dt>{t('Monthly cost', '每月费用')}</dt>
      <dd>
        ${usage.monthly.cost.toFixed(4)} / {format(data.monthlyCostLimitUsd)}
      </dd>
      <dt>{t('Per-task limit', '单任务上限')}</dt>
      <dd>{format(data.perTaskBudgetCapUsd)}</dd>
    </dl>
  );
}
