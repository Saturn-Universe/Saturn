import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { modeSessions, RequestError, rpc, type Session, type HistoryMessage } from './api.js';
import { Dialog, Menu, SearchSelect, Tabs } from './controls.js';
import { NavigationItem } from './sidebar.js';
import { useLocale } from './locale.js';
import './library.css';

type Folder = 'active' | 'archived' | 'removed';
type LibraryProps = {
  localProjects?: boolean;
  mode: string;
  identity: string;
  root: string;
  roots: readonly string[];
  id: string;
  viewer: boolean;
  canCreate: boolean;
  busy: boolean;
  sessions: readonly Session[];
  onRoot: (root: string) => void;
  onSelect: (session: Session) => void;
  onCreate: () => Promise<string>;
  onUpdate: (id: string, title?: string) => void;
};
type Message = HistoryMessage & { position: string; nextOffset?: number };
type Page = { messages: Message[]; through: string; nextBefore?: string };
const limit = 30;

async function download(session: Session, root: string, alive: () => boolean) {
  const options = root ? { workspaceRoot: root } : {};
  const pages: string[] = [];
  let before: string | undefined;
  let through: string | undefined;
  const seen = new Set<string>();
  do {
    const page: Page = (
      await rpc<Page>({ type: 'session.history', sessionId: session.id, limit: 24, before, through }, options)
    ).result;
    if (!alive()) return;
    through ??= page.through;
    const parts: string[] = [];
    for (const message of page.messages) {
      let text = message.text;
      let offset = message.nextOffset;
      while (offset !== undefined) {
        const chunk: Message = (
          await rpc<Message>(
            { type: 'session.history.message', sessionId: session.id, position: message.position, offset },
            options,
          )
        ).result;
        if (!alive()) return;
        if (chunk.id !== message.id || (chunk.nextOffset !== undefined && chunk.nextOffset <= offset))
          throw new Error('Invalid message continuation');
        text += chunk.text;
        offset = chunk.nextOffset;
      }
      parts.push(
        '## ' +
          message.role +
          (message.toolName ? ' · ' + message.toolName : '') +
          '\n\n' +
          [text, message.toolArguments, message.toolOutput].filter(Boolean).join('\n\n'),
      );
    }
    pages.push(parts.join('\n\n'));
    before = page.nextBefore;
    if (before !== undefined) {
      if (seen.has(before)) throw new Error('Repeated history cursor');
      seen.add(before);
    }
  } while (before !== undefined);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(
    new Blob(['# ' + session.title + '\n\n', pages.reverse().join('\n\n'), '\n'], {
      type: 'text/markdown;charset=utf-8',
    }),
  );
  link.download = (session.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100) || 'Saturn') + '.md';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

function readProjects(key: string) {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(ids)) return new Set(ids.filter((v): v is string => typeof v === 'string'));
  } catch {
    /* Storage can be unavailable in private windows. */
  }
  return new Set<string>();
}

export function Library(props: LibraryProps) {
  const storageKey = 'saturn.project.' + JSON.stringify([props.identity, props.root]);
  return <SessionLibrary key={storageKey} {...props} storageKey={storageKey} />;
}

