import { useState, useEffect } from 'react';
import Markdown from 'react-markdown';
import { request } from './api.js';
import { useLocale } from './locale.js';

export function Wiki({ root, mode }: { root: string; mode: string }) {
  const { t } = useLocale();
  const [data, set] = useState<{ pages: string[]; library: string; location: string }>();
  const [page, pick] = useState<string>();
  const [text, read] = useState('');
  const [folder, choose] = useState('');
  const [query, search] = useState('');
  const [error, fail] = useState(false);
  const [version, reload] = useState(0);
  useEffect(() => {
    let active = true;
    const body = { kind: 'wiki', workspaceRoot: root, modeRef: mode, page };
    fail(false);
    read('');
    void request<{ text: string; pages: string[]; library: string; location: string }>(
      '/api/local/extensions',
      'POST',
      body,
    ).then(
      (result) => {
        if (active) {
          if (page) read(result.text);
          else set(result);
        }
      },
      () => {
        if (active) fail(true);
      },
    );
    return () => {
      active = false;
    };
  }, [root, mode, page, version]);
  const folders = [...new Set(data?.pages.filter((x) => x.includes('/')).map((x) => x.split('/')[0]!))];
  const rows = data?.pages.filter(
    (item) =>
      (!folder || item.startsWith(folder + '/')) && item.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const labels: Record<string, string> = {
    concepts: t('Concepts', '概念'),
    entities: t('Entities', '实体'),
    conflicts: t('Conflicts', '分歧'),
    decisions: t('Decisions', '决策'),
  };
  return (
    <section className="central-wiki">
      {data && (
        <div className="wiki-source">
          <strong>{data.library}</strong>
          <span>{data.location}</span>
          <small>
            {data.pages.length} {t('pages', '页')}
          </small>
        </div>
      )}
      <div className="resource-tools">
        {page ? (
          <button className="secondary" onClick={() => pick(undefined)}>
            ← {t('All pages', '全部页面')}
          </button>
        ) : (
          <input
            type="search"
            placeholder={t('Find a page', '按标题搜索知识库')}
            aria-label={t('Find a page', '搜索知识库')}
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        )}
        <small>{page || (rows ? t(rows.length + ' results', rows.length + ' 条结果') : '')}</small>
        <button className="secondary" onClick={() => reload((v) => v + 1)}>
          {t('Refresh', '刷新')}
        </button>
      </div>
      {!page && folders.length > 0 && (
        <nav className="wiki-folders">
          {['', ...folders].map((f) => (
            <button key={f} aria-pressed={f === folder} onClick={() => choose(f)}>
              {f ? (labels[f] ?? f) : t('All', '全部')}
            </button>
          ))}
        </nav>
      )}
      {error ? (
        <p role="alert">
          {t(
            'Cannot read this library. Check its location and permissions.',
            '无法读取知识库，请检查目录和权限。',
          )}
        </p>
      ) : page ? (
        <article className="markdown">
          <Markdown skipHtml disallowedElements={['img', 'a']} unwrapDisallowed>
            {text}
          </Markdown>
        </article>
      ) : !rows ? (
        <p>{t('Loading…', '正在读取…')}</p>
      ) : rows.length ? (
        <div className="wiki-entries">
          {rows.map((item) => (
            <button className="resource-row" key={item} onClick={() => pick(item)}>
              <span>{item.split('/').at(-1)?.replace(/\.md$/i, '').replaceAll('_', ' ')}</span>{' '}
              <small>{item.includes('/') ? item.slice(0, item.lastIndexOf('/')) : ''}　›</small>
            </button>
          ))}
        </div>
      ) : (
        <div className="resource-empty">
          <h3>
            {query ? t('No results', '没有匹配的页面') : t('No published pages yet', '目前还没有知识库页面')}
          </h3>
          {!query && (
            <p>
              {t(
                'Publish pages with Knowledge Wiki, then refresh here.',
                '使用 Knowledge Wiki 发布页面后，点击刷新即可查看。',
              )}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
