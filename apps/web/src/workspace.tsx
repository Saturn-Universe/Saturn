import * as ProjectMenu from '@radix-ui/react-dropdown-menu';
import { taskStatus } from './task-orbit.js';
import { QuickSwitch } from './quick-switch.js';
import { ResourceCenter, type ResourceView } from './resource-center.js';
import { TaskWorkspace, competitionView } from './task-workspace.js';
import { useTaskGroups, listTasks } from './task-groups.js';
import { ModeSurface } from './mode-surface.js';
import { useReading } from './reading.js';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Composer, ComposerDrafts } from './composer.js';
import { Welcome } from './welcome.js';
import { Library } from './library.js';
import { AgentTree, MetricsPanel } from './inspector.js';
import Markdown from 'react-markdown';
import { follow, request, rpc, working, modeSessions } from './api.js';
import type {
  Assignment,
  Approval,
  Auth,
  HistoryMessage,
  HostInfo,
  Progress,
  Session,
  SessionDetails,
} from './api.js';
import { useUI } from './store.js';
import { useLocale } from './locale.js';
import { Shell } from './shell.js';
import { Appearance, SettingsFrame } from './settings-frame.js';
import { Dialog, Menu, SearchSelect } from './controls.js';
import { NavigationItem } from './sidebar.js';

import { usePreferences } from './preferences.js';
import { ModelSettings, SessionModeDialog } from './model-settings.js';
import { ModeManager, ModePicker } from './modes.js';
import './settings.css';
type TeamMember = { agentSessionId?: string; id: string; parent: string | null; status: string };
type History = { messages: HistoryMessage[]; nextBefore?: string };

