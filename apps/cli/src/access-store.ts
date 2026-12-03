import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { MemberScope } from '@saturn-universe/protocol';
import type { Member } from './remote-http.js';
import { GatewayError } from './remote-policy.js';

const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
type Device = Member & { deviceId: string; revoked: number | null; memberScope: MemberScope };
type AuditEntry = {
  memberId?: string;
  deviceId?: string;
  action: string;
  target?: string;
  commandId?: string;
  result: string;
};

export class AccessStore {
  readonly #db: DatabaseSync;
  constructor(filename: string) {
    this.#db = new DatabaseSync(filename);
    this.#db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS members (
        memberId TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, role TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invites (
        digest TEXT PRIMARY KEY, memberId TEXT NOT NULL REFERENCES members, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        deviceId TEXT PRIMARY KEY, memberId TEXT NOT NULL REFERENCES members,
        digest TEXT UNIQUE NOT NULL, created INTEGER NOT NULL, revoked INTEGER
      );
      CREATE TABLE IF NOT EXISTS member_scopes (
        memberId TEXT PRIMARY KEY REFERENCES members, sessionIds TEXT, agentTargets TEXT
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY, memberId TEXT, deviceId TEXT, action TEXT NOT NULL,
        target TEXT, occurredAt TEXT NOT NULL, commandId TEXT, result TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_member ON audit_log(memberId, id);
      CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_no_replace BEFORE INSERT ON audit_log
        WHEN EXISTS (SELECT 1 FROM audit_log WHERE id=NEW.id)
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
    `);
  }
  private transaction<T>(action: () => T) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
  invite(name: string, role: Member['role'], ttl: number) {
    if (
      !name.trim() ||
      name.length > 128 ||
      /[\x00-\x1f\x7f-\x9f]/.test(name) ||
      !['observer', 'collaborator', 'lead'].includes(role) ||
      !Number.isSafeInteger(ttl) ||
      ttl <= 0 ||
      !Number.isSafeInteger(Date.now() + ttl)
    )
      throw new GatewayError(400, 'INVALID_INVITATION');
    return this.transaction(() => {
      this.#db
        .prepare('INSERT INTO members VALUES (?, ?, ?) ON CONFLICT(name) DO NOTHING')
        .run(randomUUID(), name.trim(), role);
      const member = this.#db.prepare('SELECT memberId, role FROM members WHERE name=?').get(name.trim())!;
      if (member.role !== role) throw new GatewayError(409, 'MEMBER_ROLE_CONFLICT');
      const invite = secret();
      this.#db.prepare('DELETE FROM invites WHERE expires<=?').run(Date.now());
      this.#db
        .prepare('INSERT INTO invites VALUES (?, ?, ?)')
        .run(digest(invite), member.memberId!, Date.now() + ttl);
      this.appendAudit({
        memberId: String(member.memberId),
        action: 'invite.create',
        target: name.trim(),
        result: 'ok',
      });
      return invite;
    });
  }
  exchange(invite: string) {
    return this.transaction(() => {
      const match = this.#db
        .prepare('DELETE FROM invites WHERE digest=? AND expires>? RETURNING memberId')
        .get(digest(invite), Date.now());
      if (!match) throw new GatewayError(401, 'INVALID_INVITATION');
      const deviceId = randomUUID();
      const token = secret();
      this.#db
        .prepare('INSERT INTO devices VALUES (?, ?, ?, ?, NULL)')
        .run(deviceId, match.memberId!, digest(token), Date.now());
      this.appendAudit({
        memberId: String(match.memberId),
        deviceId,
        action: 'invite.exchange',
        target: deviceId,
        result: 'ok',
      });
      return { deviceId, token };
    });
  }
  authenticate(token: string): (Member & { deviceId: string }) | undefined {
    const record = this.identify(token);
    if (!record || record.revoked !== null) return undefined;
    const { memberId, name, role, deviceId } = record;
    return { memberId, name, role, deviceId };
  }
  identify(token: string): Device | undefined {
    const row = this.#db
      .prepare(
        `SELECT m.memberId, m.name, m.role, d.deviceId, d.revoked, s.sessionIds, s.agentTargets
         FROM devices d JOIN members m USING(memberId) LEFT JOIN member_scopes s USING(memberId)
         WHERE d.digest=?`,
      )
      .get(digest(token)) as unknown as
      | (Omit<Device, 'memberScope'> & { sessionIds: string | null; agentTargets: string | null })
      | undefined;
    if (!row) return undefined;
    const { sessionIds, agentTargets, ...device } = row;
    return { ...device, memberScope: this.decodeScope(sessionIds, agentTargets) };
  }
  private decodeScope(sessionIds: string | null, agentTargets: string | null): MemberScope {
    return {
      ...(sessionIds === null ? {} : { sessionIds: JSON.parse(sessionIds) as string[] }),
      ...(agentTargets === null ? {} : { agentTargets: JSON.parse(agentTargets) as string[] }),
    };
  }
  changeScope(
    name: string,
    action: 'grant' | 'revoke-scope',
    changes: {
      sessionIds?: readonly string[] | null;
      agentTargets?: readonly string[] | null;
    },
  ) {
    return this.transaction(() => {
      const row = this.#db
        .prepare(
          'SELECT m.memberId, m.role, s.sessionIds, s.agentTargets FROM members m LEFT JOIN member_scopes s USING(memberId) WHERE name=?',
        )
        .get(name);
      if (!row) throw new GatewayError(404, 'MEMBER_NOT_FOUND');
      if (changes.agentTargets !== undefined && row.role !== 'collaborator')
        throw new GatewayError(400, 'INVALID_SCOPE_ROLE');
      const before = this.decodeScope(row.sessionIds as string | null, row.agentTargets as string | null);
      const update = (
        existing: readonly string[] | undefined,
        requested: readonly string[] | null | undefined,
      ) => {
        if (requested === undefined) return existing;
        if (requested === null) return undefined;
        if (
          requested.some((value) => !value.trim() || value.length > 200 || /[\x00-\x1f\x7f-\x9f]/.test(value))
        )
          throw new GatewayError(400, 'INVALID_SCOPE');
        if (action === 'revoke-scope') {
          if (!existing) throw new GatewayError(400, 'SCOPE_UNRESTRICTED');
          return existing.filter((value) => !requested.includes(value));
        }
        const next = [...new Set([...(existing ?? []), ...requested])];
        if (next.length > 256) throw new GatewayError(400, 'INVALID_SCOPE');
        return next;
      };
      const sessionIds = update(before.sessionIds, changes.sessionIds);
      const agentTargets = update(before.agentTargets, changes.agentTargets);
      this.#db
        .prepare(
          `INSERT INTO member_scopes VALUES (?, ?, ?)
         ON CONFLICT(memberId) DO UPDATE SET sessionIds=excluded.sessionIds, agentTargets=excluded.agentTargets`,
        )
        .run(
          row.memberId!,
          sessionIds ? JSON.stringify(sessionIds) : null,
          agentTargets ? JSON.stringify(agentTargets) : null,
        );
      this.appendAudit({
        memberId: String(row.memberId),
        action: 'scope.' + action,
        target: JSON.stringify(changes),
        result: 'ok',
      });
      return { sessionIds: sessionIds ?? null, agentTargets: agentTargets ?? null };
    });
  }
  list() {
    return this.#db
      .prepare(
        `SELECT m.memberId, m.name, m.role, d.deviceId, d.created, d.revoked, s.sessionIds, s.agentTargets
         FROM members m LEFT JOIN devices d USING(memberId) LEFT JOIN member_scopes s USING(memberId)
         ORDER BY m.name, d.created`,
      )
      .all()
      .map(({ sessionIds, agentTargets, ...device }) => ({
        ...device,
        ...this.decodeScope(sessionIds as string | null, agentTargets as string | null),
      }));
  }
  revoke(deviceId: string) {
    this.transaction(() => {
      const row = this.#db
        .prepare('UPDATE devices SET revoked=COALESCE(revoked, ?) WHERE deviceId=? RETURNING memberId')
        .get(Date.now(), deviceId);
      if (!row) throw new GatewayError(404, 'DEVICE_NOT_FOUND');
      this.appendAudit({
        memberId: String(row.memberId),
        deviceId,
        action: 'device.revoke',
        target: deviceId,
        result: 'ok',
      });
    });
  }
  appendAudit({ memberId, deviceId, action, target, commandId, result }: AuditEntry) {
    this.#db
      .prepare(
        'INSERT INTO audit_log (memberId, deviceId, action, target, occurredAt, commandId, result) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        memberId ?? null,
        deviceId ?? null,
        action,
        target ?? null,
        new Date().toISOString(),
        commandId ?? null,
        result,
      );
  }
  audit(limit: number, member?: string) {
    return this.#db
      .prepare(
        `SELECT a.*, m.name AS member FROM audit_log a LEFT JOIN members m USING(memberId)
       ${member === undefined ? '' : 'WHERE m.name = ?'} ORDER BY a.id DESC LIMIT ?`,
      )
      .all(...(member === undefined ? [limit] : [member, limit]));
  }
  close() {
    this.#db.close();
  }
}
