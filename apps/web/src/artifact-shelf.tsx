import { useState, useEffect, useRef } from 'react';
import { request, RequestError } from './api.js';
import { useLocale } from './locale.js';
import { Dialog } from './controls.js';
import './resources.css';

interface Artifact {
  sessionId: string;
  runId: string;
  position: string;
  part: number;
  author: string;
  name: string;
  mediaType: string;
  byteLength: number;
  ts?: string;
  sha256: string;
  readable: boolean;
  reason?: string;
}
type Page = { items: Artifact[]; nextCursor?: string };
type Scope = { root: string; sessionIds?: string[]; sessionId?: string; runId?: string };
const plain = (item: Artifact) =>
  /^(text\/|application\/(json|xml|yaml|toml)\b)/i.test(item.mediaType) ||
  /\.(txt|md|json|log|csv|toml|yaml)$/i.test(item.name);
function safeName(item: Artifact) {
  const base =
    item.name
      .split(/[\\/]/)
      .pop()
      ?.replace(/[<>:"|?*\p{Cc}\p{Cf}]/gu, '_')
      .trim()
      .slice(0, 145) || 'artifact';
  return /\.(txt|md|json|png|jpeg|jpg|webp|pdf|zip|csv|log|yaml|toml)$/i.test(base)
    ? base
    : base + (plain(item) ? '.txt' : '.bin');
}

export function ArtifactShelf(props: Scope) {
  const key = JSON.stringify([props.root, props.sessionId, props.sessionIds, props.runId]);
  return <Shelf key={key} {...props} />;
}

function Shelf({ root, sessionId, sessionIds, runId }: Scope) {
  const { t } = useLocale();
  const [author, filter] = useState('');
  const [input, setInput] = useState('');
  const [pages, setPages] = useState<string[]>([]);
  const [version, update] = useState(0);
  const [page, setPage] = useState<Page>();
  const [error, fail] = useState(false);
  const [preview, show] = useState<{ name: string; text: string }>();
  const [reading, setReading] = useState<Artifact>();
  const [problem, report] = useState('');
  const ticket = useRef(0);
  const [batch, setBatch] = useState(0);
  const ids = JSON.stringify(sessionIds?.slice(batch * 100, batch * 100 + 100));
  useEffect(() => {
    const id = ++ticket.current;
    setPage(undefined);
    fail(false);
    report('');
    setReading(undefined);
    show(undefined);
    const query = {
      workspaceRoot: root,
      sessionId,
      runId,
      sessionIds: ids ? JSON.parse(ids) : undefined,
      author: author || undefined,
      cursor: pages.at(-1),
      limit: 12,
    };
    void request<Page>('/api/artifacts/list', 'POST', query).then(
      (data) => {
        if (ticket.current === id) setPage(data);
      },
      () => {
        if (ticket.current === id) fail(true);
      },
    );
    return () => {
      ticket.current++;
    };
  }, [root, sessionId, runId, ids, author, pages, version]);
  async function read(item: Artifact, download: boolean) {
    const id = ticket.current;
    setReading(item);
    report('');
    try {
      const { sessionId, runId, position, part } = item;
      const data = await request<{ base64: string }>('/api/artifacts/read', 'POST', {
        workspaceRoot: root,
        sessionId,
        runId,
        position,
        part,
      });
      if (ticket.current !== id) return;
      const bytes = Uint8Array.from(atob(data.base64), (v) => v.charCodeAt(0));
      if (bytes.length !== item.byteLength) throw Error();
      if (!download) {
        const preview = bytes.subarray(0, 65536);
        show({
          name: item.name,
          text:
            new TextDecoder().decode(preview) +
            (preview.length < bytes.length
              ? t('\n… Preview limited to 64 KiB.', '\n… 仅预览前 64 KiB。')
              : ''),
        });
        return;
      }
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = safeName(item);
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      if (ticket.current === id)
        report(
          e instanceof RequestError && e.status === 403
            ? t('Access denied. Refresh to check permissions.', '当前无权访问，请刷新确认权限。')
            : t('File unavailable. Refresh and try again.', '文件不可用，请刷新重试。'),
        );
    } finally {
      if (ticket.current === id) setReading(undefined);
    }
  }
  return (
    <section className="resource-shelf" aria-label={t('Artifact index', '产物索引')}>
      {sessionIds && sessionIds.length > 100 && (
        <div className="resource-tools">
          <button
            className="secondary"
            disabled={!batch}
            onClick={() => {
              setPages([]);
              setBatch(batch - 1);
            }}
          >
            {t('Previous sessions', '上一组会话')}
          </button>
          <span>
            {batch * 100 + 1}–{Math.min(batch * 100 + 100, sessionIds.length)} / {sessionIds.length}
          </span>
          <button
            className="secondary"
            disabled={(batch + 1) * 100 >= sessionIds.length}
            onClick={() => {
              setPages([]);
              setBatch(batch + 1);
            }}
          >
            {t('Next sessions', '下一组会话')}
          </button>
        </div>
      )}
      <form
        className="resource-tools"
        onSubmit={(e) => {
          e.preventDefault();
          filter(input.trim());
          setPages([]);
        }}
      >
        <input
          type="search"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={t('Author ID, e.g. main', '作者 ID，如 main')}
          aria-label={t('Author ID', '作者 ID')}
          maxLength={128}
        />
        <button className="secondary">{t('Filter', '筛选')}</button>
        {author && (
          <button
            className="secondary"
            type="button"
            onClick={() => {
              filter('');
              setInput('');
              setPages([]);
            }}
          >
            {author} ×
          </button>
        )}
        <button
          className="resource-refresh"
          type="button"
          onClick={() => {
            setPages([]);
            update((v) => v + 1);
          }}
        >
          ↻ {t('Refresh files', '刷新文件')}
        </button>
      </form>
      {problem && <p role="alert">{problem}</p>}
      {error ? (
        <p className="resource-empty" role="alert">
          {t('Could not load files. Check access and refresh.', '无法加载文件，请检查访问权限后刷新。')}
        </p>
      ) : !page ? (
        <p role="status">{t('Loading files…', '正在读取产物…')}</p>
      ) : !page.items.length ? (
        <p className="resource-empty">{t('No stored artifacts on this page.', '此页没有已保存的产物。')}</p>
      ) : (
        page.items.map((item) => (
          <div
            className="resource-row"
            key={JSON.stringify([item.sessionId, item.runId, item.position, item.part])}
          >
            <div className="resource-file" aria-hidden="true">
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                stroke="currentColor"
                fill="none"
                strokeWidth="1.5"
              >
                <path d="M5 3h9l5 5v13H5zM14 3v6h5M8 13h8M8 17h6" />
              </svg>
            </div>
            <div className="resource-label">
              <strong>{item.name}</strong>
              <small>
                {item.author}　·　{item.byteLength.toLocaleString()} B　·　{item.mediaType}
              </small>
              <details>
                <summary>{t('Source', '来源')}</summary>
                <small>
                  Session　{item.sessionId}
                  <br />
                  Run　{item.runId}
                  <br />
                  SHA-256　{item.sha256}
                  {item.ts ? ' · ' + item.ts : ''}
                </small>
              </details>
            </div>
            {item.readable ? (
              <div className="resource-tools">
                {plain(item) && (
                  <button className="secondary" disabled={!!reading} onClick={() => void read(item, false)}>
                    {t('Preview', '预览')}
                  </button>
                )}
                <button className="secondary" disabled={!!reading} onClick={() => void read(item, true)}>
                  {t('Download', '下载')} ↓
                </button>
              </div>
            ) : (
              <small>
                {item.reason === 'TOO_LARGE' ? t('Over 4 MiB', '超过 4 MiB') : t('Unavailable', '暂无文件')}
              </small>
            )}
          </div>
        ))
      )}
      {(pages.length > 0 || page?.nextCursor) && (
        <div className="resource-tools">
          <button
            className="secondary"
            disabled={!pages.length}
            onClick={() => setPages((p) => p.slice(0, -1))}
          >
            ← {t('Previous', '上一页')}
          </button>
          <small>{pages.length + 1}</small>
          <button
            className="secondary"
            disabled={!page?.nextCursor}
            onClick={() => {
              if (page?.nextCursor) setPages([...pages, page.nextCursor]);
            }}
          >
            {t('Next', '下一页')} →
          </button>
        </div>
      )}
      {preview && (
        <Dialog title={preview.name} close={() => show(undefined)}>
          <pre className="resource-preview">{preview.text}</pre>
        </Dialog>
      )}
    </section>
  );
}