export function Brand() {
  return (
    <div className="brand">
      <img src="/saturn-universe.png" alt="" />
      <span>Saturn</span>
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
// Pace cumulative snapshots locally. Never append a replay or animate stored history.
function LiveAnswer({ text, followTail }: { text: string; followTail: () => void }) {
  const reduced = useReading((state) => state.reduced);
  const [shown, show] = useState('');
  useEffect(() => {
    if (reduced || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      show(text);
      return;
    }
    let frame: number;
    const start = performance.now();
    const from = text.startsWith(shown) ? shown.length : 0;
    const duration = Math.min(250, (text.length - from) * 17);
    const draw = (now: number) => {
      const ratio = Math.min(1, Math.max(0, now - start) / (duration || 1));
      let end = from + Math.ceil((text.length - from) * ratio);
      if (end && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end++;
      show(text.slice(0, end));
      if (end < text.length) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [text, reduced]);
  useEffect(followTail, [shown, followTail]);
  return (
    <div className="live-answer" aria-busy="true">
      <Message message={{ id: 'stream', role: 'assistant', text: text.startsWith(shown) ? shown : '' }} />
    </div>
  );
}

function toolSummary(message: HistoryMessage) {
  if (!message.toolArguments) return '';
  try {
    const args = JSON.parse(message.toolArguments);
    const target = args?.path ?? args?.pattern ?? args?.skill ?? args?.query;
    return typeof target === 'string' ? target.slice(0, 120) : '';
  } catch {
    // History pages can contain truncated arguments.
    return '';
  }
}

// Streaming updates should not reparse the Markdown of older pages.
const Message = memo(function Message({
  message,
  author = 'Saturn',
}: {
  message: HistoryMessage;
  author?: string | undefined;
}) {
  const { t } = useLocale();
  if (message.role === 'thinking')
    return (
      <details className="tool-card trace-entry reasoning">
        <summary>{t('Reasoning', '思考摘要')}</summary>
        <div className="markdown">
          <Markdown skipHtml disallowedElements={['img', 'a']}>
            {message.text}
          </Markdown>
        </div>
      </details>
    );
  if (message.role === 'tool') {
    const status = message.toolStatus;
    const target = toolSummary(message);
    const tools: Record<string, string> = {
      read_file: t('Read', '读取文件'),
      write_file: t('Write', '写入文件'),
      edit_file: t('Edit', '编辑文件'),
      glob: t('Find files', '查找文件'),
      grep: t('Search', '搜索内容'),
      skill: t('Skill', '技能'),
      web_search: t('Web search', '网页搜索'),
      web_fetch: t('Fetch page', '读取网页'),
    };
    const name = message.toolName ?? '';
    const title = Object.hasOwn(tools, name) ? tools[name] : name || t('Tool call', '工具调用');
    const labels: Record<string, string> = {
      success: t('Done', '已完成'),
      error: t('Failed', '失败'),
      cancelled: t('Cancelled', '已取消'),
      denied: t('Denied', '已拒绝'),
    };
    return (
      <details className="tool-card trace-entry" data-status={status}>
        <summary>
          <span title={name}>{title}</span>
          {target && <code>{target}</code>}
          <small>{status ? (labels[status] ?? status) : t('Running', '执行中')}</small>
        </summary>
        {message.toolArguments && <pre>{message.toolArguments}</pre>}
        {(message.toolOutput || message.text) && <pre>{message.toolOutput || message.text}</pre>}
      </details>
    );
  }
  return (
    <article className={'message ' + message.role}>
      <div className="message-author">{message.role === 'user' ? t('You', '你') : author}</div>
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
});

function ApprovalCard({
  approval,
  send,
  runId,
}: {
  approval: Approval;
  send: (input: { type: string; [key: string]: unknown }) => Promise<void>;
  runId: string;
}) {
  const { t } = useLocale();
  const [answer, setAnswer] = useState('');
  const [sent, setSent] = useState(false);
  const { operator, approvalId, toolCallId } = approval;
  const submit = async (input: { type: string; [key: string]: unknown }) => {
    setSent(true);
    try {
      await send(input);
    } catch {
      setSent(false);
    }
  };
  const respond = (response: object) =>
    void submit({ type: 'operator.respond', runId, requestId: approvalId, response });
  return (
    <section className="tool-card approval" aria-live="polite">
      <strong>
        {approval.memberId && approval.memberId + ' · '}
        {operator?.prompt ?? t('Allow this tool?', '是否允许调用工具？') + ' ' + approval.toolName}
      </strong>
      {approval.reason && <p>{approval.reason}</p>}
      {approval.resources?.map((r, i) => (
        <code key={i}>{r}</code>
      ))}
      <fieldset disabled={sent}>
        {operator ? (
          <>
            {operator.kind === 'text' && (
              <>
                <textarea
                  value={answer}
                  maxLength={8192}
                  aria-label={t('Answer', '回复')}
                  onChange={(e) => setAnswer(e.target.value)}
                />
                <button
                  className="secondary"
                  disabled={!answer.trim()}
                  onClick={() => respond({ kind: 'text', text: answer.trim() })}
                >
                  {t('Reply', '回复')}
                </button>
              </>
            )}
            {operator.options?.map((o) => (
              <button
                key={o.id}
                className="secondary"
                onClick={() => respond({ kind: 'choice', optionId: o.id })}
              >
                {o.label}
              </button>
            ))}
            {operator.kind === 'external' && (
              <button className="secondary" onClick={() => respond({ kind: 'external_complete' })}>
                {t('Mark complete', '标为完成')}
              </button>
            )}
            <button className="secondary" onClick={() => respond({ kind: 'cancel' })}>
              {t('Cancel', '取消')}
            </button>
          </>
        ) : (
          [false, true].map((approved) => (
            <button
              className="secondary"
              key={String(approved)}
              onClick={() =>
                void submit({
                  type: 'tool.approval.resolve',
                  resume: true,
                  decision: {
                    approvalId,
                    toolCallId,
                    approved,
                    decidedBy: 'web-owner',
                    decidedAt: new Date().toISOString(),
                    reason: approved ? 'Approved in WebUI' : 'Denied in WebUI',
                  },
                })
              }
            >
              {approved ? t('Allow', '允许') : t('Deny', '拒绝')}
            </button>
          ))
        )}
      </fieldset>
    </section>
  );
}

export function Workspace({
  auth,
  logout,
  organization,
}: {
  auth: Exclude<Auth, { mode: 'org'; authenticated: false }>;
  logout: () => void;
  organization: (providers: boolean) => ReactNode;
}) {
  const { t, language, change, zh } = useLocale();
  const [switching, quick] = useState(false);
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.altKey ||
        e.shiftKey ||
        (!e.ctrlKey && !e.metaKey) ||
        e.key.toLowerCase() !== 'k' ||
        document.querySelector('dialog[open]')
      )
        return;
      e.preventDefault();
      quick(true);
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, []);
  const [desk, setDesk] = useState<ResourceView>();
  const [resources, setResources] = useState(false);
  const [manageProviders, setManageProviders] = useState(false);
  const [editingMode, setEditingMode] = useState(false);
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
  const accountTitle = admin ? t('Organization', '组织管理') : t('My access', '我的权限');
  const roots = auth.mode === 'org' ? member?.allowedWorkspaces : auth.workspaces;
  const localWorkspaces = auth.mode === 'local' && auth.localWorkspaces;
  const [pendingRoot, selectPendingRoot] = useState<string>();
  const [manualPath, showPath] = useState(false);
  const [openingFolder, opening] = useState(false);
  async function addFolder(path?: string) {
    if (openingFolder || busy) return;
    reportWorkspace('');
    opening(true);
    let directory = path;
    try {
      if (directory === undefined) {
        const picked = await request<{ directory: string | null }>('/api/local/workspaces/pick', 'POST', {});
        if (!picked.directory) return;
        directory = picked.directory;
      }
      const { root: next } = await request<{ root: string }>('/api/local/workspaces', 'POST', {
        directory,
        add: true,
      });
      showPath(false);
      setMenu(false);
      setPage('workspace');
      if (roots?.includes(next)) switchRoot(next);
      else {
        selectPendingRoot(next);
        window.dispatchEvent(new Event('saturn-session'));
      }
    } catch {
      showPath(true);
      reportWorkspace(
        directory
          ? t(
              'Cannot open this directory. Check the path and permissions.',
              '无法打开该文件夹，请检查路径和访问权限。',
            )
          : t('Folder picker unavailable. Enter a path instead.', '无法打开系统文件夹选择器，请改用路径。'),
      );
    } finally {
      opening(false);
    }
  }
  const [workspaceIssue, reportWorkspace] = useState('');
  const identity = member?.id ?? 'local';
  const savedWorkspace = 'saturn.root.' + identity;
  const [root, setRoot] = useState(() => {
    try {
      const saved = sessionStorage.getItem(savedWorkspace);
      if (saved && roots?.includes(saved)) return saved;
    } catch {
      /* Tab storage may be disabled. */
    }
    return roots?.[0] ?? '';
  });
  const [listing, setListing] = useState<{ key: string; rows: Session[] }>();
  const [id, setId] = useState('');
  const [host, setHost] = useState<HostInfo>({});
  const [hostError, setHostError] = useState('');
  const [details, setDetails] = useState<SessionDetails>();
  const [history, setHistory] = useState<History>({ messages: [] });
  const olderLoaded = useRef(false);
  const [older, setOlder] = useState<HistoryMessage[]>([]);
  const [expanded, setExpanded] = useState<Map<string, HistoryMessage>>(() => new Map());
  const [olderCursor, setOlderCursor] = useState<string>();
  const [handoff, setHandoff] = useState<Progress['draft']>();
  const [progress, setProgress] = useState<Progress>();
  const [runId, setRunId] = useState('');
  const [{ members: team, tasks: assignments }, setTeam] = useState<{
    members: TeamMember[];
    tasks: Assignment[];
  }>({ members: [], tasks: [] });
  const [hostLoaded, setHostLoaded] = useState(false);
  const [online, setOnline] = useState(false);
  const [drafts] = useState(() => new ComposerDrafts());
  const suggestionSequence = useRef(0);
  const [suggestion, setSuggestion] = useState<{ text: string; key: string }>();
  const [chosen, setChosen] = useState<Session>();
  const [worker, setWorker] = useState<TeamMember>();
  const agentSession = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (pendingRoot && roots?.includes(pendingRoot)) {
      selectPendingRoot(undefined);
      switchRoot(pendingRoot);
    } else if (roots && !roots.includes(root)) switchRoot(roots[0] ?? '');
  }, [roots, root, pendingRoot]);
  const scope = JSON.stringify([identity, root]);
  const prefs = usePreferences(scope, id, host, member);
  const { modes, mode, models } = prefs;
  const currentRoot = useRef(root);
  currentRoot.current = root;
  const refreshTicket = useRef(0);
  const syncTicket = useRef(0);
  const restored = useRef('');
  const selectedMode =
    (id && (details?.modeRef ?? chosen?.modeRef)) || mode || host.activeMode?.ref || 'default@1';
  const sessionScope = JSON.stringify([identity, root, selectedMode]);
  const sessions = listing?.key === sessionScope ? listing.rows : [];
  const anchor = 'saturn.last.' + sessionScope;
  const draftKey = JSON.stringify([
    identity,
    root,
    id,
    worker?.agentSessionId ?? 'main',
    ...(!id ? [selectedMode] : []),
  ]);
  useEffect(() => {
    if (!hostLoaded || !selectedMode || !auth.authenticated || (member && !root)) return;
    let valid = true;
    void modeSessions(root, selectedMode).then(
      (rows) => {
        if (valid) {
          setListing({ key: sessionScope, rows });
          setListError('');
        }
      },
      (reason: Error) => {
        if (valid) setListError(reason.message);
      },
    );
    return () => {
      valid = false;
    };
  }, [hostLoaded, host, sessionScope, root, selectedMode, auth.authenticated, member]);
  useEffect(() => {
    if (restored.current === scope || !sessions.length) return;
    restored.current = scope;
    if (currentSession.current) return;
    try {
      const saved = sessionStorage.getItem(anchor);
      const session = sessions.find((s) => s.id === saved);
      if (session) select(session.id, session, true);
    } catch {
      /* optional tab memory */
    }
  }, [sessions, scope, anchor]);
  const [listError, setListError] = useState('');
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const [busy, setBusy] = useState(false);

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
    const ticket = ++refreshTicket.current;
    if (!auth.authenticated || (member && !root)) return;
    await command<HostInfo>({ type: 'host.status' }).then(
      ({ result }) => {
        if (ticket === refreshTicket.current) {
          setHost(result);
          setHostLoaded(true);
          setHostError('');
        }
      },
      (reason: Error) => {
        if (ticket === refreshTicket.current) setHostError(reason.message);
      },
    );
  }, [command, auth.authenticated, member, root]);

  const syncSession = useCallback(
    async (sessionId: string, version: number) => {
      if (!sessionId) return;
      const ticket = ++syncTicket.current;
      await Promise.all([
        command<History>({
          type: 'session.history',
          sessionId,
          agentSessionId: agentSession.current,
          limit: 24,
        }).then(({ result }) => {
          if (
            ticket === syncTicket.current &&
            version === generation.current &&
            currentSession.current === sessionId
          ) {
            setHandoff(undefined);
            setHistory((previous) => {
              if (!olderLoaded.current || !previous.messages.length) return result;
              const overlap = previous.messages.findIndex((m) => m.id === result.messages[0]?.id);
              if (overlap <= 0) return result;
              return { ...result, messages: [...previous.messages.slice(0, overlap), ...result.messages] };
            });
          }
        }),
        command<SessionDetails>({ type: 'session.query', sessionId }).then(({ result }) => {
          if (
            ticket !== syncTicket.current ||
            version !== generation.current ||
            currentSession.current !== sessionId
          )
            return;
          setDetails(result);
          if (result.latestRun?.id && result.latestRun.id !== currentRun.current) {
            if (agentSession.current) {
              agentSession.current = undefined;
              setWorker(undefined);
              setHistory({ messages: [] });
              setOlder([]);
              setOlderCursor(undefined);
              setExpanded(new Map());
              olderLoaded.current = false;
              generation.current++;
            }
            currentRun.current = result.latestRun.id;
            cursor.current = '0';
            setHandoff(undefined);
            setProgress(undefined);
            setTeam({ members: [], tasks: [] });
            setRunId(result.latestRun.id);
          }
        }),
      ]).catch((reason: Error) => {
        if (
          ticket === syncTicket.current &&
          version === generation.current &&
          currentSession.current === sessionId
        )
          setError(reason.message);
      });
    },
    [command],
  );

  useEffect(() => {
    if (!localWorkspaces || !root) {
      void refresh();
      return;
    }
    let active = true;
    void request('/api/local/workspaces', 'POST', { directory: root })
      .catch(() => {})
      .then(() => {
        if (active) void refresh();
      });
    return () => {
      active = false;
    };
  }, [refresh, root, localWorkspaces]);
  useEffect(() => {
    if (member || !auth.authenticated || !host.providerReload) return;
    let active = true;
    let inflight = false;
    const poll = () => {
      if (document.hidden || inflight) return;
      const ticket = refreshTicket.current;
      inflight = true;
      void command<HostInfo>({ type: 'host.status' })
        .then(
          ({ result }) => {
            if (!active || ticket !== refreshTicket.current) return;
            setHost((previous) =>
              previous.providerReload?.generation === result.providerReload?.generation &&
              previous.providerReload?.state === result.providerReload?.state
                ? previous
                : result,
            );
          },
          () => {},
        )
        .finally(() => {
          inflight = false;
        });
    };
    const timer = setInterval(poll, 4000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [auth.authenticated, member, command, host.providerReload]);
  useEffect(() => {
    if (!member || !settingsOpen || section !== 'workspace') return;
    setPersonal(undefined);
    let active = true;
    void request<Record<string, unknown>>('/api/org/me').then(
      (data) => {
        if (active && data.id === member.id && data.role === member.role) setPersonal(data);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [member, settingsOpen, section]);

  useEffect(() => {
    if (!auth.authenticated || (member && !root)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    const workspaceRoot = root || undefined;
    const base = workspaceRoot ? { workspaceRoot } : {};
    let counter = 0;
    const synchronize = () => {
      if (!active) return;
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        const version = generation.current;
        if (++counter % 4 === 1) void refresh();
        void syncSession(currentSession.current, version);
        if (runId)
          void command<{ members: TeamMember[]; tasks?: Assignment[]; runId?: string; sessionId?: string }>({
            type: 'team.query',
            runId,
          }).then(
            ({ result }) => {
              if (
                active &&
                currentRun.current === runId &&
                (!result.runId || result.runId === runId) &&
                (!result.sessionId || result.sessionId === currentSession.current)
              )
                setTeam({ members: result.members, tasks: result.tasks ?? [] });
            },
            () => {},
          );
      }, 160);
    };
    if (runId) {
      // A restored Run may have no fresh events after the browser reconnects.
      synchronize();
    }
    let lastDraft: Progress['draft'];
    const stop = follow(
      () => [
        ...(hostLoaded ? [{ subscriptionId: 'workspace', modeRef: selectedMode, ...base }] : []),
        ...(runId ? [{ subscriptionId: 'run', ...base, runId, after: cursor.current }] : []),
      ],
      (connected) => {
        setOnline(connected);
        if (!connected && member) window.dispatchEvent(new Event('saturn-session'));
      },
      (updates) => {
        if (!active || currentRun.current !== runId) return;
        for (const update of updates) {
          if (update.type === 'run.progress' && update.runId === runId) {
            const next = update.result as Progress;
            // A replay may repeat a snapshot or deliver older progress. Equal
            // cursors may carry newer telemetry. Never round journal positions.
            if (
              typeof next?.cursor !== 'string' ||
              !/^(0|[1-9]\d{0,18})$/.test(next.cursor) ||
              BigInt(next.cursor) > 9223372036854775807n ||
              BigInt(next.cursor) < BigInt(cursor.current)
            )
              continue;
            cursor.current = next.cursor;
            if (
              next.draft &&
              lastDraft &&
              next.draft.requestId === lastDraft.requestId &&
              (next.draft.revision ?? 0) < (lastDraft.revision ?? 0)
            )
              next.draft = lastDraft;
            if (lastDraft && !next.draft && (next.status === 'running' || next.status === 'completed')) {
              // Keep the last preview until the history request started after this transition resolves.
              ++syncTicket.current;
              setHandoff(lastDraft);
              synchronize();
            } else if (next.draft || (next.status !== 'completed' && next.status !== 'running'))
              setHandoff(undefined);
            lastDraft = next.draft;
            setProgress(next);
            // The snapshot completes after its journal events.
            if (!working(next.status) || next.hasMore) synchronize();
          }
          if (update.type === 'subscription.ready') void refresh();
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
  }, [auth.authenticated, command, member, refresh, root, runId, syncSession, selectedMode, hostLoaded]);

  const followTail = useCallback(() => {
    if (stickToBottom.current) tail.current?.scrollIntoView({ block: 'end' });
  }, []);
  useEffect(followTail, [followTail, history, progress, id]);

  const action = async (fn: () => Promise<void>) => {
    const version = generation.current;
    setError('');
    setWarning('');
    setBusy(true);
    try {
      await fn();
    } catch (reason) {
      if (version === generation.current) notice(reason);
    } finally {
      setBusy(false);
    }
  };
  function select(sessionId: string, session?: Session, restoring = false) {
    try {
      if (sessionId) sessionStorage.setItem(anchor, sessionId);
      else if (currentSession.current && !restoring) sessionStorage.removeItem(anchor);
    } catch {
      /* optional tab memory */
    }
    setDesk(undefined);
    setChosen(session);
    setWarning('');
    setSuggestion(undefined);
    setWorker(undefined);
    agentSession.current = undefined;
    currentRun.current = '';
    generation.current++;
    currentSession.current = sessionId;
    stickToBottom.current = true;
    setId(sessionId);
    setDetails(undefined);
    olderLoaded.current = false;
    setOlder([]);
    setExpanded(new Map());
    setOlderCursor(undefined);
    setHistory({ messages: [] });
    setHandoff(undefined);
    setProgress(undefined);
    setTeam({ members: [], tasks: [] });
    setRunId('');
    cursor.current = '0';
    if (!restoring) setMenu(false);
    setError('');
    if (sessionId) void syncSession(sessionId, generation.current);
  }
  function switchRoot(next: string) {
    if (next === root) return;
    select('', undefined, true);
    try {
      sessionStorage.setItem(savedWorkspace, next);
    } catch {
      /* optional tab memory */
    }
    currentRoot.current = next;
    restored.current = '';
    setRoot(next);
    setListing(undefined);
    setListError('');
    setHost({});
    setHostError('');
    setHostLoaded(false);
    setEditingMode(false);
  }
  function switchAgent(agentId: string) {
    const next = agentId === 'main' ? undefined : team.find((a) => a.id === agentId);
    if (agentId === (worker?.id ?? 'main')) return;
    if (agentId !== 'main' && !next?.agentSessionId) return;
    agentSession.current = next?.agentSessionId;
    setWorker(next);
    olderLoaded.current = false;
    setOlder([]);
    setExpanded(new Map());
    setOlderCursor(undefined);
    setHistory({ messages: [] });
    setError('');
    stickToBottom.current = true;
    void syncSession(id, ++generation.current);
    if (window.matchMedia('(max-width: 860px)').matches) setPanel(undefined);
  }
  async function create(
    title: string,
    transferDraft = false,
    selected = selectedMode,
    bind?: (id: string) => Promise<void>,
  ) {
    const version = generation.current;
    const { result: workspaces } = await command<{ id: string }[]>({ type: 'workspace.query' });
    const workspaceId =
      workspaces[0]?.id ??
      (await command<{ workspaceId: string }>({ type: 'workspace.create', rootUri: 'file:///' })).result
        .workspaceId;
    const { result } = await command<{ sessionId: string }>(
      { type: 'session.create', workspaceId, title },
      selected && member ? { modeRef: selected } : {},
    );
    prefs.initialize(result.sessionId);
    if (!member && selected && selected !== host.activeMode?.ref)
      await command({ type: 'session.mode.select', sessionId: result.sessionId, modeRef: selected });
    if (bind) {
      try {
        await bind(result.sessionId);
      } catch (error) {
        if (currentRoot.current === root) void refresh();
        throw error;
      }
    }
    if (version === generation.current && transferDraft)
      drafts.move(draftKey, JSON.stringify([identity, root, result.sessionId, 'main']));
    if (version === generation.current)
      select(result.sessionId, {
        id: result.sessionId,
        workspaceId,
        modeRef: selected,
        title,
        updatedAt: '',
        runCount: 0,
      });
    if (currentRoot.current === root) void refresh();
    return { workspaceId, sessionId: result.sessionId };
  }
  async function submit(text: string, effort?: string, images?: { name: string; base64: string }[]) {
    if (currentSession.current !== id || currentRoot.current !== root || agentSession.current) return false;
    if (modelMissing || !directory.ready) return false;
    let sessionId = id;
    let workspaceId = chosen?.workspaceId ?? details?.workspaceId;
    let version = generation.current;
    setError('');
    setWarning('');
    try {
      if (!sessionId) {
        const created = await create(text.split('\n')[0]?.slice(0, 72) || t('New session', '新建对话'), true);
        sessionId = created.sessionId;
        workspaceId = created.workspaceId;
        if (currentSession.current !== sessionId) return false;
        version = generation.current;
      }
      if (!workspaceId) throw Error(t('Workspace is unavailable', '工作区不可用'));
      if (taskMode && id) {
        const latest = (await listTasks(root, taskMode.ref)).find((t) => t.sessions.includes(sessionId));
        if (version !== generation.current) return false;
        if (latest?.revision !== task?.revision) {
          await directory.read();
          throw Error(
            t(
              'Task settings changed. Review them before sending again.',
              '任务设置已变更，请核对后重新发送。',
            ),
          );
        }
      }
      const overrides: Record<string, Record<string, number | string | boolean>> = {};
      for (const field of host.modeTuning?.[taskMode?.ref ?? ''] ?? []) {
        const value = task?.tuning?.[field.key];
        if (!member && value !== undefined && ['limits', 'retry', 'compaction'].includes(field.group))
          (overrides[field.group] ??= {})[field.key] = value;
      }
      const limits = {
        ...overrides.limits,
        ...(!member && task?.maxParallelTools ? { maxParallelTools: task.maxParallelTools } : {}),
        ...(!member && task?.maxToolCalls ? { maxToolCalls: task.maxToolCalls } : {}),
        ...(task?.maxTotalTokens ? { maxTotalTokens: task.maxTotalTokens } : {}),
        ...(!member && task?.maxTurns ? { maxTurns: task.maxTurns } : {}),
      };
      const providerId = member ? model : undefined;
      const reply = await command<{ runId: string }>(
        {
          type: 'run.submit',
          ...(!member &&
          !task &&
          (!id || (chosen?.runCount === 0 && ['New session', '新建对话'].includes(chosen.title)))
            ? {
                autoTitle: id
                  ? chosen?.title
                  : text.split('\n')[0]?.slice(0, 72) || t('New session', '新建对话'),
              }
            : {}),
          input: {
            workspaceId,
            sessionId,
            content: text ? [{ type: 'text', text }] : [],
            ...(!member
              ? {
                  ...(model ? { profile: model } : {}),
                  ...(task?.workerProfile ? { workerProfile: task.workerProfile } : {}),
                  config: {
                    streamText: true,
                    ...overrides,
                    ...(task?.teamMaxConcurrency ? { teamMaxConcurrency: task.teamMaxConcurrency } : {}),
                    ...(task?.disabledSkills ? { disabledSkills: task.disabledSkills } : {}),
                    ...(task?.disabledMcpServers ? { disabledMcpServers: task.disabledMcpServers } : {}),
                    ...(task?.workerEffort ? { workerReasoningEffort: task.workerEffort } : {}),
                    ...(Object.keys(limits).length ? { limits } : {}),
                    ...(effort ? { responses: { storage: 'local_stateless', reasoning: { effort } } } : {}),
                  },
                }
              : task?.maxTotalTokens
                ? { config: { limits } }
                : {}),
          },
        },
        providerId ? { providerId } : images?.length ? { images } : {},
      );
      if (version !== generation.current) return true;
      if (reply.warnings?.length)
        setWarning(t('Budget warning', '预算预警') + ' · ' + reply.warnings.join(', '));
      stickToBottom.current = true;
      setTeam({ members: [], tasks: [] });
      setHandoff(undefined);
      setProgress(undefined);
      cursor.current = '0';
      currentRun.current = reply.result.runId;
      setRunId(reply.result.runId);
      void syncSession(sessionId, version);
      return true;
    } catch (reason) {
      if (version === generation.current) notice(reason);
      return false;
    }
  }

  const currentTitle =
    sessions.find((item) => item.id === id)?.title ?? chosen?.title ?? t('Workspace', '工作区');
  const taskMode = modes.find((m) => m.ref === selectedMode && competitionView(m));
  const directory = useTaskGroups(scope, root, taskMode?.ref, viewer);
  const task = taskMode ? directory.tasks.find((task) => task.sessions.includes(id)) : undefined;
  const model = task?.profile ?? prefs.current.model;
  const efforts = task?.profile
    ? (host.profiles?.find((p) => p.name === model)?.reasoningEfforts ?? [])
    : prefs.current.efforts;
  const effort = task?.profile ? (task.effort ?? '') : prefs.current.effort;
  const modelMissing = task?.profile
    ? !models.some((m) => m.value === model && !m.disabled) ||
      !!(task.workerProfile && !models.some((m) => m.value === task.workerProfile && !m.disabled)) ||
      !!(task.effort && !efforts.includes(task.effort)) ||
      !!(
        task.workerEffort &&
        !(
          task.workerProfile
            ? host.profiles?.find((p) => p.name === task.workerProfile)?.reasoningEfforts
            : efforts
        )?.includes(task.workerEffort)
      )
    : prefs.current.missing;
  const taskDesk = !!taskMode && page === 'workspace';
  const sectionView = taskDesk && root && auth.authenticated ? desk : undefined;
  useEffect(() => setDesk(undefined), [scope, taskMode?.ref, page]);
  const shortcuts = (taskMode?.webWorkspace?.views ?? []).flatMap(({ component, label }) =>
    component === 'knowledge' ||
    component === 'skills' ||
    component === 'mcp' ||
    component === 'queue' ||
    component === 'files' ||
    component === 'usage'
      ? [[component, label] as const]
      : [],
  );
  const taskEntry = taskMode && competitionView(taskMode);
  function openTasks() {
    if (!taskEntry) return;
    setDesk(undefined);
    if (taskMode) void directory.read();
    select('');
    setPage('workspace');
  }
  const hostLoading = !hostLoaded && !hostError && auth.authenticated && (!member || !!root);
  const modeControls = {
    scope,
    modes,
    value: selectedMode,
    disabled: viewer || busy || hostLoading || !!hostError,
    loading: hostLoading,
    error: hostError,
    onRetry: () => void refresh(),
    onChange: (ref: string) => {
      if (ref === selectedMode) return;
      prefs.chooseMode(ref);
      select('');
      setPage('workspace');
    },
    onManage: () => {
      setMenu(false);
      setSection('modes');
      setSettingsOpen(true);
    },
  };
  const active =
    !!runId &&
    (progress
      ? working(progress.status)
      : runId !== details?.latestRun?.id || working(details?.latestRun?.status));
  const agentId = worker?.id ?? 'main';
  const canSteer =
    !!worker?.agentSessionId &&
    !member &&
    active &&
    team.some((a) => a.agentSessionId === worker.agentSessionId && a.status === 'running');
  async function steer(content: string) {
    if (
      !canSteer ||
      currentRun.current !== runId ||
      !worker?.agentSessionId ||
      worker.agentSessionId !== agentSession.current
    )
      return false;
    await command({ type: 'run.steer', runId, agentSessionId: worker.agentSessionId, content });
    return true;
  }
  const metrics = progress?.telemetry?.[agentId] ?? progress?.liveAgents?.[agentId];
  const modeDenied = !!member?.allowedModes && (!selectedMode || !member.allowedModes.includes(selectedMode));
  const canSubmit = Boolean(
    !modeDenied &&
      directory.ready &&
      !(task?.profile && modelMissing) &&
      !viewer &&
      !hostLoading &&
      !hostError &&
      auth.authenticated &&
      (!member || (root && member.providers?.length)),
  );
  async function readMore(message: HistoryMessage) {
    const version = generation.current;
    const { result } = await command<HistoryMessage>({
      type: 'session.history.message',
      sessionId: id,
      agentSessionId: agentSession.current,
      position: message.position,
      offset: message.nextOffset,
    });
    if (version !== generation.current || result.id !== message.id) return;
    setExpanded((m) =>
      new Map(m).set(message.id, {
        ...message,
        text: message.text + result.text,
        nextOffset: result.nextOffset,
      }),
    );
  }
  const messages = [
    ...older,
    ...history.messages.filter((message) => !older.some((old) => old.id === message.id)),
  ].map((m) => expanded.get(m.id) ?? m);
  const live = active ? progress?.liveAgents?.[agentId] : undefined;
  const draft = worker ? undefined : ((active ? progress?.draft : undefined) ?? handoff);
  const recorded = (role: string, requestId?: string) =>
    requestId && messages.some((m) => m.role === role && m.requestId === requestId);
  return (
    <Shell
      taskDesk={taskDesk}
      modeRef={selectedMode}
      brand={<Brand />}
      title={
        taskDesk
          ? taskMode.displayName || taskMode.ref
          : page === 'organization' && member
            ? accountTitle
            : currentTitle
      }
      workspace={{
        navigation: (
          <>
            {localWorkspaces && (
              <section className="project-switcher">
                <header>
                  <strong>{t('Projects', '项目')}</strong>
                  <button
                    type="button"
                    className="folder-add"
                    disabled={openingFolder || busy}
                    onClick={() => void addFolder()}
                    title={t('Add folder', '添加文件夹')}
                    aria-label={t('Add folder', '添加文件夹')}
                  >
                    <svg
                      width="18"
                      height="18"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      strokeLinejoin="round"
                      strokeLinecap="round"
                    >
                      <path d="M3 7V5a1 1 0 011-1h5l2 3h9a1 1 0 011 1v10a2 2 0 01-2 2H5a2 2 0 01-2-2V7ZM12 10v7m-3.5-3.5h7" />
                    </svg>
                  </button>
                  <ProjectMenu.Root>
                    <ProjectMenu.Trigger
                      className="path-add"
                      disabled={openingFolder || busy}
                      aria-label={t('Project options', '项目选项')}
                    >
                      …
                    </ProjectMenu.Trigger>
                    <ProjectMenu.Portal>
                      <ProjectMenu.Content className="project-menu" sideOffset={5} align="end">
                        <ProjectMenu.Item onSelect={() => void addFolder()}>
                          {t('Choose folder…', '选择文件夹…')}
                        </ProjectMenu.Item>
                        <ProjectMenu.Item
                          onSelect={() => {
                            reportWorkspace('');
                            showPath(true);
                          }}
                        >
                          {t('Open by path', '通过路径打开')}
                        </ProjectMenu.Item>
                      </ProjectMenu.Content>
                    </ProjectMenu.Portal>
                  </ProjectMenu.Root>
                </header>
                <div className="project-folders">
                  {roots?.map((item) => {
                    const parts = item.split(/[\\/]/).filter(Boolean),
                      name = parts.at(-1) || item;
                    const repeated = roots.some(
                      (r) => r !== item && r.split(/[\\/]/).filter(Boolean).at(-1) === name,
                    );
                    return (
                      <button
                        className="workspace-launch"
                        key={item}
                        title={item}
                        aria-label={item}
                        aria-current={item === root ? 'page' : undefined}
                        disabled={busy || openingFolder}
                        onClick={() => {
                          switchRoot(item);
                          setMenu(false);
                          setPage('workspace');
                        }}
                      >
                        <svg
                          width="17"
                          height="17"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinejoin="round"
                        >
                          <path d="M3 6a2 2 0 012-2h5l2 3h7a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z" />
                        </svg>
                        <span>
                          {name}
                          {repeated && <small>{item}</small>}
                        </span>
                        {item === root && <i aria-hidden="true">✓</i>}
                      </button>
                    );
                  })}
                </div>
                {openingFolder && <small role="status">{t('Opening folder…', '正在打开文件夹…')}</small>}
              </section>
            )}
            <nav className="navigation" aria-label={t('Main', '主导航')}>
              {member && (
                <NavigationItem
                  icon="organization"
                  label={accountTitle}
                  current={page === 'organization'}
                  onSelect={() => {
                    setManageProviders(false);
                    setPage('organization');
                  }}
                />
              )}
              {member && (
                <NavigationItem
                  icon="workspace"
                  label={t('Workspace', '工作区')}
                  current={page === 'workspace' && !id && !taskMode}
                  onSelect={() => {
                    select('');
                    setPage('workspace');
                  }}
                />
              )}
              {taskEntry && (
                <NavigationItem
                  icon="tasks"
                  current={taskDesk && !sectionView}
                  label={taskEntry.label}
                  onSelect={openTasks}
                />
              )}
              {!taskDesk && root && auth.authenticated && (
                <NavigationItem
                  icon="resources"
                  label={t('Resources', '资源中心')}
                  current={false}
                  onSelect={() => {
                    setMenu(false);
                    setResources(true);
                  }}
                />
              )}
              {taskDesk &&
                root &&
                auth.authenticated &&
                shortcuts.map(([key, label]) => (
                  <NavigationItem
                    key={key}
                    icon={key}
                    current={sectionView === key}
                    label={label}
                    onSelect={() => {
                      setMenu(false);
                      setDesk(key);
                    }}
                  />
                ))}
            </nav>
            <SessionRail compact={taskDesk} label={t('Sessions', '会话管理')}>
              <Library
                key={sessionScope}
                mode={selectedMode}
                identity={identity}
                root={root}
                localProjects={!!localWorkspaces}
                roots={roots ?? []}
                id={page === 'workspace' ? id : ''}
                viewer={viewer}
                busy={busy || !!hostError || !auth.authenticated}
                canCreate={!member || (!!root && !!mode)}
                sessions={sessions}
                onRoot={switchRoot}
                onSelect={(session) => {
                  setDesk(undefined);
                  if (session.id !== id) select(session.id, session);
                  setPage('workspace');
                }}
                onCreate={async () => {
                  setPage('workspace');
                  setBusy(true);
                  try {
                    return (await create(t('New session', '新建对话'))).sessionId;
                  } finally {
                    setBusy(false);
                  }
                }}
                onUpdate={(changed, title) => {
                  if (currentRoot.current !== root) return;
                  if (changed === currentSession.current) {
                    if (title === undefined) select('');
                    else setChosen((old) => (old ? { ...old, title } : old));
                  }
                  void refresh();
                }}
              />
            </SessionRail>
          </>
        ),
        content:
          page === 'organization' && member ? (
            organization(manageProviders)
          ) : (
            <>
              {sectionView && (
                <ResourceCenter
                  mode={selectedMode}
                  key={JSON.stringify([sessionScope, sectionView])}
                  view={sectionView}
                  root={root}
                  scope={scope}
                  sessions={sessions}
                  current={id}
                  host={hostError ? {} : host}
                  org={!!member}
                  close={() => setDesk(undefined)}
                  open={(session) => {
                    setDesk(undefined);
                    if (session.id !== id) select(session.id, session);
                  }}
                />
              )}
              <div className="workspace-surface" hidden={!!sectionView}>
                <TaskWorkspace
                  key={scope}
                  directory={directory}
                  options={{ org: !!member, host, models, mode: taskMode }}
                  mode={taskMode?.ref}
                  scope={scope}
                  root={root}
                  org={!!member}
                  viewer={viewer}
                  sessionId={id}
                  runId={runId}
                  sessions={sessions}
                  title={currentTitle}
                  status={progress?.status ?? details?.latestRun?.status}
                  agent={agentId}
                  team={team}
                  assignments={assignments}
                  switchAgent={switchAgent}
                  messages={messages}
                  back={openTasks}
                  open={(s) => select(s.id, s)}
                  create={async (title, bind) => (await create(title, false, taskMode?.ref, bind)).sessionId}
                  busy={busy || !!hostError || !auth.authenticated}
                  pending={progress?.pendingApprovals?.length ?? 0}
                  alert={error || warning || hostError || listError}
                  stickToBottom={stickToBottom}
                >
                  <ModeSurface
                    session={id}
                    stickToBottom={stickToBottom}
                    mode={
                      taskMode || hostError || (id && !details)
                        ? undefined
                        : modes.find((m) => m.ref === selectedMode)
                    }
                    scope={scope}
                    title={currentTitle}
                    messages={messages}
                    agent={agentId}
                    status={progress?.status ?? details?.latestRun?.status}
                    pending={!member && !worker ? (progress?.pendingApprovals?.length ?? 0) : 0}
                    attention={!!error || !!warning || !!worker}
                  >
                    <div
                      className="thread"
                      onScroll={(event) => {
                        const node = event.currentTarget;
                        stickToBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 100;
                      }}
                    >
                      {!messages.length && (!id || details) && !worker && !active && (
                        <div className="empty-state">
                          <Welcome
                            mode={
                              modes.find((item) => item.ref === selectedMode)?.displayName || selectedMode
                            }
                            root={root}
                            suggest={
                              canSubmit
                                ? (text) => setSuggestion({ text, key: String(++suggestionSequence.current) })
                                : undefined
                            }
                          />
                          {!auth.authenticated && (
                            <p>
                              {t(
                                'Run saturn web to open a new login link.',
                                '运行 saturn web 获取新的登录链接。',
                              )}
                            </p>
                          )}
                          {auth.authenticated && hostError && (
                            <p>
                              {hostError} <button onClick={() => void refresh()}>{t('Retry', '重试')}</button>
                            </p>
                          )}
                          {member && !roots?.length && (
                            <p>{t('No workspaces assigned.', '尚未分配工作区。')}</p>
                          )}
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
                                  agentSessionId: agentSession.current,
                                  before: olderCursor ?? history.nextBefore,
                                });
                                if (generation.current !== version) return;
                                olderLoaded.current = true;
                                setOlder((current) => [...result.messages, ...current]);
                                setOlderCursor(result.nextBefore);
                              })
                            }
                          >
                            {t('Earlier messages', '更早的消息')}
                          </button>
                        )}
                        {messages.map((item) => (
                          <div key={item.id} className="message-block">
                            <Message message={item} author={worker?.id} />
                            {item.nextOffset !== undefined && (
                              <button
                                className="secondary"
                                disabled={busy}
                                onClick={() => void action(() => readMore(item))}
                              >
                                {t('Read more', '展开更多')}
                              </button>
                            )}
                          </div>
                        ))}
                        {live?.reasoningSummary && !recorded('thinking', live.requestId) && (
                          <Message
                            key={`thinking:${live.requestId ?? runId}`}
                            message={{ id: 'reasoning', role: 'thinking', text: live.reasoningSummary }}
                          />
                        )}
                        {draft?.text && !recorded('assistant', draft.requestId) ? (
                          <LiveAnswer
                            key={`answer:${draft.requestId ?? runId}`}
                            text={draft.text}
                            followTail={followTail}
                          />
                        ) : (
                          active &&
                          !progress?.pendingApprovals?.length && (
                            <div className="live-status" role="status">
                              {live?.currentTool ||
                                (live?.phase === 'thinking'
                                  ? t('Thinking…', '思考中…')
                                  : t('Working…', '处理中…'))}
                            </div>
                          )
                        )}
                        {!member &&
                          !worker &&
                          progress?.pendingApprovals?.map((approval) => (
                            <ApprovalCard
                              key={approval.approvalId}
                              approval={approval}
                              runId={runId}
                              send={async (input) => {
                                const version = generation.current;
                                setError('');
                                try {
                                  await command(input);
                                } catch (e) {
                                  if (version === generation.current) notice(e);
                                  throw e;
                                }
                              }}
                            />
                          ))}
                        <div ref={tail} />
                      </div>
                    </div>
                    <>
                      {(error || (listError && !hostError)) && (
                        <p className="form-error" role="alert">
                          {error || listError}
                        </p>
                      )}
                      {warning && (
                        <p className="form-warning" role="status">
                          {warning}
                        </p>
                      )}
                      {!worker &&
                        !viewer &&
                        !hostLoading &&
                        !hostError &&
                        !task?.profile &&
                        prefs.current.missing &&
                        models.length > 0 && (
                          <div className="worker-note" role="alert">
                            {t(
                              'Your saved model is unavailable. Select a model before sending.',
                              '原模型已不可用，请重新选择后再发送。',
                            )}
                            <button className="secondary" onClick={() => prefs.chooseModel(model)}>
                              {t('Use ', '使用 ') + models.find((item) => item.value === model)?.label}
                            </button>
                          </div>
                        )}
                      {task?.profile && !worker && (
                        <div className="worker-note">
                          {modelMissing
                            ? t('Model unavailable. Update task settings.', '模型不可用，请修改任务设置。')
                            : t('Model set in task settings', '模型由任务设置指定')}
                        </div>
                      )}
                      {worker ? (
                        <div className="worker-note">
                          {worker.id} ·{' '}
                          {canSteer
                            ? t('Message this agent', '给此成员发送消息')
                            : t('Read-only history', '只读记录')}{' '}
                          <button className="secondary" onClick={() => switchAgent('main')}>
                            {t('Back to main', '返回主代理')}
                          </button>
                        </div>
                      ) : null}
                      {member &&
                        !viewer &&
                        !hostLoading &&
                        root &&
                        (modeDenied || !member.providers?.length) && (
                          <p className="muted">
                            {modeDenied
                              ? t('This Mode is not assigned.', '未获此 Mode 的使用权限。')
                              : t('No provider assigned.', '尚未分配模型服务。')}{' '}
                            <button
                              className="secondary"
                              onClick={() => {
                                setManageProviders(!modeDenied);
                                setPage('organization');
                              }}
                            >
                              {accountTitle}
                            </button>
                          </p>
                        )}
                      {worker && !canSteer ? null : viewer ? (
                        <p className="muted">{t('Read-only access', '仅可查看')}</p>
                      ) : (
                        <Composer
                          drafts={drafts}
                          draftKey={draftKey}
                          sessionId={worker ? '' : id}
                          recipient={worker?.id}
                          workspaceRoot={root}
                          active={!worker && active}
                          busy={busy}
                          canSubmit={canSubmit}
                          org={!!member}
                          models={models}
                          taskModel={!!task?.profile}
                          model={model}
                          effort={effort}
                          onEffortChange={(value) => prefs.chooseEffort(value)}
                          onModelChange={(value) => prefs.chooseModel(value)}
                          efforts={efforts}
                          suggestion={worker ? undefined : suggestion}
                          images={
                            !!(model ? host.profiles?.find((p) => p.name === model)?.images : host.images)
                          }
                          onSubmit={worker ? steer : submit}
                          onStop={() =>
                            void action(async () => {
                              await command({ type: 'run.cancel', runId, reason: 'Stopped in WebUI' });
                            })
                          }
                        />
                      )}
                    </>
                  </ModeSurface>
                </TaskWorkspace>
              </div>
            </>
          ),
        inspector: panel === 'context' && page === 'workspace' && !taskMode && (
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
                {id && (
                  <section className="inspector-summary">
                    <h3>{t('Current session', '当前会话')}</h3>
                    <p title={currentTitle}>{currentTitle}</p>
                    <small>{taskStatus(progress?.status ?? details?.latestRun?.status ?? 'idle', zh)}</small>
                  </section>
                )}
                <section>
                  <h3>{t('Agent Tree', '协作成员')}</h3>
                  <AgentTree
                    members={team}
                    selected={agentId}
                    onSelect={switchAgent}
                    agents={progress?.liveAgents}
                    status={progress?.status ?? details?.latestRun?.status}
                  />
                </section>
                <MetricsPanel metrics={metrics} />
              </>
            }
          </aside>
        ),
      }}
      footer={
        <>
          {page === 'workspace' && (
            <div className="mode-switch">
              <small>{t('Current mode', '当前 Mode')}</small>
              <ModePicker {...modeControls} />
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
          {page === 'workspace' && !taskMode && (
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
          {page === 'workspace' && !taskMode && id && selectedMode && (
            <span title={selectedMode} className="current-mode">
              {modes.find((m) => m.ref === selectedMode)?.displayName || selectedMode}
            </span>
          )}
          <Menu
            label={t('Workspace menu', '工作区菜单')}
            trigger={<span aria-hidden="true">•••</span>}
            items={[
              ...(page === 'workspace' && !sectionView && id && !viewer
                ? [
                    {
                      label: t('Change this session’s Mode', '切换当前会话的 Mode'),
                      disabled: active || busy || !details || !modes.length || !!hostError,
                      onSelect: () => setEditingMode(true),
                    },
                  ]
                : []),
              { label: t('Quick switch', '快速切换'), onSelect: () => quick(true) },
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
          {switching && (
            <QuickSwitch
              close={() => quick(false)}
              actions={[
                ...[
                  [t('Model services', '模型服务'), 'models'],
                  [t('Modes', 'Mode 区'), 'modes'],
                  [t('Appearance', '外观'), 'general'],
                  [t('Workspace', '工作区'), 'workspace'],
                  [t('Shortcuts', '快捷键'), 'keys'],
                ].map(([title, target]) => ({
                  title: title!,
                  hint: t('Settings', '设置'),
                  run: () => {
                    setSection(target!);
                    setSettingsOpen(true);
                  },
                })),
                ...(root && auth.authenticated
                  ? [
                      { title: t('Resources', '资源中心'), run: () => setResources(true) },
                      ...(taskDesk
                        ? shortcuts.map(([key, title]) => ({
                            title,
                            run: () => {
                              setMenu(false);
                              setDesk(key);
                            },
                          }))
                        : []),
                    ]
                  : []),
                ...(taskEntry ? [{ title: taskEntry.label, run: openTasks }] : []),
                ...sessions.map((s) => ({
                  title: s.title || s.id,
                  hint: s.modeRef ?? t('Session', '会话'),
                  run: () => {
                    setDesk(undefined);
                    if (s.id !== id) select(s.id, s);
                    setPage('workspace');
                    setMenu(false);
                  },
                })),
              ]}
            />
          )}
          {resources && root && auth.authenticated && (
            <ResourceCenter
              mode={selectedMode}
              key={sessionScope}
              root={root}
              scope={scope}
              sessions={sessions}
              current={id}
              host={hostError ? {} : host}
              org={!!member}
              close={() => setResources(false)}
              open={(session) => {
                setResources(false);
                setDesk(undefined);
                select(session.id, session);
                setPage('workspace');
              }}
            />
          )}
          {manualPath && localWorkspaces && (
            <Dialog title={t('Open by path', '通过路径打开')} close={() => showPath(false)}>
              <form
                className="ext-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void addFolder(String(new FormData(e.currentTarget).get('directory')).trim());
                }}
              >
                <label>
                  {t('Local folder', '本机目录')}
                  <input
                    autoFocus
                    name="directory"
                    required
                    placeholder={t('Absolute directory path', '粘贴文件夹路径')}
                  />
                </label>
                {workspaceIssue && <p role="alert">{workspaceIssue}</p>}
                <button className="primary" disabled={busy || openingFolder}>
                  {t('Add workspace', '打开项目')}
                </button>
              </form>
            </Dialog>
          )}
          {editingMode && id && (
            <SessionModeDialog
              key={id}
              controls={modeControls}
              current={selectedMode ?? ''}
              disabled={active || busy}
              close={() => setEditingMode(false)}
              apply={async (ref) => {
                await command({ type: 'session.mode.select', sessionId: id, modeRef: ref });
                if (id === currentSession.current) {
                  ++syncTicket.current;
                  prefs.chooseMode(ref);
                  setChosen((old) => (old ? { ...old, modeRef: ref } : old));
                  try {
                    sessionStorage.removeItem(anchor);
                    sessionStorage.setItem('saturn.last.' + JSON.stringify([identity, root, ref]), id);
                  } catch {
                    /* optional tab memory */
                  }
                  setDetails((current) => ({ ...current, id, modeRef: ref }));
                  void refresh();
                  void syncSession(id, generation.current);
                  setEditingMode(false);
                }
              }}
            />
          )}
          {settingsOpen && (
            <Dialog title={t('Settings', '设置')} close={() => setSettingsOpen(false)}>
              <SettingsFrame
                section={section}
                setSection={setSection}
                brand={<Brand />}
                close={() => setSettingsOpen(false)}
              >
                {section === 'models' ? (
                  <ModelSettings
                    key={scope}
                    prefs={prefs}
                    root={root}
                    member={member}
                    loading={hostLoading}
                    error={hostError}
                    onRetry={() => void refresh()}
                    onAdmin={() => {
                      setSettingsOpen(false);
                      setManageProviders(true);
                      setPage('organization');
                    }}
                  />
                ) : section === 'modes' ? (
                  <ModeManager key={scope} {...modeControls} />
                ) : section === 'keys' ? (
                  <dl className="budget-summary">
                    <dt>{t('Send', '发送')}</dt>
                    <dd>Enter</dd>
                    <dt>{t('New line', '换行')}</dt>
                    <dd>Shift + Enter</dd>
                    <dt>{t('Quick switch', '快速切换')}</dt>
                    <dd>Ctrl / ⌘ + K</dd>
                    <dt>{t('Close overlay', '关闭浮层')}</dt>
                    <dd>Esc</dd>
                    <dt>{t('Next control', '下一个控件')}</dt>
                    <dd>Tab</dd>
                  </dl>
                ) : section === 'general' ? (
                  <>
                    <section>
                      <Appearance theme={theme} toggleTheme={toggleTheme} />
                      <div className="preference-line">
                        <b>{t('Language', '语言')}</b>
                        <SearchSelect
                          label={t('Language', '语言')}
                          value={language}
                          options={[
                            { value: 'zh-CN', label: '简体中文' },
                            { value: 'en', label: 'English' },
                          ]}
                          onChange={(v) => change(v === 'en' ? 'en' : 'zh-CN')}
                        />
                      </div>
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
                          onChange={switchRoot}
                        />
                      </section>
                    )}
                    {!roots?.length && (
                      <p className="muted">{t('No workspace assigned.', '尚未分配工作区。')}</p>
                    )}
                    {member && personal && (
                      <section>
                        <h3>{t('Personal budget', '个人预算')}</h3>
                        <PersonalBudget data={personal} />
                      </section>
                    )}
                  </>
                )}
              </SettingsFrame>
            </Dialog>
          )}
        </>
      }
    />
  );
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

function SessionRail({ compact, label, children }: { compact: boolean; label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return compact ? (
    <div className="session-hub">
      <button className="navigation-item" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor">
          <path d="M3 3h14v11H8l-5 4zM6 7h8M6 10h5" />
        </svg>
        {label}
      </button>
      {open && (
        <Dialog title={label} close={() => setOpen(false)}>
          <div
            className="session-browser sidebar"
            onClick={(e) => {
              if ((e.target as Element).closest('.navigation-item,.start-chat')) setOpen(false);
            }}
          >
            {children}
          </div>
        </Dialog>
      )}
    </div>
  ) : (
    <>{children}</>
  );
}
