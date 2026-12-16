import { useEffect, useMemo, useRef, useState } from 'react';
import { rpc, type HistoryMessage } from './api.js';
import { useLocale } from './locale.js';
import './task-evidence.css';

interface Props {
  capture?: (title: string, body: string) => void;
  kind: 'facts' | 'outputs';
  messages: HistoryMessage[];
  sessionId: string;
  runId: string;
  root: string;
  org: boolean;
}
type Source = { id: string; position: string; name: string; agent: string };
type Fact = {
  key: string;
  source: Source;
  id: string;
  summary: string;
  evidence: string;
  confidence: string;
};
type Output = {
  key: string;
  source: Source;
  name: string;
  size?: number | undefined;
  hash?: string | undefined;
};
type Entry = {
  sessionId: string;
  runId: string | null;
  kind: string;
  position: string;
  payload: unknown;
  memberId?: string;
  agentId?: string;
};
type Page = { sessionId: string; through: string; nextAfter?: string; records: Entry[] };
type Row = Record<string, unknown>;
const object = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const string = (value: unknown, max = 1024) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
function json(value: unknown): Row {
  if (typeof value !== 'string' || value.length > 65536) return {};
  try {
    return object(JSON.parse(value));
  } catch {
    return {};
  }
}
function collect() {
  const facts = new Map<string, Fact>();
  const outputs = new Map<string, Output>();
  const calls = new Map<string, { name: string; path: string }>();
  function addFact(source: Source, value: Row) {
    const id = string(value.id, 96),
      summary = string(value.summary || value.statement, 500);
    if (!id || !summary || facts.size >= 300) return;
    const key = JSON.stringify([source.id, id]);
    facts.set(key, {
      key,
      source,
      id,
      summary,
      evidence: string(value.evidence, 2048),
      confidence: string(value.confidence, 40),
    });
  }
  function addOutput(source: Source, value: unknown, bytes?: unknown, hash?: string) {
    const name = string(value);
    if (!name || outputs.size >= 300) return;
    const key = JSON.stringify([source.id, hash ?? name]);
    const size = typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
    outputs.set(key, { key, source, name, size, hash });
  }
  function record(source: Source, data: Row, path: string) {
    if (data.type === 'fact') addFact(source, data);
    if (Array.isArray(data.facts)) for (const item of data.facts.slice(0, 300)) addFact(source, object(item));
    if (source.name === 'write_file' || source.name === 'edit_file')
      addOutput(source, data.path ?? path, data.bytes);
    if (source.name === 'apply_patch' && Array.isArray(data.written))
      for (const file of data.written.slice(0, 300)) addOutput(source, file);
  }
  function ingest(row: Entry) {
    const payload = object(row.payload);
    if (row.kind === 'tool.call.requested') {
      const call = object(payload.call);
      const id = string(call.id, 200);
      if (id)
        calls.set(id, {
          name: string(call.toolName, 200),
          path: string(object(object(call.arguments).value).path),
        });
      return;
    }
    if (row.kind !== 'tool.call.settled') return;
    const result = object(object(payload.message).result);
    const outcome = object(result.outcome);
    const id = string(result.toolCallId, 200),
      call = calls.get(id);
    if (!id || outcome.status !== 'success') return;
    const source = {
      id,
      position: row.position,
      name: call?.name ?? '',
      agent: string(row.memberId ?? row.agentId, 100),
    };
    let data = object(outcome.data);
    for (const part of Array.isArray(outcome.content) ? outcome.content : []) {
      if (part?.type === 'text' && !Object.keys(data).length) data = json(part.text);
      if (part?.type === 'file' || part?.type === 'image') {
        const artifact = object(part.artifact);
        const hash = string(artifact.sha256);
        if (/^[a-f0-9]{64}$/.test(hash) && artifact.artifactId === 'sha256:' + hash)
          addOutput(
            source,
            part.name || part.alt || artifact.mediaType || artifact.artifactId,
            artifact.byteLength,
            hash,
          );
      }
    }
    record(source, data, call?.path ?? '');
  }
  return { facts, outputs, record, ingest };
}

export function TaskEvidence(props: Props) {
  return (
    <EvidencePanel key={JSON.stringify([props.org, props.root, props.sessionId, props.runId])} {...props} />
  );
}

