import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Mode } from './api.js';
import { Dialog, SearchSelect, Tabs } from './controls.js';
import { useLocale } from './locale.js';
import './modes.css';

export type ModeProps = {
  scope: string;
  modes: Mode[];
  value: string;
  onChange: (ref: string) => void;
  disabled: boolean;
  loading: boolean;
  error: string;
  onRetry: () => void;
  onManage: () => void;
};
type Preferences = {
  favorites: string[];
  recent: string[];
  categories: string[];
  assignments: Record<string, string>;
};
const empty: Preferences = { favorites: [], recent: [], categories: [], assignments: {} };
const storageKey = (scope: string) => 'saturn.modes.v1.' + scope;
const temporary = new Map<string, Preferences>();
function readPreferences(scope: string): Preferences {
  const cached = temporary.get(scope);
  if (cached) return cached;
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey(scope)) ?? 'null');
    if (!raw) return empty;
    const strings = (items: unknown) =>
      Array.isArray(items)
        ? [...new Set(items.filter((v): v is string => typeof v === 'string' && v !== ''))]
        : [];
    const categories = strings(raw.categories);
    return {
      categories,
      favorites: strings(raw.favorites),
      recent: strings(raw.recent).slice(0, 20),
      assignments: Object.fromEntries(
        Object.entries(raw.assignments ?? {}).filter(
          ([, v]) => typeof v === 'string' && categories.includes(v),
        ),
      ) as Record<string, string>,
    };
  } catch {
    return empty;
  }
}

function ModeGlyph() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5" />
    </svg>
  );
}
export function rememberSessionMode(scope: string, ref: string) {
  const prefs = readPreferences(scope);
  const next = { ...prefs, recent: [ref, ...prefs.recent.filter((v) => v !== ref)].slice(0, 20) };
  storePreferences(scope, next);
}
function storePreferences(scope: string, next: Preferences) {
  try {
    localStorage.setItem(storageKey(scope), JSON.stringify(next));
    temporary.delete(scope);
  } catch {
    temporary.set(scope, next);
  }
}
export function ModePicker(props: ModeProps) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const current = props.modes.find((m) => m.ref === props.value);
  const label = current?.displayName || props.value || t('Choose mode', '选择 Mode');
  return (
    <>
      <button
        type="button"
        className="mode-launch"
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <ModeGlyph />
        <span>{label}</span>
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
        >
          <path d="M5 6l3-3 3 3M5 10l3 3 3-3" />
        </svg>
      </button>
      {open &&
        createPortal(
          <Dialog title={t('Choose mode', '切换 Mode')} close={() => setOpen(false)}>
            <ModeList
              key={props.scope}
              {...props}
              quick
              onChange={(ref) => {
                setOpen(false);
                props.onChange(ref);
              }}
              onManage={() => {
                setOpen(false);
                props.onManage();
              }}
            />
          </Dialog>,
          document.body,
        )}
    </>
  );
}
export function ModeManager(props: ModeProps) {
  return <ModeList key={props.scope} {...props} quick={false} />;
}

