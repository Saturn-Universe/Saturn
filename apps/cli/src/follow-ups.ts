import { sendHostCommand } from './host-command.js';
import type { HostTarget } from './client.js';
import type { HostCommandResults } from '@saturn-universe/protocol';

export type QueueItem = { id: string; text: string };
type Snapshot = HostCommandResults['session.queue'];

// Apply edits against the latest revision. A competing terminal can win the
// claim, but it must never cause us to send the next message in its place.
export function followUps(target: HostTarget, sessionId: string) {
  let snapshot: Snapshot | undefined;
  // Make Tab immediately reversible, even before the host acknowledges the write.
  const adding = new Map<string, QueueItem>();
  let pending = Promise.resolve();
  function run<T>(f: () => Promise<T>) {
    const value = pending.then(f);
    pending = value.then(
      () => {},
      () => {},
    );
    return value;
  }
  function read() {
    return sendHostCommand(target, { type: 'session.queue', sessionId });
  }
  async function change(transform: (items: QueueItem[]) => boolean) {
    snapshot ??= await read();
    for (let i = 0; i < 4; i++) {
      const items: QueueItem[] = [...snapshot.items];
      if (!transform(items)) return false;
      snapshot = await sendHostCommand(target, {
        type: 'session.queue',
        sessionId,
        replace: { revision: snapshot.revision, items },
      });
      if (snapshot.applied) return true;
    }
    throw new Error('队列刚刚在另一终端更新，请重试');
  }
  return {
    refresh: () =>
      run(async () => {
        snapshot = await read();
        return snapshot.items;
      }),
    list: () => {
      const rows = snapshot?.items ?? [];
      return adding.size
        ? [...rows, ...[...adding.values()].filter((a) => !rows.some((r) => r.id === a.id))]
        : rows;
    },
    flush: () => pending,
    add: (item: QueueItem) => {
      adding.set(item.id, item);
      return run(() =>
        change((items) => {
          if (items.some((row) => row.id === item.id)) return false;
          items.push(item);
          return true;
        }),
      ).finally(() => adding.delete(item.id));
    },
    remove: (id: string) =>
      run(() =>
        change((items) => {
          const index = items.findIndex((row) => row.id === id);
          if (index === -1) return false;
          items.splice(index, 1);
          return true;
        }),
      ),
    first: (id: string) =>
      run(() =>
        change((items) => {
          const index = items.findIndex((row) => row.id === id);
          if (index <= 0) return false;
          items.unshift(items.splice(index, 1)[0]!);
          return true;
        }),
      ),
    take: () =>
      run(async () => {
        const head = snapshot?.items[0];
        if (!head) return;
        if (
          await change((items) => {
            if (items[0]?.id !== head.id) return false;
            items.shift();
            return true;
          })
        )
          return head.text;
      }),
  };
}
export type FollowUps = ReturnType<typeof followUps>;
