import { useEffect, useState } from 'react';
import { rpc, type HistoryMessage } from './api.js';
interface RecordItem {
  sessionId: string;
  runId: string | null;
  position: string;
  ts: string;
  kind: string;
  payload: {
    request?: { id: string; turnId: string };
    attempt?: { toolCallId: string };
    call?: { id: string; assistantMessageId: string };
    response?: { requestId: string };
    requestId?: string;
    turnId?: string;
    message?: { id: string; result?: { toolCallId: string } };
  };
}
type Page = { sessionId: string; through: string; nextAfter?: string; records: RecordItem[] };
type Span = { start?: number; end?: number; turn?: string | undefined; parent?: string };
type Index = Map<string, Span>;
const key = (run: string, kind: string, id: string) => JSON.stringify([run, kind, id]);
function add(index: Index, row: RecordItem) {
  const { payload: p, kind, runId: run } = row,
    time = Date.parse(row.ts);
  if (!run || !p || !Number.isFinite(time)) return;
  function put(kind: string, id: string | undefined, data: Span) {
    if (!id || !run) return;
    const k = key(run, kind, id);
    index.set(k, { ...index.get(k), ...data });
  }
  if (kind === 'model.requested' && p.request)
    put('request', p.request.id, { start: time, turn: p.request.turnId });
  if (kind === 'model.responded' || kind === 'model.failed')
    put('request', p.response?.requestId ?? p.requestId, { end: time });
  if (kind === 'tool.call.requested' && p.call)
    put('tool', p.call.id, { turn: p.turnId, parent: p.call.assistantMessageId });
  if (kind === 'tool.call.started') put('tool', p.attempt?.toolCallId, { start: time });
  if (kind === 'tool.call.settled') put('tool', p.message?.result?.toolCallId, { end: time });
  if (kind === 'message.user.added') put('message', p.message?.id, { start: time, end: time });
  if (kind === 'message.assistant.added' && p.requestId)
    put('message', p.message?.id, index.get(key(run, 'request', p.requestId)) ?? { end: time });
}
export function timing(index: Index, m: HistoryMessage): Span {
  const run = m.runId ?? '';
  return (
    index.get(
      m.toolCallId
        ? key(run, 'tool', m.toolCallId)
        : m.requestId || m.role === 'thinking'
          ? key(run, 'request', m.requestId ?? m.id)
          : key(run, 'message', m.id),
    ) ?? {}
  );
}
export function useTiming(root: string, sessionId: string, enabled: boolean) {
  const [revision, refresh] = useState(0);
  const [snapshot, set] = useState<{
    index: Index;
    status: 'idle' | 'loading' | 'more' | 'ready' | 'error';
    after?: string;
    through?: string;
  }>({ index: new Map(), status: 'idle' });
  useEffect(() => {
    if (!enabled || snapshot.status === 'ready') return;
    let live = true;
    const index: Index = new Map(snapshot.index);
    let after = snapshot.after ?? '0',
      through = snapshot.through;
    set({ ...snapshot, status: 'loading' });
    async function read() {
      try {
        for (let i = 0; i < 8 && live; i++) {
          const { result }: { result: Page } = await rpc<Page>(
            { type: 'session.export', sessionId, after, limit: 48, ...(through ? { through } : {}) },
            { workspaceRoot: root },
          );
          if (!live) return;
          if (
            result.sessionId !== sessionId ||
            (through && result.through !== through) ||
            result.nextAfter === after
          )
            throw Error();
          through = result.through;
          for (const r of result.records) if (r.sessionId === sessionId) add(index, r);
          if (!result.nextAfter) {
            set({ index, status: 'ready' });
            return;
          }
          after = result.nextAfter;
        }
        if (live) set({ index, status: 'more', after, ...(through ? { through } : {}) });
      } catch {
        if (live) set({ ...snapshot, status: 'error' });
      }
    }
    void read();
    return () => {
      live = false;
    };
  }, [revision, sessionId, root, enabled]);
  return {
    ...snapshot,
    next: () => {
      if (snapshot.status === 'ready') set({ index: new Map(), status: 'idle' });
      refresh((v) => v + 1);
    },
  };
}
