import { useCallback, useEffect, useRef, useState } from 'react';
import { request, RequestError } from './api.js';
import { useLocale } from './locale.js';

export type TaskOptions = {
  profile?: string;
  workerProfile?: string;
  effort?: string;
  workerEffort?: string;
  tuning?: Record<string, number | string | boolean>;
  maxTotalTokens?: number;
  maxTurns?: number;
  maxParallelTools?: number;
  maxToolCalls?: number;
  teamMaxConcurrency?: number;
  disabledSkills?: string[];
  disabledMcpServers?: string[];
};
export type Task = TaskOptions & {
  id: string;
  revision?: string;
  name: string;
  kind: 'competition' | 'other';
  deadline: string;
  sessions: string[];
};

export function load(key: string): Task[] {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(raw)
      ? raw.filter(
          (t) =>
            t &&
            typeof t.id === 'string' &&
            typeof t.name === 'string' &&
            typeof t.deadline === 'string' &&
            ['competition', 'other'].includes(t.kind) &&
            Array.isArray(t.sessions) &&
            t.sessions.every((s: unknown) => typeof s === 'string'),
        )
      : [];
  } catch {
    return [];
  }
}

export const taskStorage = (scope: string, mode: string) =>
  'saturn.tasks.v1.' + JSON.stringify([scope, mode]);

export function listTasks(workspaceRoot: string, modeRef: string) {
  return request<{ tasks: Task[] }>('/api/tasks', 'POST', { workspaceRoot, modeRef }).then(
    (reply) => reply.tasks,
  );
}
function persist(workspaceRoot: string, modeRef: string, task: Task) {
  return request<{ task: Task }>('/api/tasks', 'POST', { workspaceRoot, modeRef, task }).then(
    (reply) => reply.task,
  );
}

// Older browser-only groups are create-only imports. Never use a revision from
// local storage to overwrite the server's copy. Keep unmerged data for recovery.
async function migrate(key: string, root: string, mode: string, tasks: Task[]) {
  let initial: string | null;
  try {
    initial = localStorage.getItem(key);
  } catch {
    return false;
  }
  const legacy = load(key);
  if (!legacy.length) return false;
  let incomplete = JSON.parse(initial ?? '[]').length !== legacy.length;
  for (const { id, name, kind, deadline, sessions } of legacy) {
    const existing = tasks.find((task) => task.id === id);
    if (existing) {
      if (
        name !== existing.name ||
        kind !== existing.kind ||
        deadline !== existing.deadline ||
        !sessions.every((s) => existing.sessions.includes(s))
      )
        incomplete = true;
      continue;
    }
    try {
      tasks.push(await persist(root, mode, { id, name, kind, deadline, sessions }));
    } catch {
      incomplete = true;
    }
  }
  if (!incomplete) {
    try {
      if (initial === localStorage.getItem(key)) localStorage.removeItem(key);
    } catch {
      /* Server already has each group. */
    }
  }
  return incomplete;
}

export function useTaskGroups(scope: string, root: string, mode: string | undefined, viewer: boolean) {
  const { t } = useLocale();
  const key = taskStorage(scope, mode ?? '');
  const [snapshot, set] = useState<{ key: string; tasks: Task[]; incomplete: boolean }>();
  const [failed, fail] = useState('');
  const [conflict, setConflict] = useState(false);
  const ticket = useRef(0);
  const activeKey = useRef(key);
  activeKey.current = key;
  const read = useCallback(async () => {
    if (!mode) return;
    const version = ++ticket.current;
    try {
      const tasks = await listTasks(root, mode);
      if (version !== ticket.current) return;
      const incomplete = !viewer && (await migrate(key, root, mode, tasks));
      if (version === ticket.current) {
        set({ key, tasks, incomplete });
        fail('');
        setConflict(false);
      }
    } catch {
      if (version === ticket.current) fail(key);
    }
  }, [mode, key, root, viewer]);
  useEffect(() => {
    void read();
    return () => {
      ticket.current++;
    };
  }, [read]);
  const current = snapshot?.key === key ? snapshot : undefined;
  const ready = !mode || (!!current && failed !== key);
  const warning =
    failed === key
      ? conflict
        ? t(
            'This task changed elsewhere. Reload to review the latest version.',
            '任务已在别处修改，请重新加载后核对。',
          )
        : t('Unable to sync tasks.', '无法同步任务。')
      : current?.incomplete
        ? t(
            'Some browser groups could not be imported. Their local copy was kept.',
            '部分旧分组未能导入，已保留本地副本。',
          )
        : '';
  async function save(task: Task) {
    if (!mode || !current || !ready || viewer) throw new Error('TASK_UNAVAILABLE');
    try {
      const result = await persist(root, mode, task);
      if (activeKey.current !== key) return;
      ticket.current++;
      set((old) =>
        old?.key === key ? { ...old, tasks: [result, ...old.tasks.filter((t) => t.id !== result.id)] } : old,
      );
    } catch (error) {
      if (activeKey.current === key && error instanceof RequestError && error.code === 'TASK_CONFLICT') {
        ticket.current++;
        fail(key);
        setConflict(true);
      }
      throw error;
    }
  }
  return { tasks: current?.tasks ?? [], ready, warning, read, save };
}
export type TaskGroups = ReturnType<typeof useTaskGroups>;