function EvidencePanel({ capture, messages, kind, sessionId, runId, root }: Props) {
  const { t } = useLocale();
  const isFacts = kind === 'facts';
  const [selection, select] = useState('');
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'partial' | 'error'>('idle');
  const [extra, setExtra] = useState<Pick<ReturnType<typeof collect>, 'facts' | 'outputs'>>();
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  const { facts, outputs } = useMemo(() => {
    const snapshot = collect();
    if (sessionId && runId)
      for (const m of messages) {
        if (m.runId !== runId || m.role !== 'tool' || m.toolStatus !== 'success') continue;
        const source = {
          id: m.toolCallId || m.id,
          position: m.position ?? '',
          name: m.toolName ?? '',
          agent: '',
        };
        snapshot.record(
          source,
          'toolData' in m && m.toolData ? object(m.toolData) : json(m.toolOutput ?? m.text),
          string(json(m.toolArguments).path),
        );
      }
    for (const [key, item] of extra?.facts ?? []) snapshot.facts.set(key, item);
    for (const [key, item] of extra?.outputs ?? []) snapshot.outputs.set(key, item);
    return {
      facts: [...snapshot.facts.values()].slice(0, 300),
      outputs: [...snapshot.outputs.values()].slice(0, 300),
    };
  }, [messages, runId, sessionId, extra]);

  async function load() {
    const request = ++generation.current;
    setState('loading');
    const snapshot = collect();
    try {
      let after = '0',
        through: string | undefined,
        remaining = 2 * 1024 * 1024;
      for (let page = 0; page < 16; page++) {
        const { result }: { result: Page } = await rpc<Page>(
          { type: 'session.export', sessionId, after, limit: 32, ...(through ? { through } : {}) },
          { workspaceRoot: root },
        );
        if (generation.current !== request) return;
        if (
          result.sessionId !== sessionId ||
          !Array.isArray(result.records) ||
          result.records.length > 32 ||
          (through && result.through !== through)
        )
          throw Error();
        through = result.through;
        remaining -= new TextEncoder().encode(JSON.stringify(result.records)).byteLength;
        if (remaining < 0) break;
        for (const row of result.records)
          if (row.sessionId === sessionId && row.runId === runId) snapshot.ingest(row);
        if (!result.nextAfter) {
          setExtra({ facts: snapshot.facts, outputs: snapshot.outputs });
          setState('ready');
          return;
        }
        if (BigInt(result.nextAfter) <= BigInt(after)) throw Error();
        after = result.nextAfter;
      }
      setExtra({ facts: snapshot.facts, outputs: snapshot.outputs });
      setState('partial');
    } catch {
      if (generation.current === request) setState('error');
    }
  }
  const fact = facts.find((f) => f.key === selection) ?? facts[0];
  const output = outputs.find((o) => o.key === selection) ?? outputs[0];
  const selected = isFacts ? fact : output;
  const entries = isFacts ? facts : outputs;
  const sourceLabel = (s: Source) => s.name || t('Tool result', '工具结果');
  const confidence = (value: string) =>
    value === 'verified'
      ? t('Verified', '已验证')
      : value === 'inferred'
        ? t('Inferred', '推断')
        : t('Recorded', '已记录');
  return (
    <section className="task-evidence">
      <div className="te-heading">
        <div>
          <h3>
            {isFacts ? t('Fact relationships', '事实关系') : t('Run outputs', '运行产物')}{' '}
            <small>{entries.length}</small>
          </h3>
          <p>
            {isFacts
              ? t('Source → Fact → Evidence', '来源 → 事实 → 证据')
              : t(
                  'File operations and artifact references from this run',
                  '本次运行记录的文件操作与产物引用',
                )}
          </p>
        </div>
        {!!sessionId && !!runId && (
          <button
            type="button"
            className="secondary"
            disabled={state === 'loading'}
            onClick={() => void load()}
          >
            {state === 'loading'
              ? t('Loading…', '正在加载…')
              : state === 'idle'
                ? t('Load event details', '加载事件详情')
                : t('Refresh details', '刷新详情')}
          </button>
        )}
      </div>
      {state === 'error' && (
        <p role="alert">
          {t(
            'Could not read the session events. Showing cached records.',
            '暂时无法读取会话事件，当前显示已加载记录。',
          )}
        </p>
      )}
      {(state === 'partial' || entries.length >= 300) && (
        <p role="status">
          {t(
            'Display limit reached. Only part of the history is shown.',
            '已达到显示上限，仅展示部分历史记录。',
          )}
        </p>
      )}
      {!selected ? (
        <div className="te-empty">
          <svg
            width="44"
            height="44"
            viewBox="0 0 44 44"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            aria-hidden="true"
          >
            {isFacts ? (
              <>
                <circle cx="22" cy="9" r="4" />
                <path d="M22 13V21M10 30V21H34V30" />
                <circle cx="10" cy="34" r="4" />
                <circle cx="34" cy="34" r="4" />
              </>
            ) : (
              <path d="M5 12Q5 9 8 9H18L23 14H36Q39 14 39 17V32Q39 35 36 35H8Q5 35 5 32Z M6 20H38" />
            )}
          </svg>
          <strong>
            {isFacts
              ? t('No structured facts in these records', '已加载记录中暂无结构化事实')
              : t('No recorded outputs here', '已加载记录中暂无产物')}
          </strong>
          <p>
            {!runId
              ? t('Select a run to see its records.', '请选择一次运行查看记录。')
              : t(
                  'Only confirmed tool results for this run are shown.',
                  '仅展示本次运行中成功返回的工具结果。',
                )}
          </p>
        </div>
      ) : (
        <div className="te-layout">
          <div className={isFacts ? 'te-list te-graph' : 'te-list'}>
            {isFacts
              ? facts.map((f) => (
                  <button
                    key={f.key}
                    type="button"
                    className="te-chain"
                    aria-pressed={selected.key === f.key}
                    onClick={() => select(f.key)}
                  >
                    <span className="te-node te-origin">{sourceLabel(f.source)}</span>
                    <span aria-hidden="true" className="te-edge" />
                    <span className="te-node te-center">
                      <b>{f.id}</b>
                      <span>{f.summary}</span>
                    </span>
                    {f.evidence && (
                      <>
                        <span aria-hidden="true" className="te-edge" />
                        <span className="te-node te-proof">{f.evidence}</span>
                      </>
                    )}
                  </button>
                ))
              : outputs.map((o) => (
                  <button
                    type="button"
                    key={o.key}
                    className="te-file"
                    aria-pressed={selected.key === o.key}
                    onClick={() => select(o.key)}
                  >
                    <svg
                      width="20"
                      height="20"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      aria-hidden="true"
                    >
                      <path d="M5 3H14L19 8V21H5Z M14 3V8H19 M8 12H16M8 16H14" />
                    </svg>
                    <span>
                      <strong>{o.name}</strong>
                      <small>{sourceLabel(o.source)}</small>
                    </span>
                    {o.size !== undefined && <small>{o.size.toLocaleString()} B</small>}
                  </button>
                ))}
          </div>
          <aside className="te-detail">
            {isFacts && fact ? (
              <>
                <small>
                  {fact.id} · {confidence(fact.confidence)}
                </small>
                <h4>{fact.summary}</h4>
                {capture && (
                  <button
                    className="secondary"
                    onClick={() =>
                      capture(
                        fact.summary.slice(0, 120),
                        [
                          fact.summary,
                          fact.evidence,
                          'Run ' + runId + ' · ' + fact.id + ' · ' + fact.source.id,
                        ]
                          .filter(Boolean)
                          .join('\n\n'),
                      )
                    }
                  >
                    {t('Create note from fact', '从事实创建笔记')}
                  </button>
                )}
                {fact.evidence && (
                  <>
                    <small>{t('Evidence', '证据')}</small>
                    <p>{fact.evidence}</p>
                  </>
                )}
              </>
            ) : (
              output && (
                <>
                  <small>
                    {output.hash ? t('Artifact reference', '产物引用') : t('Recorded path', '记录路径')}
                  </small>
                  <h4>{output.name}</h4>
                  {output.hash && (
                    <>
                      <small>SHA-256</small>
                      <p>{output.hash}</p>
                    </>
                  )}
                  <p>
                    {t(
                      'Historical record only. The file has not been opened.',
                      '这里只展示历史记录，未打开实际文件。',
                    )}
                  </p>
                </>
              )
            )}
            <small>{t('Source', '来源')}</small>
            <p>
              {sourceLabel(selected.source)} {selected.source.position && ' · #' + selected.source.position}
            </p>
            {selected.source.agent && <p>{selected.source.agent}</p>}
            <small>{t('Record ID', '记录 ID')}</small>
            <code>{selected.source.id}</code>
          </aside>
        </div>
      )}
    </section>
  );
}
