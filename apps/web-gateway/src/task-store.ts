import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  contextExtensionRefPattern,
  parseHostStatusResult,
  parseSessionSummaryResult,
} from '@saturn-universe/protocol';
import { OrgError } from './org-store.js';
import { exchangeHostCommand } from './ipc.js';
import { writePrivateFile } from './state.js';

interface Task {
  id: string;
  revision?: string;
  name: string;
  kind: 'competition' | 'other';
  deadline: string;
  sessions: string[];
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
}

type Grant = { viewer: boolean; owns: (id: string) => boolean; provider?: (id: string) => boolean };
const id = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9._:-]{1,160}$/.test(s);
const fields = new Set([
  'id',
  'revision',
  'name',
  'kind',
  'deadline',
  'sessions',
  'profile',
  'workerProfile',
  'effort',
  'workerEffort',
  'tuning',
  'maxTotalTokens',
  'maxTurns',
  'maxParallelTools',
  'maxToolCalls',
  'teamMaxConcurrency',
  'disabledSkills',
  'disabledMcpServers',
]);
function validDeadline(value: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value)) return false;
  const date = new Date(value + 'Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 16) === value;
}
function validate(value: unknown): Task {
  const t = value as Task;
  if (
    !t ||
    typeof t !== 'object' ||
    Array.isArray(t) ||
    Object.keys(t).some((k) => !fields.has(k)) ||
    !id(t.id) ||
    (t.revision !== undefined && !id(t.revision)) ||
    typeof t.name !== 'string' ||
    !t.name.trim() ||
    t.name.length > 80 ||
    /[\p{Cc}\p{Cf}]/u.test(t.name) ||
    !['competition', 'other'].includes(t.kind) ||
    typeof t.deadline !== 'string' ||
    (t.deadline !== '' && !validDeadline(t.deadline)) ||
    !Array.isArray(t.sessions) ||
    !t.sessions.length ||
    t.sessions.length > 256 ||
    !t.sessions.every(id) ||
    new Set(t.sessions).size !== t.sessions.length ||
    (t.profile !== undefined &&
      (typeof t.profile !== 'string' || !t.profile.trim() || t.profile.length > 256)) ||
    (t.workerProfile !== undefined &&
      (!t.profile ||
        typeof t.workerProfile !== 'string' ||
        !t.workerProfile.trim() ||
        t.workerProfile.length > 256)) ||
    (t.effort !== undefined && !id(t.effort)) ||
    (t.workerEffort !== undefined && !id(t.workerEffort)) ||
    (t.tuning !== undefined &&
      (!t.tuning ||
        typeof t.tuning !== 'object' ||
        Array.isArray(t.tuning) ||
        Object.keys(t.tuning).length > 64)) ||
    (t.maxTotalTokens !== undefined &&
      (!Number.isSafeInteger(t.maxTotalTokens) || t.maxTotalTokens < 1 || t.maxTotalTokens > 10000000)) ||
    [t.disabledSkills, t.disabledMcpServers].some(
      (v) =>
        v !== undefined &&
        (!Array.isArray(v) ||
          v.length > 64 ||
          v.some((n) => typeof n !== 'string' || !n.trim() || n.length > 128)),
    ) ||
    [t.teamMaxConcurrency, t.maxParallelTools, t.maxToolCalls].some(
      (v, i) => v !== undefined && (!Number.isSafeInteger(v) || v < 1 || v > (i === 2 ? 10000 : 64)),
    ) ||
    (t.maxTurns !== undefined && (!Number.isSafeInteger(t.maxTurns) || t.maxTurns < 1 || t.maxTurns > 10000))
  )
    throw new OrgError(400, 'INVALID_TASK');
  return t;
}

