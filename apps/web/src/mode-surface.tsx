import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Mode, HistoryMessage, WorkspaceView } from './api.js';
import { Dialog, SearchSelect, Tabs } from './controls.js';
import { useLocale } from './locale.js';
import './mode-surface.css';

type Options = { compact?: boolean; defaultView?: string };

function readOptions(key: string): Options {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '{}');
    return {
      ...(typeof value?.compact === 'boolean' && { compact: value.compact }),
      ...(typeof value?.defaultView === 'string' && { defaultView: value.defaultView }),
    };
  } catch {
    return {};
  }
}

interface SurfaceProps {
  session: string;
  stickToBottom: { current: boolean };
  mode: Mode | undefined;
  scope: string;
  title: string;
  messages: HistoryMessage[];
  agent: string;
  status: string | undefined;
  pending: number;
  attention: boolean;
  children: ReactNode;
}

// Only shell-owned components receive session data. Declarations carry no commands or URLs.
export function ModeSurface(props: SurfaceProps) {
  const { mode, children } = props;
  const spec = mode?.webWorkspace;
  if (!mode || spec?.version !== 1 || !Array.isArray(spec.views)) return children;
  const views = spec.views.filter(
    (v) =>
      v &&
      typeof v.id === 'string' &&
      typeof v.label === 'string' &&
      ['conversation', 'overview', 'activity'].includes(v.component),
  );
  if (!views.length) return children;
  return (
    <Views
      key={JSON.stringify([props.scope, mode.ref, props.session, props.agent])}
      {...props}
      views={views}
      storageKey={'saturn.views.v1.' + JSON.stringify([props.scope, mode.ref])}
    />
  );
}

