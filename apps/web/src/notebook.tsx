import { useLayoutEffect, useRef, type ReactNode, useImperativeHandle, type Ref, useState } from 'react';
import { Dialog, Tabs } from './controls.js';
import type { Session } from './api.js';
import { useLocale } from './locale.js';
import './notebook.css';
type Note = { id: string; title: string; body: string; tags: string[]; sources: string[] };
function read(key: string): Note[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');
    return Array.isArray(data)
      ? data.filter(
          (n) =>
            n &&
            typeof n.id === 'string' &&
            typeof n.title === 'string' &&
            typeof n.body === 'string' &&
            strings(n.tags) &&
            strings(n.sources),
        )
      : [];
  } catch {
    return [];
  }
}
export type Capture = { add: (title: string, body: string) => void };
type Props = {
  ref: Ref<Capture>;
  scope: string;
  sessions: Session[];
  current: string;
  choose: (id: string) => void;
};
export function Notebook({ ref, scope, sessions, current, choose }: Props) {
  const { t } = useLocale();
  const key = 'saturn.notebook.v1.' + scope;
  const [notes, set] = useState(() => read(key));
  const [draft, edit] = useState<Note>();
  const [query, search] = useState('');
  const [limit, more] = useState(6);
  const [view, change] = useState<'notes' | 'graph'>('notes');
  const [source, find] = useState('');
  const [error, fail] = useState('');
  const [confirm, remove] = useState(false);
  const titles = new Map(sessions.map((s) => [s.id, s.title || s.id]));
  const visible = notes.filter((n) =>
    [n.title, n.body, ...n.tags, ...n.sources.map((id) => titles.get(id) ?? '')]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  function start(note: Note) {
    edit(note);
    remove(false);
    find('');
    fail('');
  }
  useImperativeHandle(ref, () => ({
    add(title, body) {
      start({ id: crypto.randomUUID(), title, body, tags: [], sources: current ? [current] : [] });
    },
  }));
  function save(note: Note) {
    try {
      if (JSON.stringify(read(key)) !== JSON.stringify(notes)) {
        fail(
          t(
            'Notes changed in another window. Copy your edits and reopen Knowledge.',
            '笔记已在其他窗口更改。请复制修改内容并重新打开知识库。',
          ),
        );
        return;
      }
      const next = notes.filter((n) => n.id !== note.id);
      if (!confirm) next.unshift(note);
      localStorage.setItem(key, JSON.stringify(next));
      set(next);
      edit(undefined);
      search('');
      more(6);
    } catch {
      fail(t('Browser storage unavailable or full.', '浏览器存储不可用或空间已满。'));
    }
  }
  function link(id: string) {
    return (
      <button
        type="button"
        key={id}
        className="note-source"
        aria-pressed={id === current}
        disabled={!titles.has(id)}
        onClick={() => choose(id)}
      >
        {titles.get(id) ?? t('Source unavailable or not loaded', '来源不可用或尚未加载')} ↘
      </button>
    );
  }
  return (
    <section className="notebook">
      <div className="resource-tools">
        <Tabs
          label={t('Notebook views', '笔记视图')}
          value={view}
          items={[
            { value: 'notes', label: t('Notes', '笔记') },
            { value: 'graph', label: t('Knowledge graph', '知识图谱') },
          ]}
          onChange={change}
        />
        <button
          className="secondary"
          onClick={() =>
            start({
              id: crypto.randomUUID(),
              title: '',
              body: '',
              tags: [],
              sources: current ? [current] : [],
            })
          }
        >
          ＋ {t('New note', '新建笔记')}
        </button>
      </div>
      <small>
        {t(
          'Personal notes stay in this browser. Select a linked session to view its current evidence below.',
          '个人笔记仅保存在此浏览器。选择关联会话可在下方查看当前证据。',
        )}
      </small>
      {notes.length > 0 && (
        <input
          type="search"
          aria-label={t('Search notes', '搜索笔记')}
          placeholder={t('Search titles, tags or sources', '搜索标题、标签或来源')}
          value={query}
          onChange={(e) => {
            search(e.target.value);
            more(6);
          }}
        />
      )}
      {visible.slice(0, limit).map((n) => {
        const related =
          view === 'notes'
            ? []
            : notes.filter(
                (other) =>
                  other.id !== n.id &&
                  (other.tags.some((tag) => n.tags.includes(tag)) ||
                    other.sources.some((id) => n.sources.includes(id))),
              );
        return view === 'notes' ? (
          <article key={n.id}>
            <div className="resource-tools">
              <strong>{n.title}</strong>
              <button className="resource-refresh" onClick={() => start(n)}>
                {t('Edit note', '编辑笔记')}
              </button>
            </div>
            <p>{n.body}</p>
            <div className="resource-tools">
              {n.tags.map((tag) => (
                <button key={tag} onClick={() => search(tag)}>
                  #{tag}
                </button>
              ))}
              {n.sources.map(link)}
            </div>
          </article>
        ) : (
          <Graph key={n.id}>
            <div>
              {n.sources.map(link)}
              {!n.sources.length && <small>{t('No source', '无来源')}</small>}
            </div>
            <button className="note-node" onClick={() => start(n)}>
              {n.title}
            </button>
            <div>
              {related.slice(0, 6).map((other) => (
                <button key={other.id} className="note-source" onClick={() => start(other)}>
                  {other.title}
                  <small>
                    {[
                      ...other.tags.filter((tag) => n.tags.includes(tag)).map((tag) => '#' + tag),
                      ...other.sources
                        .filter((id) => n.sources.includes(id))
                        .map((id) => titles.get(id) ?? '—'),
                    ].join(' · ')}
                  </small>
                </button>
              ))}
              {!related.length && <small>{t('No shared sources or tags', '无共同来源或标签')}</small>}
              {related.length > 6 && <small>+ {related.length - 6}</small>}
            </div>
          </Graph>
        );
      })}
      {!visible.length && (
        <small>
          {notes.length
            ? t('No matching notes', '没有找到匹配的笔记')
            : t(
                'Connect sessions by adding a note with multiple sources.',
                '为笔记选择多个来源，即可关联不同会话。',
              )}
        </small>
      )}
      {limit < visible.length && (
        <button className="secondary" onClick={() => more(limit + 6)}>
          {t('More notes', '更多笔记')}
        </button>
      )}
      {draft && (
        <Dialog close={() => edit(undefined)} title={t('Personal note', '个人笔记')}>
          <form
            className="note-form"
            onSubmit={(e) => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              const title = String(data.get('title')).trim();
              if (!title && !confirm) {
                fail(t('Enter a title', '请填写标题'));
                return;
              }
              save({
                ...draft,
                title,
                body: String(data.get('body')),
                tags: [
                  ...new Set(
                    String(data.get('tags'))
                      .split(/[,，]/)
                      .map((s) => s.trim())
                      .filter(Boolean),
                  ),
                ],
              });
            }}
          >
            <label>
              {t('Title', '标题')}
              <input name="title" required maxLength={120} defaultValue={draft.title} />
            </label>
            <label>
              {t('Note text', '笔记内容')}
              <textarea
                aria-label={t('Note text', '笔记内容')}
                name="body"
                maxLength={20000}
                rows={5}
                defaultValue={draft.body}
              />
            </label>
            <label>
              {t('Tags, comma separated', '标签，用逗号分隔')}
              <input name="tags" maxLength={256} defaultValue={draft.tags.join(', ')} />
            </label>
            <input
              type="search"
              placeholder={t('Find sessions', '查找会话')}
              aria-label={t('Find sessions', '查找会话')}
              value={source}
              onChange={(e) => find(e.target.value)}
            />
            <div className="note-links">
              {[...new Set([...draft.sources, ...titles.keys()])]
                .filter((id) => (titles.get(id) ?? '').toLowerCase().includes(source.toLowerCase()))
                .map((id) => (
                  <label key={id}>
                    <input
                      type="checkbox"
                      checked={draft.sources.includes(id)}
                      onChange={(e) =>
                        edit({
                          ...draft,
                          sources: e.target.checked
                            ? [...draft.sources, id]
                            : draft.sources.filter((x) => x !== id),
                        })
                      }
                    />
                    {titles.get(id) ?? t('Unavailable', '不可用')}
                  </label>
                ))}
            </div>
            {error && <p role="alert">{error}</p>}
            <div className="resource-tools">
              {notes.some((n) => n.id === draft.id) && (
                <button type="button" className="resource-refresh" onClick={() => remove(!confirm)}>
                  {confirm ? t('Cancel deletion', '取消删除') : t('Delete note', '删除笔记')}
                </button>
              )}
              <button className="secondary">
                {confirm ? t('Confirm deletion', '确认删除') : t('Save note', '保存笔记')}
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </section>
  );
}

function Graph({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [lines, draw] = useState<string[]>([]);
  useLayoutEffect(() => {
    const graph = ref.current!;
    const center = graph.querySelector<HTMLElement>('.note-node')!;
    const nodes = graph.querySelectorAll<HTMLElement>('.note-source');
    function measure() {
      const paths: string[] = [];
      for (const node of nodes) {
        const left = node.offsetLeft < center.offsetLeft;
        const ax = node.offsetLeft + (left ? node.offsetWidth : 0);
        const ay = node.offsetTop + node.offsetHeight / 2;
        const bx = center.offsetLeft + (left ? 0 : center.offsetWidth);
        const by = center.offsetTop + center.offsetHeight / 2;
        if (node.offsetLeft === center.offsetLeft) {
          const right = center.offsetLeft + center.offsetWidth;
          paths.push('M' + right + ' ' + ay + ' H' + (right + 10) + ' V' + by + ' H' + right);
        } else {
          const mid = (ax + bx) / 2;
          paths.push(
            'M' + ax + ' ' + ay + ' C' + mid + ' ' + ay + ' ' + mid + ' ' + by + ' ' + bx + ' ' + by,
          );
        }
      }
      draw(paths);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(graph);
    observer.observe(center);
    nodes.forEach((n) => observer.observe(n));
    measure();
    return () => observer.disconnect();
  }, [children]);
  return (
    <div ref={ref} className="note-graph">
      <svg aria-hidden="true">
        {lines.map((line, i) => (
          <path key={i} d={line} />
        ))}
      </svg>
      {children}
    </div>
  );
}
