import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { promisify } from 'node:util';
import { newToken, validToken, writePrivateFile } from './state.js';

const derive = promisify(scrypt);
const sessionMs = 12 * 60 * 60_000;
// A lost IPC response can hide a committed Run. Age only enables review, never automatic release.
const reservationReviewDelayMs = 15 * 60_000;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const temporaryPassword = () => randomBytes(24).toString('base64url');

export class OrgError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export interface Budget {
  dailyTokenLimit: number | null;
  monthlyTokenLimit: number | null;
  dailyCostLimitUsd: number | null;
  monthlyCostLimitUsd: number | null;
  perTaskBudgetCapUsd: number | null;
  budgetPolicy: 'block' | 'alert';
}
export interface MemberPolicy extends Budget {
  allowedModes: string[];
  allowedProviders: string[];
  allowedWorkspaces: string[];
  allowCustomProvider: boolean;
}
export interface Member extends MemberPolicy {
  id: string;
  username: string;
  displayName: string;
  role: 'org_admin' | 'member' | 'viewer';
  status: 'active' | 'disabled';
  mustChangePassword: boolean;
}
export interface Provider {
  id: string;
  revision: string;
  label: string;
  baseURL: string;
  modelId: string;
  protocol: 'openai-responses' | 'openai-chat' | 'anthropic' | 'gemini';
  contextWindow: number;
  maxOutputTokens: number;
  inputPerMillion: number;
  outputPerMillion: number;
  ownerId: string | null;
}
export function sameProviderRoute(left: Provider, right: Provider) {
  return (
    left.baseURL === right.baseURL &&
    left.protocol === right.protocol &&
    left.modelId === right.modelId &&
    left.contextWindow === right.contextWindow &&
    left.maxOutputTokens === right.maxOutputTokens &&
    left.inputPerMillion === right.inputPerMillion &&
    left.outputPerMillion === right.outputPerMillion
  );
}

export const noBudget: Budget = {
  dailyTokenLimit: null,
  monthlyTokenLimit: null,
  dailyCostLimitUsd: null,
  monthlyCostLimitUsd: null,
  perTaskBudgetCapUsd: null,
  budgetPolicy: 'block',
};
export const noAccess: MemberPolicy = {
  ...noBudget,
  allowedModes: [],
  allowedProviders: [],
  allowedWorkspaces: [],
  allowCustomProvider: false,
};
function checkedUsername(value: string) {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value)) throw new OrgError(400, 'INVALID_USERNAME');
  return value.toLowerCase();
}
export function checkedText(value: unknown, max = 128): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value))
    throw new OrgError(400, 'INVALID_INPUT');
  return value.trim();
}
export function budgetInput(input: Record<string, unknown>, current: Budget): Budget {
  const result = { ...current };
  for (const key of [
    'dailyTokenLimit',
    'monthlyTokenLimit',
    'dailyCostLimitUsd',
    'monthlyCostLimitUsd',
    'perTaskBudgetCapUsd',
  ] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (
      value !== null &&
      (typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < 0 ||
        value > 1e12 ||
        (key.endsWith('TokenLimit') && !Number.isSafeInteger(value)))
    )
      throw new OrgError(400, 'INVALID_BUDGET');
    result[key] = value;
  }
  if (input.budgetPolicy !== undefined) {
    if (input.budgetPolicy !== 'block' && input.budgetPolicy !== 'alert')
      throw new OrgError(400, 'INVALID_BUDGET');
    result.budgetPolicy = input.budgetPolicy;
  }
  return result;
}
async function passwordHash(password: string, salt = randomBytes(32).toString('hex')) {
  return salt + ':' + ((await derive(password, salt, 64)) as Buffer).toString('hex');
}
function validPassword(password: unknown): password is string {
  return typeof password === 'string' && password.length > 0 && Buffer.byteLength(password) <= 1024;
}
const memberFields = `id, username, display_name AS displayName, role, status,
  must_change_password AS mustChangePassword, allowed_modes_json, allowed_providers_json,
  allowed_workspaces_json, allow_custom_provider AS allowCustomProvider,
  daily_token_limit AS dailyTokenLimit, monthly_token_limit AS monthlyTokenLimit,
  daily_cost_limit_usd AS dailyCostLimitUsd, monthly_cost_limit_usd AS monthlyCostLimitUsd,
  per_task_budget_cap_usd AS perTaskBudgetCapUsd, budget_policy AS budgetPolicy`;

