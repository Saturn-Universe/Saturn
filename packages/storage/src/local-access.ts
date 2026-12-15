import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ToolPermission, ToolPermissionPolicyRequest } from '@saturn-universe/core';
import { privateWorkspaceDir } from './workspace-paths.js';

export type AccessProfile = 'read-only' | 'auto' | 'full';
export interface GrantInput {
  scope: 'run' | 'session' | 'workspace';
  target: string;
  mode: string;
  tool: 'edit_file' | 'write_file';
  file: string;
  purpose: string;
  host: boolean;
}
export interface AccessContext {
  mode: string;
  sessionId: string;
  main: boolean;
  isolated: boolean;
  sandboxRoot?: () => string | undefined;
}
function canonical(root: string, file: string) {
  const target = path.resolve(root, file);
  const relative = path.relative(root, target);
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).some((s) => s.startsWith('.') || /[:\x00-\x1f]/.test(s))
  )
    throw new Error('Select a non-hidden workspace file');
  let current = root;
  const identity: string[] = [];
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const st = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!st && current === target) {
      identity.push('new');
      break;
    }
    if (
      !st ||
      st.isSymbolicLink() ||
      (current === target ? !st.isFile() || st.nlink !== 1n : !st.isDirectory())
    )
      throw new Error('Unsafe file identity');
    identity.push([st.dev, st.ino, st.birthtimeNs].join(':'));
  }
  return { file: relative, binding: identity.join('/') };
}

