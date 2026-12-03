import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Member } from './remote-http.js';
import { GatewayError } from './remote-policy.js';

const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
const secret = () => randomBytes(32).toString('base64url');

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
      return { deviceId, token };
    });
  }
  authenticate(token: string): (Member & { deviceId: string }) | undefined {
    return this.#db
      .prepare(
        'SELECT m.memberId, m.name, m.role, d.deviceId FROM devices d JOIN members m USING(memberId) WHERE d.digest=? AND d.revoked IS NULL',
      )
      .get(digest(token)) as unknown as (Member & { deviceId: string }) | undefined;
  }
  list() {
    return this.#db
      .prepare(
        'SELECT m.memberId, m.name, m.role, d.deviceId, d.created, d.revoked FROM members m LEFT JOIN devices d USING(memberId) ORDER BY m.name, d.created',
      )
      .all();
  }
  revoke(deviceId: string) {
    if (
      !this.#db
        .prepare('UPDATE devices SET revoked=COALESCE(revoked, ?) WHERE deviceId=?')
        .run(Date.now(), deviceId).changes
    )
      throw new GatewayError(404, 'DEVICE_NOT_FOUND');
  }
  close() {
    this.#db.close();
  }
}