export class TaskStore {
  static async open(filename: string) {
    try {
      await writePrivateFile(filename, '');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const db = new DatabaseSync(filename, { timeout: 2000 });
    try {
      return new TaskStore(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }
  private constructor(private db: DatabaseSync) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS tasks(scope TEXT NOT NULL,id TEXT NOT NULL,document TEXT NOT NULL, PRIMARY KEY(scope,id))',
    );
  }
  close() {
    this.db.close();
  }
  private list(scope: string): Task[] {
    return this.db
      .prepare('SELECT document FROM tasks WHERE scope=? ORDER BY rowid DESC')
      .all(scope)
      .map((r) => JSON.parse(String(r.document)) as Task);
  }
  // This block has no await. The revision and session membership checks must
  // run inside the same transaction, even across gateway restarts.
  private write(scope: string, task: Task) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const all = this.list(scope);
      const old = all.find((t) => t.id === task.id);
      const wanted = new Set(task.sessions);
      if (
        old?.revision !== task.revision ||
        old?.sessions.some((s) => !wanted.has(s)) ||
        all.some((t) => t.id !== task.id && t.sessions.some((s) => wanted.has(s)))
      )
        throw new OrgError(409, 'TASK_CONFLICT');
      if (!old && all.length >= 512) throw new OrgError(409, 'TASK_LIMIT');
      const saved = { ...task, revision: randomUUID() };
      this.db
        .prepare(
          'INSERT INTO tasks VALUES(?,?,?) ON CONFLICT(scope,id) DO UPDATE SET document=excluded.document',
        )
        .run(scope, task.id, JSON.stringify(saved));
      this.db.exec('COMMIT');
      return saved;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  async request(
    root: string,
    identity: string,
    mode: unknown,
    body: Record<string, unknown>,
    signal: AbortSignal,
    authorize: () => Grant,
  ) {
    if (typeof mode !== 'string' || mode.length > 129 || !contextExtensionRefPattern.test(mode))
      throw new OrgError(400, 'INVALID_MODE');
    const scope = JSON.stringify([identity, root, mode]);
    const grant = authorize();
    if (!Object.hasOwn(body, 'task')) {
      return { tasks: this.list(scope).filter((t) => t.sessions.every(grant.owns)) };
    }
    if (grant.viewer) throw new OrgError(403, 'FORBIDDEN');
    const task = validate(body.task);
    const check = () => {
      const access = authorize();
      if (access.viewer) throw new OrgError(403, 'FORBIDDEN');
      if (!task.sessions.every(access.owns)) throw new OrgError(403, 'SESSION_FORBIDDEN');
      if (
        access.provider &&
        (task.workerProfile ||
          task.workerEffort ||
          task.effort ||
          task.tuning ||
          task.maxTurns ||
          task.maxParallelTools ||
          task.maxToolCalls ||
          task.teamMaxConcurrency ||
          task.disabledSkills ||
          task.disabledMcpServers ||
          (task.profile && !access.provider(task.profile)))
      )
        throw new OrgError(403, 'PROVIDER_FORBIDDEN');
    };
    check();
    const status = await exchangeHostCommand(root, { type: 'host.status' }, signal);
    const host = status.ok ? parseHostStatusResult(status.result) : undefined;
    if (!host) throw new OrgError(409, 'HOST_UNAVAILABLE');
    if (
      !host.availableModes.some(
        (m) => m.ref === mode && m.webWorkspace?.views.some((v) => v.component === 'competitions'),
      )
    )
      throw new OrgError(403, 'MODE_FORBIDDEN');
    const fields = host.modeTuning?.[mode];
    for (const [key, value] of Object.entries(task.tuning ?? {})) {
      const field = fields?.find((f) => f.key === key);
      if (
        !field ||
        typeof field.value !== typeof value ||
        (typeof value === 'string' && !['manual_review', 'agent_first'].includes(value)) ||
        (typeof value === 'number' &&
          (key.endsWith('Ratio')
            ? value <= 0 || value > 1
            : !Number.isSafeInteger(value) || value < 1 || value > (field.max ?? 2147483647)))
      )
        throw new OrgError(400, 'INVALID_TASK');
    }
    if (!grant.provider) {
      const profile = task.profile
        ? host.profiles?.find((p) => p.name === task.profile && p.ready !== false)
        : undefined;
      const worker = task.workerProfile
        ? host.profiles?.find((p) => p.name === task.workerProfile && p.ready !== false)
        : profile;
      const efforts = task.profile ? profile?.reasoningEfforts : host.reasoningEfforts;
      if (
        (task.profile && !profile) ||
        (task.workerProfile && !worker) ||
        (task.effort && !efforts?.includes(task.effort)) ||
        (task.workerEffort &&
          !(task.workerProfile ? worker?.reasoningEfforts : efforts)?.includes(task.workerEffort))
      )
        throw new OrgError(400, 'MODEL_UNAVAILABLE');
    }
    const previous = this.list(scope).find((t) => t.id === task.id);
    if (previous?.revision !== task.revision) throw new OrgError(409, 'TASK_CONFLICT');
    const known = new Set(previous?.sessions);
    for (const sessionId of task.sessions) {
      if (known.has(sessionId)) continue;
      const reply = await exchangeHostCommand(root, { type: 'session.query', sessionId }, signal);
      const session = reply.ok ? parseSessionSummaryResult(reply.result, sessionId) : undefined;
      if (!session || (session.modeRef ?? host.activeMode.ref) !== mode)
        throw new OrgError(403, 'SESSION_FORBIDDEN');
    }
    check();
    if (signal.aborted) throw new OrgError(409, 'TASK_INTERRUPTED');
    return { task: this.write(scope, task) };
  }
}