function Views({
  views,
  storageKey,
  stickToBottom,
  mode,
  title,
  messages,
  agent,
  status,
  pending,
  attention,
  children,
}: SurfaceProps & { views: WorkspaceView[]; storageKey: string }) {
  const { t } = useLocale();
  const [editing, setEditing] = useState(false);
  const [options, setOptions] = useState(() => readOptions(storageKey));
  const [temporary, setTemporary] = useState(false);
  const [selected, select] = useState<string>();
  function save(next: Options) {
    setOptions(next);
    try {
      if (Object.keys(next).length) localStorage.setItem(storageKey, JSON.stringify(next));
      else localStorage.removeItem(storageKey);
      setTemporary(false);
    } catch {
      setTemporary(true);
    }
  }
  const chat = views.find((v) => v.component === 'conversation') ?? {
    id: views.some((v) => v.id === 'conversation') ? '_conversation' : 'conversation',
    label: t('Conversation', '对话'),
    component: 'conversation' as const,
  };
  const items = (views.includes(chat) ? views : [chat, ...views]).map((v) => ({
    value: v.id,
    label: v.label,
    modeView: v.id,
  }));
  const defaults = mode?.webWorkspace?.settings;
  const compact = options.compact ?? defaults?.compact ?? false;
  const initial =
    views.find((v) => v.id === options.defaultView) ??
    (options.defaultView === chat.id ? chat : views.find((v) => v.id === defaults?.defaultView)) ??
    chat;
  const current =
    views.find((v) => v.id === selected) ?? (selected === chat.id || attention ? chat : initial);
  const conversation = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (current.component !== 'conversation' || !stickToBottom.current) return;
    const thread = conversation.current?.querySelector('.thread');
    if (thread) thread.scrollTop = thread.scrollHeight;
  }, [current.component, stickToBottom]);
  const recent =
    current.component === 'conversation'
      ? []
      : messages.slice(current.component === 'overview' ? -3 : -50).reverse();
  const roles = {
    assistant: t('Assistant', '助手'),
    user: t('You', '你'),
    thinking: t('Reasoning', '推理'),
    tool: t('Tool', '工具'),
  };
  return (
    <section className="mode-surface" data-density={compact ? 'compact' : 'regular'}>
      <div className="view-nav">
        <Tabs items={items} label={t('Mode views', 'Mode 视图')} value={current.id} onChange={select} />
        <button
          className="icon-button"
          data-mode-settings
          aria-label={t('View settings', '视图设置')}
          title={t('View settings', '视图设置')}
          onClick={() => setEditing(true)}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            stroke="currentColor"
            fill="none"
            strokeWidth="1.6"
            aria-hidden="true"
          >
            <path d="M3 7h4m6 0h8M3 17h9m6 0h3" />
            <circle cx="10" cy="7" r="3" />
            <circle cx="15" cy="17" r="3" />
          </svg>
        </button>
      </div>
      {current.component !== 'conversation' && (pending > 0 || attention) && (
        <button className="worker-note" onClick={() => select(chat.id)}>
          {pending
            ? t('Pending approvals', '待审批') + ' · ' + pending
            : t('Return to conversation', '返回对话')}{' '}
          →
        </button>
      )}
      <div
        className="view-chat"
        ref={conversation}
        hidden={current.component !== 'conversation'}
        data-mode-panel="conversation"
        role="tabpanel"
        aria-label={chat.label}
      >
        {children}
      </div>
      {current.component !== 'conversation' && (
        <div
          key={current.id}
          className="view-scroll"
          role="tabpanel"
          tabIndex={0}
          aria-label={current.label}
          data-mode-panel={current.component}
        >
          <div className="view-body">
            <small>
              {mode?.displayName}　/　{current.label}
            </small>
            <h2>{title}</h2>
            {current.component === 'overview' && (
              <dl>
                <div>
                  <dt>{t('Agent', '代理')}</dt>
                  <dd>{agent}</dd>
                </div>
                <div>
                  <dt>{t('Latest run', '最近运行')}</dt>
                  <dd>{status || t('No runs', '尚未运行')}</dd>
                </div>
                <div>
                  <dt>{t('Loaded messages', '已加载消息')}</dt>
                  <dd>{messages.length}</dd>
                </div>
              </dl>
            )}
            <div className="view-heading">
              <h3>{t('Recent activity', '最近活动')}</h3>
              <button onClick={() => select(chat.id)}>{t('Open conversation', '打开对话')} ↗</button>
            </div>
            {!recent.length && (
              <p className="muted">
                {t('Send a message to start the activity log.', '发送第一条消息后，活动记录会显示在这里。')}
              </p>
            )}
            <ol>
              {recent.map((m) => (
                <li key={m.id}>
                  <span>{m.toolName || roles[m.role]}</span>
                  <p>{(m.text || m.toolStatus || m.toolOutput || '—').slice(0, 300)}</p>
                </li>
              ))}
            </ol>
          </div>
        </div>
      )}
      {editing && (
        <Dialog title={t('View settings', '视图设置')} close={() => setEditing(false)}>
          <div className="view-options">
            <p className="muted">
              {mode?.displayName} ·{' '}
              {t(
                'Applies to this Mode in this workspace on this browser.',
                '仅在此浏览器的当前工作区对该 Mode 生效。',
              )}
            </p>
            <div>
              {t('Opening view', '打开时显示')}
              <SearchSelect
                label={t('Opening view', '打开时显示')}
                options={items}
                value={initial.id}
                searchable={false}
                onChange={(defaultView) => {
                  select(defaultView);
                  save({ ...options, defaultView });
                }}
              />
            </div>
            <label>
              {t('Compact spacing', '紧凑间距')}
              <input
                type="checkbox"
                data-mode-compact
                checked={compact}
                onChange={(e) => save({ ...options, compact: e.target.checked })}
              />
            </label>
            {temporary && (
              <p role="status">
                {t(
                  'Browser storage unavailable. Changes are temporary.',
                  '浏览器存储不可用，更改仅临时生效。',
                )}
              </p>
            )}
            <button
              className="secondary"
              data-mode-reset
              onClick={() => {
                save({});
                select(undefined);
              }}
            >
              {t('Restore Mode defaults', '恢复 Mode 默认设置')}
            </button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
