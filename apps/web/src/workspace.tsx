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
import { NavigationItem, Sidebar } from './sidebar.js';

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
  const theme = useUI((ui) => ui.theme);
  const toggle = useUI((ui) => ui.toggleTheme);
  return (
    <button
      className="icon-button"
      onClick={toggle}
      aria-label="Toggle theme"
      title={theme === 'obsidian' ? 'Switch to Warm Ivory' : 'Switch to Obsidian'}
    >
      {theme === 'obsidian' ? '☼' : '☾'}
    </button>
  );
}
function Message({ message }: { message: HistoryMessage }) {
  if (message.role === 'thinking')
    return (
      <details className="tool-card">
        <summary>Reasoning</summary>
        <p>{message.text}</p>
      </details>
    );
  if (message.role === 'tool')
    return (
      <details className="tool-card">
        <summary>
          <span>⌘ {message.toolName ?? 'Tool call'}</span>
          <small>{message.toolStatus}</small>
        </summary>
        <pre>{message.toolArguments}</pre>
        <pre>{message.toolOutput ?? message.text}</pre>
      </details>
    );
  return (
    <article className={'message ' + message.role}>
      <div className="message-author">{message.role === 'user' ? 'You' : 'Saturn'}</div>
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
  const { page, panel, menu, setPage, setPanel, setMenu } = useUI();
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
    setError(failure instanceof Error ? failure.message : 'Request failed');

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
    if (!member || panel !== 'settings') return;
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
  }, [member, panel]);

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
            setHostError('Workspace Host is unavailable');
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
      if (!workspaceId) throw new Error('Workspace is unavailable');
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

  const currentTitle = sessions.find((item) => item.id === id)?.title ?? 'Workspace';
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
    <div className="app-shell">
      <Sidebar>
        <Brand />
        <nav className="navigation" aria-label="Main">
          {admin && (
            <NavigationItem
              label="Organization"
              current={page === 'organization'}
              onSelect={() => setPage('organization')}
            />
          )}
          {admin && (
            <NavigationItem
              label="Workspace"
              current={page === 'workspace' && !id}
              onSelect={() => setPage('workspace')}
            />
          )}
        </nav>
        <div className="sidebar-title">
          <h2>Sessions</h2>
          {!viewer && (
            <button
              className="icon-button"
              aria-label="New session"
              title="New session"
              disabled={busy || Boolean(hostError) || !auth.authenticated}
              onClick={() => {
                setPage('workspace');
                void action(async () => {
                  await create('New session');
                });
              }}
            >
              +
            </button>
          )}
        </div>
        <nav className="sessions" aria-label="Sessions">
          {sessions.map((session) => (
            <NavigationItem
              key={session.id}
              current={page === 'workspace' && session.id === id}
              label={session.title || 'Untitled session'}
              onSelect={() => {
                if (session.id !== id) select(session.id);
                setPage('workspace');
              }}
            />
          ))}
          {sessions.length === 0 && <p className="muted">No sessions</p>}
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
              More sessions
            </button>
          )}
        </nav>
        <div className="sidebar-footer">
          <span className={'connection ' + (online ? 'online' : '')}>
            <i />
            {online ? 'Connected' : 'Disconnected'}
          </span>
          {member && (
            <div className="identity">
              <strong>{member.displayName}</strong>
              <button onClick={logout}>Sign out</button>
            </div>
          )}
        </div>
      </Sidebar>
      <main className="main">
        <header className="toolbar">
          <button
            className="icon-button mobile-menu"
            aria-label="Open navigation"
            aria-haspopup="dialog"
            aria-expanded={menu}
            onClick={() => setMenu(!menu)}
          >
            ☰
          </button>
          <div className="toolbar-title">
            {page === 'organization' && admin ? 'Organization' : currentTitle}
          </div>
          {page === 'workspace' && modes.length > 0 && (
            <select
              aria-label="Session mode"
              value={selectedMode ?? ''}
              disabled={busy || viewer || active}
              onChange={(event) => {
                const ref = event.target.value;
                if (!id) setMode(ref);
                else
                  void action(async () => {
                    await command({ type: 'session.mode.select', sessionId: id, modeRef: ref });
                    setDetails((current) => ({ ...current, id, modeRef: ref }));
                  });
              }}
            >
              {modes.map((item) => (
                <option key={item.ref} value={item.ref}>
                  {item.displayName}
                </option>
              ))}
            </select>
          )}
          <div className="toolbar-actions">
            <ThemeButton />
            {page === 'workspace' && (
              <button
                className="icon-button"
                aria-label="Toggle context"
                aria-expanded={panel === 'context'}
                title="Context"
                onClick={() => setPanel(panel === 'context' ? undefined : 'context')}
              >
                ◫
              </button>
            )}
            <button
              className="icon-button"
              aria-label="Settings"
              title="Settings"
              onClick={() => setPanel(panel === 'settings' ? undefined : 'settings')}
            >
              ⚙
            </button>
          </div>
        </header>
        {page === 'organization' && admin ? (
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
                  <h1>What are we working on?</h1>
                  {!auth.authenticated && (
                    <p>
                      Run <code>saturn web</code> to open a new login link.
                    </p>
                  )}
                  {auth.authenticated && hostError && (
                    <p>
                      {hostError} <button onClick={() => void refresh()}>Retry</button>
                    </p>
                  )}
                  {member && !roots?.length && <p>No workspaces assigned.</p>}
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
                        <span>Approve {approval.toolName}?</span>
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
                            {approved ? 'Allow' : 'Deny'}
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
                <p className="muted">Read-only access</p>
              ) : (
                <form className="composer" onSubmit={(event) => void submit(event)}>
                  <textarea
                    aria-label="Message"
                    rows={2}
                    placeholder="Describe a task or ask a question…"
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
                      <select
                        aria-label="Provider"
                        value={provider || member.providers?.[0]?.id || ''}
                        onChange={(event) => setProvider(event.target.value)}
                      >
                        {!member.providers?.length && <option value="">No Provider assigned</option>}
                        {member.providers?.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.label} · {item.modelId}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <ProfileSelect profiles={host.profiles ?? []} profile={profile} onChange={setProfile} />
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
                        Stop
                      </button>
                    ) : (
                      <button
                        type="submit"
                        className="primary"
                        disabled={busy || !canSubmit || !prompt.trim()}
                      >
                        Send <span aria-hidden="true">↑</span>
                      </button>
                    )}
                  </div>
                </form>
              )}
            </div>
          </>
        )}
      </main>
      {panel && (page === 'workspace' || panel === 'settings') && (
        <aside className="inspection" aria-label={panel === 'context' ? 'Context' : 'Settings'}>
          <header className="inspection-title">
            <h2>{panel === 'context' ? 'Context' : 'Settings'}</h2>
            <button className="icon-button" aria-label="Close panel" onClick={() => setPanel(undefined)}>
              ×
            </button>
          </header>
          {panel === 'context' ? (
            <>
              <MetricsPanel metrics={metrics} />
              <section>
                <h3>Agent Tree</h3>
                <AgentTree
                  members={team}
                  agents={progress?.liveAgents}
                  status={progress?.status ?? details?.latestRun?.status}
                />
              </section>
            </>
          ) : (
            <>
              <section>
                <h3>Appearance</h3>
                <label>
                  Theme <ThemeButton />
                </label>
              </section>
              {roots && roots.length > 0 && (
                <section>
                  <h3>Workspace</h3>
                  <select
                    aria-label="Workspace directory"
                    value={root}
                    onChange={(event) => {
                      const next = event.target.value;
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
                  >
                    {roots.map((value) => (
                      <option value={value} key={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                </section>
              )}
              {member ? (
                <>
                  <section>
                    <h3>Available Modes</h3>
                    {member.allowedModes?.map((value) => (
                      <p key={value}>{value}</p>
                    ))}
                  </section>
                  <section>
                    <h3>Available Providers</h3>
                    {member.providers?.map((item) => (
                      <p key={item.id}>
                        {item.label} · {item.modelId}
                      </p>
                    ))}
                  </section>
                  {personal && (
                    <section>
                      <h3>Personal budget</h3>
                      <PersonalBudget data={personal} />
                    </section>
                  )}
                </>
              ) : (
                <section>
                  <h3>Host profile</h3>
                  <ProfileSelect profiles={host.profiles ?? []} profile={profile} onChange={setProfile} />
                </section>
              )}
            </>
          )}
        </aside>
      )}
    </div>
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
  return (
    <select aria-label="Model profile" value={profile} onChange={(event) => onChange(event.target.value)}>
      <option value="">Default profile</option>
      {profiles.map((item) => (
        <option value={item.name} key={item.name} disabled={item.ready === false}>
          {item.name} · {item.modelId}
        </option>
      ))}
    </select>
  );
}
function MetricsPanel({ metrics }: { metrics?: Metrics | undefined }) {
  const n = (value?: number) => (typeof value === 'number' ? new Intl.NumberFormat().format(value) : '—');
  return (
    <section className="metric-grid" aria-label="Live metrics">
      <div className="context-meter">
        <div>
          <span>CTX</span>
          <strong>
            {n(metrics?.windowInputTokens)} / {n(metrics?.contextWindow)}
          </strong>
        </div>
        <progress
          aria-label="Context usage"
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
  if (!members.length && !status) return <p className="muted">No active execution</p>;
  const nodes = members.length ? members : [{ id: 'main', parent: null, status: status ?? 'idle' }];
  function branch(parent: string | null, visited: readonly string[]): ReactNode {
    const children = nodes.filter((node) => node.parent === parent && !visited.includes(node.id));
    return (
      children.length > 0 && (
        <ul className="agent-tree">
          {children.map((node) => (
            <li key={node.id}>
              <div>
                <span>{node.id === 'main' ? 'Main agent' : node.id}</span>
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
  const usage = data.usage as
    | { daily: { tokens: number; cost: number }; monthly: { tokens: number; cost: number } }
    | undefined;
  const format = (value: unknown) => (typeof value === 'number' ? value.toLocaleString() : 'Unlimited');
  if (!usage) return null;
  return (
    <dl className="budget-summary">
      <dt>Daily tokens</dt>
      <dd>
        {format(usage.daily.tokens)} / {format(data.dailyTokenLimit)}
      </dd>
      <dt>Monthly tokens</dt>
      <dd>
        {format(usage.monthly.tokens)} / {format(data.monthlyTokenLimit)}
      </dd>
      <dt>Daily cost</dt>
      <dd>
        ${usage.daily.cost.toFixed(4)} / {format(data.dailyCostLimitUsd)}
      </dd>
      <dt>Monthly cost</dt>
      <dd>
        ${usage.monthly.cost.toFixed(4)} / {format(data.monthlyCostLimitUsd)}
      </dd>
      <dt>Per-task limit</dt>
      <dd>{format(data.perTaskBudgetCapUsd)}</dd>
    </dl>
  );
}