export function ModeList({
  scope,
  modes,
  value,
  onChange,
  disabled,
  loading,
  error,
  onRetry,
  onManage,
  quick,
  session = false,
}: ModeProps & { quick: boolean; session?: boolean }) {
  const { t } = useLocale();
  const [prefs, setPrefs] = useState(() => readPreferences(scope));
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'stars' | 'recent'>('all');
  const [group, setGroup] = useState('');
  const [editing, setEditing] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [navigating, setNavigating] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const rows = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (quick) search.current?.focus({ preventScroll: true });
  }, [quick]);
  useEffect(() => {
    const update = (event: StorageEvent) => {
      if (event.key === storageKey(scope) || event.key === null) setPrefs(readPreferences(scope));
    };
    window.addEventListener('storage', update);
    return () => window.removeEventListener('storage', update);
  }, [scope]);
  function save(next: Preferences) {
    setPrefs(next);
    storePreferences(scope, next);
  }
  function pick(ref: string) {
    if (disabled || loading || error) return;
    if (!session) save({ ...prefs, recent: [ref, ...prefs.recent.filter((v) => v !== ref)].slice(0, 20) });
    onChange(ref);
  }
  const groups = [
    { value: '', label: t('Uncategorized', '未分类') },
    ...prefs.categories.map((name) => ({ value: name, label: name })),
  ];
  const assigned = (ref: string) =>
    Object.hasOwn(prefs.assignments, ref) ? (prefs.assignments[ref] ?? '') : '';
  const favorites = useMemo(() => new Set(prefs.favorites), [prefs.favorites]);
  const matches = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const ids = new Map(modes.map((item) => [item.ref, item]));
    const source =
      filter === 'recent' ? prefs.recent.map((ref) => ids.get(ref)).filter((m): m is Mode => !!m) : modes;
    return source.filter(
      (m) =>
        (filter !== 'stars' || favorites.has(m.ref)) &&
        (!group || group === ':' + assigned(m.ref)) &&
        (!needle || (m.displayName + ' ' + m.ref).toLocaleLowerCase().includes(needle)),
    );
  }, [modes, prefs, filter, group, favorites, query]);
  const size = quick ? 7 : 10;
  const index = Math.max(0, Math.min(cursor, matches.length - 1));
  const page = Math.floor(index / size);
  const pages = Math.max(1, Math.ceil(matches.length / size));
  const shown = matches.slice(page * size, (page + 1) * size);
  function reset() {
    setCursor(0);
    setNavigating(false);
    if (rows.current) rows.current.scrollTop = 0;
  }
  useEffect(() => {
    const list = rows.current;
    if (!list || !navigating) return;
    const row = list.children[index % size] as HTMLElement | undefined;
    if (!row) return;
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
  }, [index, navigating, size]);
  const hint = t(
    'Switch modes to see their chats. Existing chats stay in their own mode.',
    '切换后只显示该 Mode 的对话，已有对话不会移动。',
  );
  return (
    <div className={'mode-catalog' + (quick ? ' quick-modes' : '')}>
      {!quick && (
        <div className="mode-controls">
          <h3>{t('Installed modes', '已安装的 Mode')}</h3>
          <p className="muted">{hint}</p>
          <button
            type="button"
            className="secondary"
            aria-expanded={editing}
            onClick={() => setEditing(!editing)}
          >
            {editing ? t('Done', '完成') : t('Edit categories', '管理分类')}
          </button>
        </div>
      )}
      {editing && (
        <Categories
          prefs={prefs}
          save={(next) => {
            save(next);
            setGroup('');
            reset();
          }}
        />
      )}
      {!session && quick && <p className="muted">{hint}</p>}
      <div className="mode-find">
        <svg
          aria-hidden="true"
          width="17"
          height="17"
          viewBox="0 0 20 20"
          stroke="currentColor"
          fill="none"
          strokeWidth="1.6"
        >
          <circle cx="8" cy="8" r="5.8" />
          <path d="m12 12 5.5 5.5" />
        </svg>
        <input
          type="search"
          ref={search}
          value={query}
          aria-label={t('Search installed modes', '搜索已安装的 Mode')}
          placeholder={t('Search by name or reference', '搜索名称或 Mode 标识')}
          onChange={(e) => {
            reset();
            setQuery(e.target.value);
          }}
          onBlur={() => setNavigating(false)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape' && query) {
              e.preventDefault();
              e.stopPropagation();
              setQuery('');
              reset();
              return;
            }
            if (!matches.length || error || loading) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              const ref = matches[index]?.ref;
              if (ref) pick(ref);
              return;
            }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              const step = e.key === 'ArrowUp' ? -1 : 1;
              setCursor((matches.length + (navigating ? index + step : step < 0 ? -1 : 0)) % matches.length);
              setNavigating(true);
            }
          }}
        />
      </div>
      <div className="mode-controls">
        <Tabs<'all' | 'stars' | 'recent'>
          label={t('Mode filters', '筛选 Mode')}
          value={filter}
          onChange={(val) => {
            reset();
            setFilter(val);
          }}
          items={[
            { value: 'all', label: t('All', '全部') },
            { value: 'stars', label: t('Favorites', '收藏') },
            { value: 'recent', label: t('Recent', '最近') },
          ]}
        />
        <SearchSelect
          className="mode-filter"
          label={t('Category', '分类')}
          options={[
            { value: '', label: t('All categories', '所有分类') },
            ...groups.map((o) => ({ ...o, value: ':' + o.value })),
          ]}
          value={group}
          onChange={(val) => {
            reset();
            setGroup(val);
          }}
        />
      </div>
      {error ? (
        <div role="alert" className="mode-note">
          {error}{' '}
          <button type="button" className="secondary" onClick={onRetry}>
            {t('Retry', '重试')}
          </button>
        </div>
      ) : loading ? (
        <p className="mode-note" role="status">
          {t('Loading modes…', '正在加载 Mode…')}
        </p>
      ) : !matches.length ? (
        <p className="mode-note" role="status">
          {!modes.length
            ? t('No modes available.', '暂无可用 Mode。')
            : query || group
              ? t('No results. Try another search or category.', '没有匹配项，试试其他关键词或分类。')
              : filter === 'stars'
                ? t('Star a mode to find it here.', '点击 Mode 旁的星标即可收藏。')
                : t('Recently selected modes will appear here.', '选择过的 Mode 会出现在这里。')}
        </p>
      ) : (
        <>
          <div ref={rows} className="mode-rows">
            {shown.map((mode, i) => {
              const selected = value === mode.ref;
              const starred = favorites.has(mode.ref);
              const name = mode.displayName || mode.ref;
              const groupName = assigned(mode.ref);
              const active = navigating && i === index % size;
              return (
                <div className="mode-row" key={mode.ref} data-active={active} data-selected={selected}>
                  <button
                    type="button"
                    className="mode-name"
                    title={name + ' · ' + mode.ref}
                    disabled={disabled}
                    aria-pressed={selected}
                    onClick={() => pick(mode.ref)}
                  >
                    <ModeGlyph />
                    <span>
                      {name}
                      <small>{mode.ref}</small>
                    </span>
                    {quick && groupName && <small className="mode-tag">{groupName}</small>}
                    {quick && selected && (
                      <span className="mode-check" aria-label={t('Selected', '已选')}>
                        ✓
                      </span>
                    )}
                  </button>
                  {!quick && (
                    <SearchSelect
                      label={t('Category', '分类') + ' · ' + name}
                      options={groups}
                      value={groupName}
                      onChange={(category) => {
                        const assignments = { ...prefs.assignments };
                        if (category) assignments[mode.ref] = category;
                        else delete assignments[mode.ref];
                        save({ ...prefs, assignments });
                      }}
                    />
                  )}
                  <button
                    className="mode-star"
                    type="button"
                    aria-pressed={starred}
                    aria-label={t('Favorite', '收藏') + ' · ' + name}
                    onClick={() =>
                      save({
                        ...prefs,
                        favorites: starred
                          ? prefs.favorites.filter((v) => v !== mode.ref)
                          : [...prefs.favorites, mode.ref],
                      })
                    }
                  >
                    <svg
                      aria-hidden="true"
                      width="17"
                      height="17"
                      viewBox="0 0 24 24"
                      fill={starred ? 'currentColor' : 'none'}
                      stroke="currentColor"
                      strokeLinejoin="round"
                      strokeWidth="1.65"
                    >
                      <path d="m12 2 3 6.4 7 1-5 5 .9 7L12 18 5.7 21.4l1.2-7-5-5 7-1z" />
                    </svg>
                  </button>
                  {!quick && (
                    <button
                      type="button"
                      className="mode-pick"
                      disabled={disabled || selected}
                      onClick={() => pick(mode.ref)}
                    >
                      {selected ? t('In use', '使用中') : t('Switch', '切换')}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          <div className="mode-controls mode-pages">
            <small aria-live="polite">
              {navigating
                ? matches[index]?.displayName
                : matches.length.toLocaleString() + ' ' + t('modes', '个 Mode')}
            </small>
            <button
              type="button"
              aria-label={t('Previous page', '上一页')}
              disabled={!page}
              onClick={() => {
                reset();
                setCursor((page - 1) * size);
              }}
            >
              ‹
            </button>
            <span>
              {page + 1} / {pages}
            </span>
            <button
              type="button"
              aria-label={t('Next page', '下一页')}
              disabled={page + 1 >= pages}
              onClick={() => {
                reset();
                setCursor((page + 1) * size);
              }}
            >
              ›
            </button>
          </div>
        </>
      )}
      {session ? null : quick ? (
        <button type="button" className="mode-manage" onClick={onManage}>
          {t('Manage modes', '管理 Mode')} ↗
        </button>
      ) : null}
    </div>
  );
}

function Categories({ prefs, save }: { prefs: Preferences; save: (next: Preferences) => void }) {
  const { t } = useLocale();
  const [editing, setEditing] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  function edit(previous: string) {
    setEditing(previous);
    setName(previous);
    setError('');
    input.current?.focus();
  }
  function replace(previous: string, next: string) {
    const categories = previous
      ? prefs.categories.map((v) => (v === previous ? next : v)).filter(Boolean)
      : [...prefs.categories, next];
    const assignments = Object.fromEntries(
      Object.entries(prefs.assignments)
        .map(([ref, category]) => [ref, category === previous ? next : category])
        .filter(([, category]) => category),
    );
    save({ ...prefs, categories, assignments });
    edit('');
  }
  function submit() {
    const next = name.trim();
    if (
      !next ||
      prefs.categories.some((v) => v !== editing && v.toLocaleLowerCase() === next.toLocaleLowerCase())
    ) {
      setError(t('Enter a unique category name.', '请填写不重复的分类名。'));
      return;
    }
    replace(editing, next);
  }
  return (
    <div className="mode-categories">
      <div className="mode-controls">
        <input
          aria-label={t('Category name', '分类名称')}
          ref={input}
          value={name}
          maxLength={32}
          placeholder={t('Category name', '分类名称')}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <button type="button" className="secondary" onClick={submit}>
          {editing ? t('Save', '保存') : t('Create', '新建分类')}
        </button>
        {editing && (
          <button type="button" onClick={() => edit('')}>
            {t('Cancel', '取消')}
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {prefs.categories.length > 0 && (
        <>
          <div className="mode-group-list">
            {prefs.categories.map((v) => (
              <div className="mode-controls" key={v}>
                <span>{v}</span>
                <button type="button" onClick={() => edit(v)}>
                  {t('Rename', '重命名')}
                </button>
                <button type="button" onClick={() => replace(v, '')}>
                  {t('Delete', '删除')}
                </button>
              </div>
            ))}
          </div>
          <small>
            {t(
              'Deleted categories leave their modes uncategorized.',
              '删除分类后，其中的 Mode 会转为未分类。',
            )}
          </small>
        </>
      )}
    </div>
  );
}