// This opt-in local policy only tightens the frozen policy. A file grant can
// remove the extra Auto prompt, never a Mode, role, plugin or OS restriction.
export function localAccess(workspace: string) {
  const root = realpathSync.native(workspace);
  const dir = privateWorkspaceDir(root);
  const filename = path.join(dir, 'access.sqlite');
  function transact<T>(write: boolean, fn: (db: DatabaseSync) => T, absent: T): T {
    const file = lstatSync(filename, { throwIfNoEntry: false });
    if (!file && !write) return absent;
    if (file && (!file.isFile() || file.nlink !== 1)) throw new Error('Invalid access database');
    if (write) mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new Error('Invalid private workspace');
    const db = new DatabaseSync(filename, { readOnly: !write, timeout: 1000 });
    try {
      if (write)
        db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS profiles(seq INTEGER PRIMARY KEY, profile TEXT NOT NULL, changed INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS grants(id TEXT PRIMARY KEY,scope TEXT,target TEXT,mode TEXT,tool TEXT,file TEXT,binding TEXT,hostFlag INTEGER,purpose TEXT,created INTEGER,revoked INTEGER);`);
      const result = fn(db);
      if (write) db.exec('COMMIT');
      return result;
    } finally {
      db.close();
    }
  }
  function profile(db: DatabaseSync) {
    const p = db.prepare('SELECT profile FROM profiles ORDER BY seq DESC LIMIT 1').get()?.profile;
    if (p !== 'read-only' && p !== 'auto' && p !== 'full') throw new Error('Unknown access setting');
    return p;
  }
  return {
    set(value: AccessProfile) {
      if (!['read-only', 'auto', 'full'].includes(value)) throw new Error('Invalid access profile');
      return transact(
        true,
        (db) => {
          db.prepare('INSERT INTO profiles(profile,changed) VALUES(?,?)').run(value, Date.now());
          db.prepare('UPDATE grants SET revoked=? WHERE revoked IS NULL').run(Date.now());
          return value;
        },
        value,
      );
    },
    grant(input: GrantInput) {
      if (
        !['run', 'session', 'workspace'].includes(input.scope) ||
        !input.target ||
        !input.mode ||
        !['edit_file', 'write_file'].includes(input.tool) ||
        !input.purpose.trim() ||
        input.purpose.length > 256 ||
        (input.scope === 'workspace' && input.target !== '.')
      )
        throw new Error('Invalid file grant');
      const item = canonical(root, input.file);
      return transact(
        true,
        (db) => {
          if (profile(db) !== 'auto') throw new Error('Select Auto before granting a file');
          const id = randomUUID();
          db.prepare('INSERT INTO grants VALUES(?,?,?,?,?,?,?,?,?,?,NULL)').run(
            id,
            input.scope,
            input.target,
            input.mode,
            input.tool,
            item.file,
            item.binding,
            Number(input.host),
            input.purpose,
            Date.now(),
          );
          return id;
        },
        '',
      );
    },
    revoke(id: string) {
      return transact(
        true,
        (db) => {
          profile(db);
          return (
            db.prepare('UPDATE grants SET revoked=? WHERE id=? AND revoked IS NULL').run(Date.now(), id)
              .changes === 1
          );
        },
        false,
      );
    },
    inspect(audit = false) {
      return transact(
        false,
        (db) => ({
          profile: profile(db),
          grants: db
            .prepare(
              'SELECT id,scope,target,mode,tool,file,hostFlag,purpose,created,revoked FROM grants ' +
                (audit ? '' : 'WHERE revoked IS NULL ') +
                'ORDER BY created DESC LIMIT 100',
            )
            .all(),
          ...(audit
            ? {
                changes: db.prepare('SELECT profile,changed FROM profiles ORDER BY seq DESC LIMIT 100').all(),
              }
            : {}),
        }),
        undefined,
      );
    },
    restrict(req: ToolPermissionPolicyRequest, ctx: AccessContext, base: ToolPermission): ToolPermission {
      if (base.decision === 'deny') return base;
      const deny = { decision: 'deny', reason: 'Read Only or local access restriction' } as const;
      try {
        return transact<ToolPermission>(
          false,
          (db) => {
            const p = profile(db);
            const tool = req.definition.name;
            const builtin = req.definition.source.kind === 'builtin';
            const command =
              builtin &&
              [
                'run_process',
                'start_process',
                'write_process',
                'run_readonly_command',
                'shell',
                'exec_command',
              ].includes(tool);
            const outside = req.resources.some((x) => x.startsWith('outside_workspace:'));
            const writes = req.definition.effects !== 'read';
            if (p === 'read-only' && (writes || command || outside || !builtin)) return deny;
            if (base.decision !== 'allow') return base;
            if (!ctx.isolated && command)
              return { decision: 'ask', reason: 'Host execution · approve this command once' };
            if (p === 'full' || (!writes && !outside)) return base;
            if (
              builtin &&
              ctx.main &&
              !outside &&
              req.resources.length === 1 &&
              ['write_file', 'edit_file'].includes(tool)
            ) {
              const effective = ctx.isolated ? ctx.sandboxRoot?.() : root;
              if (!effective) return deny;
              const resource = req.resources[0]!;
              // Windows may provide the same workspace using its short (8.3) path.
              const candidate =
                !ctx.isolated &&
                workspace !== root &&
                path.isAbsolute(resource) &&
                !path.relative(workspace, resource).startsWith('..') &&
                realpathSync.native(workspace) === root
                  ? path.resolve(root, path.relative(workspace, resource))
                  : resource;
              const actual = canonical(effective, candidate);
              const item = ctx.isolated ? canonical(root, actual.file) : actual;
              const match = db
                .prepare(
                  `SELECT id FROM grants WHERE revoked IS NULL AND mode=? AND tool=? AND file=? AND binding=? AND hostFlag=? AND
        ((scope='run' AND target=?) OR (scope='session' AND target=?) OR (scope='workspace' AND target='.')) LIMIT 1`,
                )
                .get(
                  ctx.mode,
                  tool,
                  item.file,
                  item.binding,
                  Number(!ctx.isolated),
                  req.runId,
                  ctx.sessionId,
                );
              if (match) return base;
            }
            return {
              decision: 'ask',
              reason:
                'Auto · ' + ctx.mode + ' · ' + tool + ' · ' + (ctx.isolated ? 'sandbox' : 'Host') + ' · once',
            };
          },
          base,
        );
      } catch {
        return deny;
      }
    },
  };
}
