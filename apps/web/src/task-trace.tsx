import { useId, useMemo, useRef, useState } from 'react';
import type { HistoryMessage } from './api.js';
import { Tabs } from './controls.js';
import { useLocale } from './locale.js';
import './task-trace.css';

const lanes = ['input', 'model', 'tool'] as const;
type Filter = 'all' | (typeof lanes)[number];
const pageSize = 24;
function lane(message: HistoryMessage): (typeof lanes)[number] {
  if (message.role === 'user') return 'input';
  return message.role === 'tool' ? 'tool' : 'model';
}
function summary(message: HistoryMessage) {
  return [message.toolName, message.toolStatus, message.text || message.toolOutput || message.toolArguments]
    .filter(Boolean)
    .join(' · ')
    .slice(0, 320);
}

export function TaskTrace({ messages, agent }: { messages: HistoryMessage[]; agent: string }) {
  const { t } = useLocale();
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [hover, setHover] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const labels = { input: t('Input', '输入'), model: t('Model', '模型'), tool: t('Tools', '工具') };
  const rows = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return messages
      .map((message, i) => ({ message, ordinal: i + 1, kind: lane(message) }))
      .filter(
        ({ message, kind }) =>
          (filter === 'all' || kind === filter) &&
          (!needle ||
            [
              message.toolName,
              message.toolArguments,
              message.toolOutput,
              message.toolStatus,
              message.text,
              message.position,
              message.id,
            ].some((field) => field?.toLocaleLowerCase().includes(needle))),
      );
  }, [filter, query, messages]);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(offset, pages - 1);
  const shown = rows.slice(page * pageSize, (page + 1) * pageSize);
  function reset(next = 0) {
    setOffset(next);
    setSelected(undefined);
    setHover(undefined);
    if (list.current) list.current.scrollTop = 0;
  }
  function locate(index: number) {
    const row = shown[index];
    if (!row) return;
    setSelected(row.message.id);
    const target = list.current?.querySelectorAll<HTMLButtonElement>('[data-trace-row]')[index];
    target?.focus({ preventScroll: true });
    requestAnimationFrame(() => target?.scrollIntoView({ block: 'nearest' }));
  }
  const search = t('Search trace', '搜索轨迹');
  const heading = t('Execution trace', '执行轨迹');
  return (
    <section className="task-trace" aria-label={heading}>
      <div className="trace-actions">
        <Tabs<Filter>
          label={t('Event type', '事件类型')}
          items={[
            { value: 'all', label: t('All', '全部') },
            ...lanes.map((value) => ({ value, label: labels[value] })),
          ]}
          value={filter}
          onChange={(val) => {
            reset();
            setFilter(val);
          }}
        />
        <div className="trace-search">
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          >
            <circle cx="8" cy="8" r="5.8" />
            <path d="m12 12 5 5" />
          </svg>
          <input
            data-trace-search=""
            type="search"
            aria-label={search}
            placeholder={search}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              reset();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && shown.length) {
                e.preventDefault();
                locate(0);
              }
            }}
          />
        </div>
      </div>
      <div className="trace-info">
        <strong>{agent}</strong>
        <span aria-live="polite">
          {rows.length} / {messages.length} {t('loaded events', '条已加载事件')}
        </span>
        {pages > 1 && (
          <div className="trace-paging">
            <button
              type="button"
              aria-label={t('Previous page', '上一页')}
              disabled={page === 0}
              onClick={() => reset(page - 1)}
            >
              ‹
            </button>
            <span>
              {page + 1} / {pages}
            </span>
            <button
              type="button"
              aria-label={t('Next page', '下一页')}
              disabled={page === pages - 1}
              onClick={() => reset(page + 1)}
            >
              ›
            </button>
          </div>
        )}
      </div>
      {shown.length ? (
        <>
          <div className="trace-plot">
            <div aria-hidden="true">
              {lanes.map((kind) => (
                <span key={kind} data-lane={kind}>
                  {labels[kind]}
                </span>
              ))}
            </div>
            <div className="trace-bars">
              {shown.map(({ message: m, kind, ordinal }, i) => {
                const name = '#' + ordinal + ' · ' + labels[kind] + ' · ' + summary(m);
                return (
                  <button
                    type="button"
                    key={m.id}
                    data-trace-bar={ordinal}
                    data-lane={kind}
                    data-highlight={hover === m.id}
                    aria-label={name}
                    title={name}
                    aria-pressed={selected === m.id}
                    onClick={() => locate(i)}
                    onPointerEnter={() => setHover(m.id)}
                    onPointerLeave={() => setHover(undefined)}
                  >
                    <i />
                  </button>
                );
              })}
            </div>
          </div>
          <small className="trace-axis">
            {t(
              'Event order on this page · equal widths, not elapsed time',
              '本页按事件顺序等宽排列，条宽不代表耗时',
            )}
          </small>
          <div ref={list} className="trace-rows">
            {shown.map(({ message: m, ordinal, kind }, i) => {
              const expanded = selected === m.id;
              const label =
                m.role === 'thinking'
                  ? t('Reasoning', '思考')
                  : m.role === 'assistant'
                    ? t('Assistant', '助手')
                    : kind === 'tool'
                      ? t('Tool', '工具')
                      : labels[kind];
              const detailId = id + '-' + ordinal;
              return (
                <div
                  key={m.id}
                  className="trace-event"
                  data-lane={kind}
                  data-highlight={hover === m.id}
                  onPointerEnter={() => setHover(m.id)}
                  onPointerLeave={() => setHover(undefined)}
                >
                  <button
                    type="button"
                    data-trace-row={ordinal}
                    aria-expanded={expanded}
                    aria-controls={expanded ? detailId : undefined}
                    onClick={() => setSelected(expanded ? undefined : m.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && expanded) {
                        e.preventDefault();
                        setSelected(undefined);
                      } else if (['ArrowUp', 'ArrowDown'].includes(e.key)) {
                        e.preventDefault();
                        locate(i + (e.key === 'ArrowDown' ? 1 : -1));
                      }
                    }}
                  >
                    <small>#{ordinal}</small>
                    <span className="trace-badge">{label}</span>
                    <span className="trace-snippet">{summary(m) || '—'}</span>
                    <svg
                      aria-hidden="true"
                      width="14"
                      height="14"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                    >
                      <path d="m5 3 5 5-5 5" />
                    </svg>
                  </button>
                  {expanded && (
                    <div id={detailId} data-trace-detail="">
                      <small>
                        {t('Message', '消息')} · {m.id}
                        {m.position !== undefined && ' · ' + t('Position', '位置') + ' ' + m.position}
                      </small>
                      {m.toolName && (
                        <strong>
                          {m.toolName}
                          {m.toolStatus && ' · ' + m.toolStatus}
                        </strong>
                      )}
                      {m.toolArguments && (
                        <>
                          <small>{t('Arguments', '参数')}</small>
                          <pre>{m.toolArguments}</pre>
                        </>
                      )}
                      {m.text && m.text !== m.toolOutput && <pre>{m.text}</pre>}
                      {m.toolOutput && (
                        <>
                          <small>{t('Output', '输出')}</small>
                          <pre>{m.toolOutput}</pre>
                        </>
                      )}
                      {m.nextOffset !== undefined && (
                        <small>
                          {t(
                            'Partial message. Open the conversation for more.',
                            '内容未完整加载，可在对话中继续查看。',
                          )}
                        </small>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      ) : (
        <div className="trace-empty">
          {messages.length
            ? t('No matching events', '没有匹配的事件')
            : t('No messages have been recorded for this agent.', '当前代理尚无消息记录。')}
          {!!messages.length && (
            <button
              type="button"
              onClick={() => {
                reset();
                setQuery('');
                setFilter('all');
              }}
            >
              {t('Clear filters', '清除筛选')}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