function SessionLibrary({
  localProjects,
  mode,
  identity,
  root,
  roots,
  id,
  viewer,
  canCreate,
  busy,
  sessions,
  onRoot,
  onSelect,
  onCreate,
  onUpdate,
  storageKey,
}: LibraryProps & { storageKey: string }) {
  const { t } = useLocale();
  const [folder, setFolder] = useState<Folder>('active');
  const [query, setQuery] = useState('');
  const [projectIds, setProjectIds] = useState(() => readProjects(storageKey));
  const [editing, setEditing] = useState<Session>();
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const [page, setPage] = useState(0);
  const [results, setResults] = useState<Session[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const alive = useRef(false);
  const search = query.trim();
  const first = folder === 'active' && !search;
  const options = root ? { workspaceRoot: root } : {};
  const locked = busy || saving;
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (first && page === 0) {
      setLoading(false);
      return;
    }
    let valid = true;
    setLoading(true);
    const timer = setTimeout(
      async () => {
        try {
          const result = await modeSessions(root, mode, page * limit, folder, search);
          if (!valid) return;
          setResults((prev) => (page === 0 ? result : [...prev, ...result]));
          setHasMore(result.length === limit);
        } catch {
          if (valid) setError(t('Could not load sessions', '对话加载失败'));
        } finally {
          if (valid) setLoading(false);
        }
      },
      search && page === 0 ? 180 : 0,
    );
    return () => {
      valid = false;
      clearTimeout(timer);
    };
  }, [first, folder, search, page, retry, root, mode]);

  function reset() {
    setPage(0);
    setResults([]);
    setHasMore(false);
    setError('');
    setRetry((n) => n + 1);
  }
  function group(sessionId: string, project: boolean) {
    const next = new Set(projectIds);
    if (project) next.add(sessionId);
    else next.delete(sessionId);
    setProjectIds(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify([...next]));
    } catch {
      setError(t('Grouping is available only in this window', '分组仅在本窗口生效'));
    }
  }
  async function run(work: () => Promise<void>) {
    if (locked) return;
    setSaving(true);
    setError('');
    try {
      await work();
    } catch (e) {
      if (!alive.current) return;
      if (e instanceof RequestError && e.code === 'STORAGE_UNAVAILABLE') {
        setError(
          t(
            'Could not access session storage. Check disk space and write access, then try again.',
            '无法读写会话库，请检查磁盘空间和写入权限后重试。',
          ),
        );
      } else {
        setError(t('Action failed', '操作失败') + (e instanceof Error ? ' · ' + e.message : ''));
      }
    } finally {
      if (alive.current) setSaving(false);
    }
  }
  function create(project: boolean) {
    void run(async () => {
      const created = await onCreate();
      if (!created) return;
      if (!alive.current) {
        if (project) group(created, true);
        return;
      }
      setFolder('active');
      setQuery('');
      reset();
      group(created, project);
    });
  }
  function update(s: Session, change: { title: string } | { folder: Folder }) {
    void run(async () => {
      await rpc({ type: 'session.update', sessionId: s.id, ...change }, options);
      if (!alive.current) return;
      setEditing(undefined);
      reset();
      onUpdate(s.id, 'title' in change ? change.title : undefined);
    });
  }
  const all = [...(first ? sessions : []), ...results];
  const rows = [...new Map(all.map((s) => [s.id, s])).values()];
  const projectName = root.split(/[\\/]/).filter(Boolean).at(-1) || t('Workspace', '工作区');
  const rename = t('Rename', '重命名');
  const restore = t('Restore', '恢复到对话');
  function row(s: Session) {
    const inProject = projectIds.has(s.id);
    const items: { label: string; disabled: boolean; onSelect: () => void }[] = [
      {
        label: t('Export Markdown', '导出 Markdown'),
        disabled: locked,
        onSelect: () => void run(() => download(s, root, () => alive.current)),
      },
    ];
    if (!viewer) {
      if (folder !== 'removed') {
        items.unshift({
          label: rename,
          disabled: locked,
          onSelect: () => {
            setError('');
            setTitle(s.title);
            setEditing(s);
          },
        });
        items.push({
          label: folder === 'active' ? t('Archive', '归档') : restore,
          disabled: locked,
          onSelect: () => update(s, { folder: folder === 'active' ? 'archived' : 'active' }),
        });
        if (folder === 'active')
          items.push({
            label: localProjects
              ? inProject
                ? t('Unpin', '取消置顶')
                : t('Pin', '置顶')
              : inProject
                ? t('Move to chats', '移到普通对话')
                : t('Move to project', '移到项目'),
            disabled: locked,
            onSelect: () => group(s.id, !inProject),
          });
        items.push({
          label: t('Move to trash', '移到回收站'),
          disabled: locked,
          onSelect: () => update(s, { folder: 'removed' }),
        });
      } else
        items.unshift({ label: restore, disabled: locked, onSelect: () => update(s, { folder: 'active' }) });
    }
    return (
      <div className="library-row" key={s.id}>
        <NavigationItem
          label={s.title || t('Untitled session', '未命名对话')}
          current={id === s.id}
          onSelect={() => onSelect(s)}
        />
        <Menu label={t('Actions for ', '对话操作 · ') + s.title} trigger="…" items={items} />
      </div>
    );
  }
  const empty = t('No sessions', '暂无对话');
  const more = first && page === 0 ? sessions.length >= limit : hasMore;
  return (
    <>
      <div className="library-tools">
        {!viewer && canCreate && (
          <button
            className="start-chat"
            aria-label={t('New session', '新建对话')}
            title={t('New session', '新建对话')}
            disabled={locked}
            onClick={() => create(false)}
          >
            <span aria-hidden="true">＋</span>
            {t('New chat', '新建对话')}
          </button>
        )}

        <div className="library-line library-search">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            aria-hidden="true"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <circle cx="10" cy="10" r="7" />
            <path d="m15 15 6 6" />
          </svg>
          <input
            type="search"
            maxLength={256}
            aria-label={t('Search sessions', '搜索对话')}
            placeholder={t('Search sessions', '搜索对话')}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              reset();
            }}
          />
        </div>
        <Tabs<Folder>
          label={t('Session folder', '对话分类')}
          items={[
            { value: 'active', label: t('Chats', '对话') },
            { value: 'archived', label: t('Archive', '归档') },
            { value: 'removed', label: t('Trash', '回收站') },
          ]}
          value={folder}
          onChange={(value) => {
            setFolder(value);
            reset();
          }}
        />
      </div>
      <nav className="sessions library" aria-label={t('Sessions', '对话')} aria-busy={loading}>
        {first ? (
          <>
            {!localProjects && (
              <>
                <div className="library-label">{t('Projects', '项目')}</div>
                <div className="library-line">
                  {roots.length > 1 ? (
                    <SearchSelect
                      label={t('Project', '项目')}
                      options={roots.map((value) => ({ value, label: value }))}
                      value={root}
                      onChange={onRoot}
                      disabled={locked}
                    />
                  ) : (
                    <span className="library-project" title={root}>
                      <svg
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        aria-hidden="true"
                      >
                        <path d="M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                      </svg>
                      <span>{projectName}</span>
                    </span>
                  )}
                  {!viewer && canCreate && (
                    <button
                      className="icon-button"
                      aria-label={t('New project session', '新建项目对话')}
                      title={t('New project session', '新建项目对话')}
                      disabled={locked}
                      onClick={() => create(true)}
                    >
                      ＋
                    </button>
                  )}
                </div>
              </>
            )}
            {localProjects && rows.some((s) => projectIds.has(s.id)) && (
              <div className="library-label">{t('Pinned', '置顶')}</div>
            )}
            <div className="library-project-items">{rows.filter((s) => projectIds.has(s.id)).map(row)}</div>
            {(!localProjects || rows.some((s) => projectIds.has(s.id))) && (
              <div className="library-label">
                {localProjects ? t('Recent', '最近') : t('General chats', '普通对话')}
              </div>
            )}
            {rows.filter((s) => !projectIds.has(s.id)).map(row)}
          </>
        ) : (
          rows.map(row)
        )}
        {!loading && !error && !rows.length && (
          <p className="muted">{search ? t('No matches', '没有匹配的对话') : empty}</p>
        )}
        {loading ? (
          <p className="muted" role="status">
            {t('Loading…', '正在加载…')}
          </p>
        ) : (
          more &&
          !error && <button onClick={() => setPage((n) => n + 1)}>{t('More sessions', '更多对话')}</button>
        )}
        {error && !editing && (
          <p className="library-error" role="alert">
            {error}
            <button onClick={reset}>{t('Refresh', '刷新')}</button>
          </p>
        )}
      </nav>
      {editing && (
        <Dialog
          title={rename}
          close={() => {
            if (!saving) setEditing(undefined);
          }}
        >
          <form
            className="library-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (title.trim()) update(editing, { title: title.trim() });
            }}
          >
            <label>
              {t('Session title', '对话标题')}
              <input
                required
                autoFocus
                maxLength={256}
                disabled={saving}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            {error && (
              <p role="alert" className="library-error">
                {error}
              </p>
            )}
            {identity === 'local' && editing.runCount > 0 && (
              <div className="resource-tools">
                <small>
                  {t(
                    'Uses the conversation model. Review before saving.',
                    '会调用本次对话的模型，确认后再保存。',
                  )}
                </small>
                <button
                  type="button"
                  className="secondary"
                  disabled={locked}
                  onClick={() =>
                    void run(async () => {
                      const { result } = await rpc<{ answer: string }>(
                        {
                          type: 'session.btw',
                          sessionId: editing.id,
                          question:
                            'Suggest one concise title for this conversation in the user’s language. Return only the title, without quotation marks, formatting, secrets or personal identifiers. Maximum 50 characters.',
                        },
                        options,
                      );
                      const suggestion = result.answer
                        .split('\n')[0]
                        ?.trim()
                        .replace(/^["“]|["”]$/g, '')
                        .slice(0, 80);
                      if (!suggestion) throw Error(t('Empty response', '模型未返回标题'));
                      setTitle(suggestion);
                    })
                  }
                >
                  {saving ? t('Working…', '处理中…') : t('Generate title', '生成标题')}
                </button>
              </div>
            )}
            <button className="primary" disabled={!title.trim() || locked}>
              {t('Save', '保存')}
            </button>
          </form>
        </Dialog>
      )}
    </>
  );
}
