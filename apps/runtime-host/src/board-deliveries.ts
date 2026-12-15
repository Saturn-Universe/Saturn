import { RuntimeError, type BoardAction, type JsonValue } from '@saturn-universe/core';
import {
  listDeliveries,
  readDelivery,
  verifyDelivery,
  deliveryChunk,
} from '@saturn-universe/storage/deliverables';

export async function boardDeliveries(
  data: string,
  runId: string,
  session: string | undefined,
  action: Extract<BoardAction, { kind: 'artifacts_list' | 'artifacts_verify' | 'artifacts_export' }>,
  authorized: () => boolean,
  signal?: AbortSignal,
): Promise<JsonValue> {
  const deny = (): never => {
    throw new RuntimeError('REMOTE_FORBIDDEN', 'Delivery unavailable for this Run');
  };
  function check() {
    signal?.throwIfAborted();
    if (!session || !authorized()) deny();
  }
  check();
  const ok = { runId, accepted: true };
  try {
    if (action.kind === 'artifacts_list') {
      const items = [];
      let n = 0;
      for await (const r of listDeliveries(data, undefined, signal, session)) {
        check();
        if (r.runId !== runId || n++ < (action.offset ?? 0)) continue;
        if (items.length === 20) return { ...ok, items, nextOffset: n - 1 };
        items.push({
          id: r.id,
          memberId: r.memberId,
          status: r.status,
          files: r.files.length,
          bytes: r.files.reduce((total, f) => total + f.size, 0),
        });
      }
      check();
      return { ...ok, items };
    }
    const r = await readDelivery(data, action.id, session);
    if (r.runId !== runId || r.sessionId !== session) deny();
    if (action.kind === 'artifacts_verify') {
      await verifyDelivery(data, r.id, undefined, session);
      check();
      return { ...ok, verified: r.id };
    }
    const file = await deliveryChunk(data, r.id, action.index, action.offset, session);
    check();
    return { ...ok, file };
  } catch {
    return deny();
  }
}