function memberFrom(row: Record<string, unknown>): Member {
  const { allowed_modes_json, allowed_providers_json, allowed_workspaces_json, ...rest } = row;
  return {
    ...rest,
    mustChangePassword: Boolean(row.mustChangePassword),
    allowCustomProvider: Boolean(row.allowCustomProvider),
    allowedModes: JSON.parse(String(allowed_modes_json)),
    allowedProviders: JSON.parse(String(allowed_providers_json)),
    allowedWorkspaces: JSON.parse(String(allowed_workspaces_json)),
  } as Member;
}

export class OrgStore {
  private constructor(
    private readonly db: DatabaseSync,
    private readonly encryptionKey: Buffer,
  ) {
    db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA recursive_triggers=ON;
      CREATE TABLE IF NOT EXISTS orgs (
        id INTEGER PRIMARY KEY CHECK (id=1), name TEXT NOT NULL, defaults TEXT NOT NULL, budget TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS org_members (
        id TEXT PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs, username TEXT UNIQUE NOT NULL,
        display_name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('org_admin','member','viewer')),
        password_hash TEXT NOT NULL, must_change_password INTEGER NOT NULL, status TEXT NOT NULL,
        allowed_modes_json TEXT NOT NULL, allowed_providers_json TEXT NOT NULL,
        allow_custom_provider INTEGER NOT NULL DEFAULT 0, allowed_workspaces_json TEXT NOT NULL,
        daily_token_limit INTEGER, monthly_token_limit INTEGER, daily_cost_limit_usd REAL,
        monthly_cost_limit_usd REAL, per_task_budget_cap_usd REAL, budget_policy TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS org_sessions (
        digest TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES org_members, expires INTEGER NOT NULL, revoked INTEGER
      );
      CREATE INDEX IF NOT EXISTS org_sessions_member ON org_sessions(member_id);
      CREATE TABLE IF NOT EXISTS org_providers (
        id TEXT PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs, owner_id TEXT REFERENCES org_members,
        config TEXT NOT NULL, secret TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS owned_sessions (
        workspace TEXT NOT NULL, id TEXT NOT NULL, member_id TEXT NOT NULL REFERENCES org_members,
        PRIMARY KEY (workspace, id)
      );
      CREATE TABLE IF NOT EXISTS org_runs (
        dispatch_id TEXT PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT,
        member_id TEXT NOT NULL REFERENCES org_members, admitted INTEGER NOT NULL, settled INTEGER,
        provider_id TEXT NOT NULL, model_id TEXT NOT NULL, mode_ref TEXT NOT NULL,
        tokens INTEGER NOT NULL, cost REAL NOT NULL, input_rate REAL NOT NULL, output_rate REAL NOT NULL, checked INTEGER NOT NULL DEFAULT 0,
        UNIQUE(workspace, run_id)
      );
      CREATE INDEX IF NOT EXISTS org_runs_usage ON org_runs(admitted, member_id);
    `);
    for (const table of ['org_audit_logs', 'org_session_audit']) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ${table} (
          id INTEGER PRIMARY KEY AUTOINCREMENT, memberId TEXT, action TEXT NOT NULL,
          target TEXT, occurredAt TEXT NOT NULL, detail TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ${table}_member ON ${table}(memberId,id);
        CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
          BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
          BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS ${table}_no_replace BEFORE INSERT ON ${table}
          WHEN EXISTS (SELECT 1 FROM ${table} WHERE id=NEW.id)
          BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
      `);
    }
  }

