import { useTiming, timing } from './trace-timing.js';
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

export function TaskTrace({
  root,
  sessionId,
  messages,
  agent,
}: {
  root: string;
  sessionId: string;
  messages: HistoryMessage[];
  agent: string;
}) {
  const { t } = useLocale();
  const [view, setView] = useState<'order' | 'time' | 'turn' | 'calls'>('order');
  const clock = useTiming(root, sessionId, view !== 'order');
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
    const calls = new Map(messages.map((m, i) => [JSON.stringify([m.runId, m.id]), i + 1]));
    const turns = new Map<string, number>();
    return messages
      .map((message, i) => {
        const span = timing(clock.index, message);
        const parent = span.parent ? calls.get(JSON.stringify([message.runId, span.parent])) : undefined;
        const turnKey = span.turn ? JSON.stringify([message.runId, span.turn]) : undefined;
        if (turnKey && !turns.has(turnKey)) turns.set(turnKey, turns.size + 1);
        const turn = turnKey ? turns.get(turnKey) : undefined;
        const elapsed =
          span.start !== undefined && span.end !== undefined && span.start <= span.end
            ? span.end - span.start
            : undefined;
        return { message, ordinal: i + 1, kind: lane(message), span, parent, turn, elapsed };
      })
      .filter((r) => view !== 'calls' || r.message.role !== 'user')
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
  }, [filter, query, messages, clock.index, view]);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(offset, pages - 1);
  const shown = rows.slice(page * pageSize, (page + 1) * pageSize);
  const times = shown.flatMap((r) => (r.elapsed === undefined ? [] : [r.span.start!, r.span.end!]));
  const origin = Math.min(...times),
    range = Math.max(...times) - origin;
  const scaled = view === 'time' && range > 0;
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
        <Tabs
          label={t('Trace scale', '轨迹视图')}
          items={[
            { value: 'order', label: t('Order', '顺序') },
            { value: 'time', label: t('Duration', '时长') },
            { value: 'turn', label: t('Rounds', '轮次') },
            { value: 'calls', label: t('Call tree', '调用层级') },
          ]}
          value={view}
          onChange={(v) => {
            setView(v);
            reset();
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
        {view !== 'order' && (
          <button
            type="button"
            className="secondary"
            disabled={clock.status === 'loading'}
            onClick={clock.next}
          >
            {clock.status === 'loading'
              ? t('Loading…', '读取中…')
              : clock.status === 'more'
                ? t('Load more timing', '加载更多记录')
                : clock.status === 'error'
                  ? t('Timing unavailable · Retry', '时序不可用 · 重试')
                  : t('Refresh', '刷新')}
          </button>
        )}
        <strong>{agent}</strong>
        {filter !== 'all' && (
          <button
            className="secondary"
            onClick={() => {
              reset();
              setFilter('all');
            }}
          >
            {labels[filter]} ×
          </button>
        )}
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
            <div className="trace-lanes">
              {lanes.map((kind) => (
                <button
                  type="button"
                  key={kind}
                  data-lane={kind}
                  aria-pressed={filter === kind}
                  title={t('Filter by type', '按类型筛选')}
                  onClick={() => {
                    reset();
                    setFilter(filter === kind ? 'all' : kind);
                  }}
                >
                  {labels[kind]}
                </button>
              ))}
            </div>
            <div className="trace-bars" data-timed={scaled}>
              {shown.map(({ message: m, kind, ordinal, elapsed, span }, i) => {
                const name =
                  '#' +
                  ordinal +
                  ' · ' +
                  labels[kind] +
                  ' · ' +
                  (elapsed === undefined ? '' : elapsed + ' ms · ') +
                  summary(m);
                return (
                  <button
                    type="button"
                    key={m.id}
                    data-trace-bar={ordinal}
                    hidden={scaled && elapsed === undefined}
                    style={
                      scaled && elapsed !== undefined
                        ? {
                            left: Math.min(99.4, (100 * (span.start! - origin)) / range) + '%',
                            width: (100 * elapsed) / range + '%',
                          }
                        : undefined
                    }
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
            {scaled
              ? t('Page span', '本页跨度') +
                ' ' +
                range +
                ' ms · ' +
                t('Missing durations omitted', '缺失时长的事件仅列在下方')
              : view === 'turn'
                ? t('Rounds in loaded history · — unknown', '已加载记录中的轮次 · — 表示未知')
                : view === 'calls'
                  ? t('↳ Parent message number · — unavailable', '↳ 父消息序号 · — 表示未知')
                  : t(
                      'Event order on this page · equal widths, not elapsed time',
                      '本页按事件顺序等宽排列，条宽不代表耗时',
                    )}
          </small>
          <div ref={list} className="trace-rows">
            {shown.map(({ message: m, ordinal, kind, elapsed, turn, parent, span }, i) => {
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
                    <span className="trace-snippet">
                      {view !== 'order' && (
                        <b className="trace-value">
                          {view === 'time'
                            ? elapsed === undefined
                              ? '—'
                              : elapsed + ' ms'
                            : view === 'turn'
                              ? turn
                                ? 'R' + turn
                                : '—'
                              : kind === 'tool'
                                ? parent
                                  ? '↳ #' + parent
                                  : '↳ —'
                                : '#' + ordinal}
                        </b>
                      )}
                      {summary(m) || '—'}
                    </span>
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
                        {span.turn && ' · ' + t('Turn', '轮次') + ' ' + span.turn}
                        {span.parent && ' · ' + t('Parent', '父消息') + ' ' + span.parent}
                        {elapsed !== undefined && ' · ' + elapsed + ' ms'}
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