  static async open(home: string, initialize = false) {
    const filename = path.join(home, 'web-org.sqlite');
    const keyFile = path.join(home, 'web-org.key');
    if (initialize) {
      await mkdir(home, { recursive: true, mode: 0o700 });
      await writePrivateFile(keyFile, randomBytes(32)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      await writePrivateFile(filename, '').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
    let key: Buffer;
    try {
      key = await readFile(keyFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new OrgError(409, 'ORG_NOT_INITIALIZED');
      throw error;
    }
    if (key.length !== 32) throw new Error('Invalid organization encryption key');
    const db = new DatabaseSync(filename, { timeout: 2000 });
    try {
      return new OrgStore(db, key);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
    this.encryptionKey.fill(0);
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  organization() {
    const row = this.db.prepare('SELECT name, defaults, budget FROM orgs').get();
    if (!row) throw new OrgError(409, 'ORG_NOT_INITIALIZED');
    return {
      name: String(row.name),
      defaults: JSON.parse(String(row.defaults)) as MemberPolicy,
      budget: JSON.parse(String(row.budget)) as Budget,
    };
  }
  async initialize(name: string, username: string, root: string) {
    name = checkedText(name);
    username = checkedUsername(username);
    const password = temporaryPassword();
    const hash = await passwordHash(password);
    return this.transaction(() => {
      if (this.db.prepare('SELECT id FROM orgs').get()) throw new OrgError(409, 'ORG_ALREADY_INITIALIZED');
      const defaults = { ...noAccess, allowedModes: ['default@1'] };
      this.db
        .prepare('INSERT INTO orgs VALUES (1,?,?,?)')
        .run(name, JSON.stringify(defaults), JSON.stringify(noBudget));
      const id = this.insertMember(username, username, 'org_admin', hash, {
        ...defaults,
        allowedWorkspaces: [root],
      });
      this.audit('admin', id, 'org.init');
      return { username, password };
    });
  }
  private insertMember(
    username: string,
    displayName: string,
    role: Member['role'],
    hash: string,
    policy: MemberPolicy,
  ) {
    const id = randomUUID();
    if (this.db.prepare('SELECT id FROM org_members WHERE username=?').get(username))
      throw new OrgError(409, 'USERNAME_TAKEN');
    this.db
      .prepare(`INSERT INTO org_members VALUES (?,1,?,?,?,?,1,'active',?,?,?,?,?,?,?,?,?,?)`)
      .run(id, username, displayName, role, hash, ...this.policyArgs(policy));
    return id;
  }
  private policyArgs(policy: MemberPolicy): SQLInputValue[] {
    return [
      JSON.stringify(policy.allowedModes),
      JSON.stringify(policy.allowedProviders),
      Number(policy.allowCustomProvider),
      JSON.stringify(policy.allowedWorkspaces),
      policy.dailyTokenLimit,
      policy.monthlyTokenLimit,
      policy.dailyCostLimitUsd,
      policy.monthlyCostLimitUsd,
      policy.perTaskBudgetCapUsd,
      policy.budgetPolicy,
    ];
  }
  member(id: string): Member {
    const row = this.db.prepare('SELECT ' + memberFields + ' FROM org_members WHERE id=?').get(id);
    if (!row) throw new OrgError(404, 'MEMBER_NOT_FOUND');
    return memberFrom(row);
  }
  members() {
    return this.db
      .prepare('SELECT ' + memberFields + ' FROM org_members ORDER BY username')
      .all()
      .map(memberFrom);
  }
  async createMember(actor: string, input: Pick<Member, 'username' | 'displayName' | 'role'> & MemberPolicy) {
    const username = checkedUsername(input.username);
    const password = temporaryPassword();
    const hash = await passwordHash(password);
    return this.transaction(() => {
      this.requireAdmin(actor);
      const id = this.insertMember(username, input.displayName, input.role, hash, input);
      this.audit('admin', actor, 'member.create', id);
      return { member: this.member(id), password };
    });
  }
  private requireAdmin(actor: string) {
    const member = this.member(actor);
    if (member.status !== 'active' || member.mustChangePassword || member.role !== 'org_admin')
      throw new OrgError(403, 'FORBIDDEN');
  }
  updateMember(actor: string, id: string, input: Member) {
    return this.transaction(() => {
      this.requireAdmin(actor);
      const prior = this.member(id);
      if (
        prior.role === 'org_admin' &&
        prior.status === 'active' &&
        (input.role !== 'org_admin' || input.status !== 'active') &&
        !this.db
          .prepare("SELECT id FROM org_members WHERE id<>? AND status='active' AND role='org_admin'")
          .get(id)
      )
        throw new OrgError(409, 'LAST_ORG_ADMIN');
      this.db
        .prepare(
          `UPDATE org_members SET display_name=?,role=?,status=?,allowed_modes_json=?,
        allowed_providers_json=?,allow_custom_provider=?,allowed_workspaces_json=?,daily_token_limit=?,
        monthly_token_limit=?,daily_cost_limit_usd=?,monthly_cost_limit_usd=?,per_task_budget_cap_usd=?,budget_policy=?
        WHERE id=?`,
        )
        .run(input.displayName, input.role, input.status, ...this.policyArgs(input), id);
      if (input.status === 'disabled') this.revoke(id);
      this.audit('admin', actor, input.status === 'disabled' ? 'member.disable' : 'member.update', id);
      return this.member(id);
    });
  }
  async resetPassword(actor: string, id: string) {
    const password = temporaryPassword();
    const hash = await passwordHash(password);
    this.transaction(() => {
      this.requireAdmin(actor);
      this.member(id);
      this.db
        .prepare('UPDATE org_members SET password_hash=?,must_change_password=1 WHERE id=?')
        .run(hash, id);
      this.revoke(id);
      this.audit('admin', actor, 'member.reset_password', id);
    });
    return password;
  }
  private mint(memberId: string) {
    const token = newToken();
    this.db.prepare('DELETE FROM org_sessions WHERE expires<=?').run(Date.now());
    this.db
      .prepare('INSERT INTO org_sessions VALUES (?,?,?,NULL)')
      .run(digest(token), memberId, Date.now() + sessionMs);
    return token;
  }
  async login(username: unknown, password: unknown) {
    const row =
      typeof username === 'string' && username.length <= 64
        ? this.db
            .prepare('SELECT id,status,password_hash FROM org_members WHERE username=?')
            .get(username.toLowerCase())
        : undefined;
    const hash = String(row?.password_hash ?? '0'.repeat(64) + ':' + '0'.repeat(128));
    const derived = await passwordHash(validPassword(password) ? password : '', hash.split(':')[0]);
    return this.transaction(() => {
      const id = row ? String(row.id) : null;
      const current = id
        ? this.db.prepare('SELECT status,password_hash FROM org_members WHERE id=?').get(id)
        : undefined;
      if (
        !(
          id &&
          current?.status === 'active' &&
          current.password_hash === hash &&
          timingSafeEqual(Buffer.from(derived), Buffer.from(hash))
        )
      ) {
        this.audit('admin', id, 'auth.login_failed');
        return;
      }
      const token = this.mint(id);
      this.audit('admin', id, 'auth.login');
      return token;
    });
  }
  async changePassword(token: string, current: unknown, next: unknown) {
    if (!validPassword(current) || !validPassword(next) || next.length < 12 || current === next)
      throw new OrgError(400, 'INVALID_PASSWORD');
    const member = this.session(token);
    if (!member) throw new OrgError(401, 'AUTH_REQUIRED');
    const hash = String(
      this.db.prepare('SELECT password_hash FROM org_members WHERE id=?').get(member.id)?.password_hash,
    );
    const check = await passwordHash(current, hash.split(':')[0]);
    if (!timingSafeEqual(Buffer.from(hash), Buffer.from(check)))
      throw new OrgError(401, 'INVALID_CREDENTIALS');
    const replacement = await passwordHash(next);
    return this.transaction(() => {
      if (!this.session(token)) throw new OrgError(401, 'AUTH_REQUIRED');
      this.db
        .prepare('UPDATE org_members SET password_hash=?,must_change_password=0 WHERE id=?')
        .run(replacement, member.id);
      this.revoke(member.id);
      this.audit('admin', member.id, 'auth.change_password');
      return this.mint(member.id);
    });
  }
  session(token: string) {
    if (!validToken(token)) return;
    const row = this.db
      .prepare(
        `SELECT member_id FROM org_sessions JOIN org_members
      ON org_members.id=member_id WHERE digest=? AND expires>? AND revoked IS NULL AND status='active'`,
      )
      .get(digest(token), Date.now());
    return row ? this.member(String(row.member_id)) : undefined;
  }
  private revoke(memberId: string) {
    this.db
      .prepare('UPDATE org_sessions SET revoked=? WHERE member_id=? AND revoked IS NULL')
      .run(Date.now(), memberId);
  }
  logout(memberId: string) {
    this.transaction(() => {
      this.revoke(memberId);
      this.audit('admin', memberId, 'auth.logout');
    });
  }

  audit(
    track: 'admin' | 'session',
    memberId: string | null,
    action: string,
    target?: string,
    detail: object = {},
  ) {
    const table = track === 'admin' ? 'org_audit_logs' : 'org_session_audit';
    this.db
      .prepare('INSERT INTO ' + table + ' (memberId,action,target,occurredAt,detail) VALUES (?,?,?,?,?)')
      .run(memberId, action, target ?? null, new Date().toISOString(), JSON.stringify(detail));
  }
  auditPage(track: 'admin' | 'session', actor: Member, filters: URLSearchParams) {
    if (track === 'admin' && actor.role !== 'org_admin') throw new OrgError(403, 'FORBIDDEN');
    const table = track === 'admin' ? 'org_audit_logs' : 'org_session_audit';
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    const before = Number(filters.get('before') ?? Number.MAX_SAFE_INTEGER);
    const limit = Number(filters.get('limit') ?? 30);
    if (
      !Number.isSafeInteger(before) ||
      before < 1 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new OrgError(400, 'INVALID_PAGE');
    clauses.push('id<?');
    values.push(before);
    for (const key of ['memberId', 'action', 'target'] as const) {
      const value = key === 'memberId' && actor.role !== 'org_admin' ? actor.id : filters.get(key);
      if (value) {
        clauses.push(key + '=?');
        values.push(value);
      }
    }
    for (const [name, op] of [
      ['from', '>='],
      ['through', '<='],
    ] as const) {
      const raw = filters.get(name);
      if (raw !== null) {
        const time = Date.parse(raw);
        if (!Number.isFinite(time)) throw new OrgError(400, 'INVALID_DATE');
        clauses.push('occurredAt' + op + '?');
        values.push(new Date(time).toISOString());
      }
    }
    const rows = this.db
      .prepare('SELECT * FROM ' + table + ' WHERE ' + clauses.join(' AND ') + ' ORDER BY id DESC LIMIT ?')
      .all(...values, limit + 1);
    const entries = rows.slice(0, limit);
    return {
      entries: entries.map((row) => ({ ...row, detail: JSON.parse(String(row.detail)) })),
      nextBefore: rows.length > limit ? entries.at(-1)?.id : undefined,
    };
  }

  updateOrganization(actor: string, defaults: MemberPolicy, budget: Budget) {
    this.transaction(() => {
      this.requireAdmin(actor);
      this.db
        .prepare('UPDATE orgs SET defaults=?,budget=?')
        .run(JSON.stringify(defaults), JSON.stringify(budget));
      this.audit('admin', actor, 'org.policy_update');
    });
  }
  providers(actor: Member) {
    const providers = this.db
      .prepare('SELECT config FROM org_providers ORDER BY id')
      .all()
      .map((row) => JSON.parse(String(row.config)) as Provider);
    if (actor.role === 'org_admin') return providers;
    const approved = providers.filter(
      (provider) => !provider.ownerId && actor.allowedProviders.includes(provider.id),
    );
    return [
      ...approved,
      ...(actor.role === 'member' && actor.allowCustomProvider
        ? providers.filter(
            (provider) =>
              provider.ownerId === actor.id &&
              approved.some((candidate) => sameProviderRoute(provider, candidate)),
          )
        : []),
    ];
  }
  putProvider(actor: Member, provider: Provider, apiKey: string | undefined) {
    return this.transaction(() => {
      const current = this.db
        .prepare('SELECT owner_id,secret FROM org_providers WHERE id=?')
        .get(provider.id);
      if (
        actor.role !== 'org_admin' &&
        (!actor.allowCustomProvider ||
          actor.role !== 'member' ||
          provider.ownerId !== actor.id ||
          (current && current.owner_id !== actor.id))
      )
        throw new OrgError(403, 'PROVIDER_FORBIDDEN');
      const secret = apiKey !== undefined ? this.encrypt(provider.id, apiKey) : current?.secret;
      if (typeof secret !== 'string') throw new OrgError(400, 'PROVIDER_KEY_REQUIRED');
      this.db
        .prepare(
          `INSERT INTO org_providers VALUES (?,1,?,?,?)
        ON CONFLICT(id) DO UPDATE SET config=excluded.config,secret=excluded.secret`,
        )
        .run(provider.id, provider.ownerId, JSON.stringify(provider), secret);
      this.audit('admin', actor.id, 'provider.update', provider.id);
    });
  }
  deleteProvider(actor: Member, id: string) {
    this.transaction(() => {
      const row = this.db.prepare('SELECT owner_id FROM org_providers WHERE id=?').get(id);
      if (!row) throw new OrgError(404, 'PROVIDER_NOT_FOUND');
      if (
        actor.role !== 'org_admin' &&
        (!actor.allowCustomProvider || actor.role !== 'member' || row.owner_id !== actor.id)
      )
        throw new OrgError(403, 'PROVIDER_FORBIDDEN');
      this.db.prepare('DELETE FROM org_providers WHERE id=?').run(id);
      this.audit('admin', actor.id, 'provider.delete', id);
    });
  }
  credential(id: string) {
    const row = this.db.prepare('SELECT secret FROM org_providers WHERE id=?').get(id);
    if (!row) throw new OrgError(403, 'PROVIDER_FORBIDDEN');
    const [iv, tag, data] = String(row.secret)
      .split('.')
      .map((part) => Buffer.from(part, 'base64'));
    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, iv!);
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(tag!);
    return Buffer.concat([decipher.update(data!), decipher.final()]).toString();
  }
  private encrypt(id: string, value: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    cipher.setAAD(Buffer.from(id));
    const data = Buffer.concat([cipher.update(value), cipher.final()]);
    return [iv, cipher.getAuthTag(), data].map((part) => part.toString('base64')).join('.');
  }

  ownSession(workspace: string, id: string, memberId: string, modeRef: string) {
    this.transaction(() => {
      this.db.prepare('INSERT INTO owned_sessions VALUES (?,?,?)').run(workspace, id, memberId);
      this.audit('session', memberId, 'session.create', id, { modeRef });
    });
  }
  sessions(workspace: string, memberId: string) {
    return this.db
      .prepare('SELECT id FROM owned_sessions WHERE workspace=? AND member_id=?')
      .all(workspace, memberId)
      .map((row) => String(row.id));
  }
  ownsSession(workspace: string, session: string, memberId: string) {
    return Boolean(
      this.db
        .prepare('SELECT id FROM owned_sessions WHERE workspace=? AND id=? AND member_id=?')
        .get(workspace, session, memberId),
    );
  }
  run(workspace: string, runId: string, memberId: string) {
    return this.db
      .prepare('SELECT * FROM org_runs WHERE workspace=? AND run_id=? AND member_id=?')
      .get(workspace, runId, memberId);
  }
  usage(memberId?: string, now = Date.now()) {
    const midnight = new Date(now).toISOString().slice(0, 10);
    const sum = (from: string) => {
      const filter = memberId === undefined ? '' : ' AND member_id=?';
      const row = this.db
        .prepare(
          `SELECT coalesce(sum(tokens),0) AS tokens,coalesce(sum(cost),0) AS cost
        FROM org_runs WHERE (admitted>=? OR settled IS NULL)` + filter,
        )
        .get(Date.parse(from), ...(memberId === undefined ? [] : [memberId]))!;
      return { tokens: Number(row.tokens), cost: Number(row.cost) };
    };
    return { daily: sum(midnight), monthly: sum(midnight.slice(0, 7) + '-01') };
  }
  reserve(
    member: Member,
    workspace: string,
    sessionId: string,
    modeRef: string,
    provider: Provider,
    dispatchId: string,
    requested: number,
  ) {
    return this.transaction(() => {
      const orgBudget = this.organization().budget;
      // Keep prices per million until the final division. Converting to a
      // per-token rate first can round an exact whole-token budget down by one.
      const rate = Math.max(provider.inputPerMillion, provider.outputPerMillion);
      const cap = member.perTaskBudgetCapUsd;
      const tokens =
        cap === null ? requested : Math.min(requested, rate ? Math.floor((cap * 1e6) / rate) : requested);
      if (tokens <= 0 || (cap === 0 && rate > 0)) throw new OrgError(429, 'BUDGET_EXCEEDED');
      let admittedTokens = tokens;
      const warnings: string[] = [];
      for (const [scope, budget, usage] of [
        ['organization', orgBudget, this.usage()],
        ['member', member, this.usage(member.id)],
      ] as const) {
        const remaining = Math.min(
          budget.dailyTokenLimit === null ? Infinity : budget.dailyTokenLimit - usage.daily.tokens,
          budget.monthlyTokenLimit === null ? Infinity : budget.monthlyTokenLimit - usage.monthly.tokens,
          budget.dailyCostLimitUsd === null
            ? Infinity
            : this.costRemaining(budget.dailyCostLimitUsd, usage.daily.cost, rate),
          budget.monthlyCostLimitUsd === null
            ? Infinity
            : this.costRemaining(budget.monthlyCostLimitUsd, usage.monthly.cost, rate),
        );
        if (budget.budgetPolicy === 'block') admittedTokens = Math.min(admittedTokens, Math.floor(remaining));
        else if (remaining < tokens) warnings.push(scope);
      }
      if (admittedTokens <= 0) throw new OrgError(429, 'BUDGET_EXCEEDED');
      this.db
        .prepare(
          'INSERT INTO org_runs (dispatch_id,workspace,session_id,run_id,member_id,admitted,settled,provider_id,model_id,mode_ref,tokens,cost,input_rate,output_rate) VALUES (?,?,?,NULL,?,?,NULL,?,?,?,?,?,?,?)',
        )
        .run(
          dispatchId,
          workspace,
          sessionId,
          member.id,
          Date.now(),
          provider.id,
          provider.modelId,
          modeRef,
          admittedTokens,
          (admittedTokens * rate) / 1e6,
          provider.inputPerMillion,
          provider.outputPerMillion,
        );
      if (warnings.length) this.audit('session', member.id, 'budget.alert', sessionId, { warnings });
      return { tokens: admittedTokens, warnings };
    });
  }
  private costRemaining(limit: number, used: number, rate: number) {
    return used >= limit ? 0 : rate === 0 ? Infinity : (limit * 1e6 - used * 1e6) / rate;
  }
  attachRun(dispatchId: string, runId: string) {
    this.transaction(() => {
      const row = this.db
        .prepare(
          'UPDATE org_runs SET run_id=? WHERE dispatch_id=? AND run_id IS NULL AND settled IS NULL RETURNING *',
        )
        .get(runId, dispatchId);
      if (row)
        this.audit('session', String(row.member_id), 'run.start', runId, {
          sessionId: row.session_id,
          modeRef: row.mode_ref,
          providerId: row.provider_id,
          modelId: row.model_id,
        });
    });
  }
  rejectRun(dispatchId: string) {
    this.db
      .prepare('DELETE FROM org_runs WHERE dispatch_id=? AND run_id IS NULL AND settled IS NULL')
      .run(dispatchId);
  }
  reviewReservations(actor: string, filters: URLSearchParams) {
    this.requireAdmin(actor);
    const before = Number(filters.get('before') ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before) || before < 1) throw new OrgError(400, 'INVALID_PAGE');
    const rows = this.db
      .prepare(
        `SELECT rowid AS id,dispatch_id AS dispatchId,member_id AS memberId,session_id AS sessionId,
                workspace,admitted,provider_id AS providerId,model_id AS modelId,mode_ref AS modeRef,tokens,cost
         FROM org_runs WHERE rowid<? AND run_id IS NULL AND settled IS NULL AND admitted<=?
         ORDER BY rowid DESC LIMIT 51`,
      )
      .all(before, Date.now() - reservationReviewDelayMs);
    const entries = rows.slice(0, 50);
    return { entries, nextBefore: rows.length > 50 ? entries.at(-1)?.id : undefined };
  }
  releaseReservation(actor: string, dispatchId: string, review: Record<string, unknown>) {
    return this.transaction(() => {
      this.requireAdmin(actor);
      if (review.confirmedNoRun !== true) throw new OrgError(400, 'REVIEW_REQUIRED');
      const reason = checkedText(review.reason, 256);
      const row = this.db.prepare('SELECT * FROM org_runs WHERE dispatch_id=?').get(dispatchId);
      if (!row) throw new OrgError(404, 'RESERVATION_NOT_FOUND');
      if (row.run_id !== null) throw new OrgError(409, 'RUN_ALREADY_BOUND');
      // Keep the settled, unbound row as a receipt for retries after a lost response.
      if (row.settled !== null) return { released: true };
      const now = Date.now();
      if (Number(row.admitted) > now - reservationReviewDelayMs)
        throw new OrgError(409, 'RESERVATION_TOO_RECENT');
      this.db
        .prepare('UPDATE org_runs SET settled=?,tokens=0,cost=0 WHERE dispatch_id=?')
        .run(now, dispatchId);
      const detail = { sessionId: row.session_id, tokens: row.tokens, cost: row.cost };
      this.audit('admin', actor, 'budget.release', dispatchId, {
        ...detail,
        memberId: row.member_id,
        reason,
      });
      this.audit('session', String(row.member_id), 'budget.release', dispatchId, detail);
      return { released: true };
    });
  }
  pendingRuns(limit = 64) {
    return this.db
      .prepare(
        'SELECT * FROM org_runs WHERE settled IS NULL AND run_id IS NOT NULL ORDER BY checked,admitted LIMIT ?',
      )
      .all(limit);
  }
  checkedRun(dispatchId: string) {
    this.db.prepare('UPDATE org_runs SET checked=? WHERE dispatch_id=?').run(Date.now(), dispatchId);
  }
  settleRun(dispatchId: string, input: number, output: number, status: string) {
    this.transaction(() => {
      const row = this.db
        .prepare('SELECT * FROM org_runs WHERE dispatch_id=? AND settled IS NULL AND run_id IS NOT NULL')
        .get(dispatchId);
      if (!row) return;
      const tokens = input + output;
      const cost = (input * Number(row.input_rate) + output * Number(row.output_rate)) / 1e6;
      this.db
        .prepare('UPDATE org_runs SET settled=?,tokens=?,cost=? WHERE dispatch_id=?')
        .run(Date.now(), tokens, cost, dispatchId);
      this.audit('session', String(row.member_id), 'run.finish', String(row.run_id), {
        tokens,
        cost,
        status,
      });
    });
  }
}
