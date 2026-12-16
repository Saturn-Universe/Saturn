import { lstat, mkdir, readdir, readFile, writeFile, unlink, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parse } from 'smol-toml';
import {
  atomicWriteText,
  builtinGuideName,
  skillNamePattern,
  userSkillsDir,
  userConfigPath,
  mcpServerNamePattern,
  normalizeMcpServerEntry,
} from '@saturn-universe/protocol';
import { updateUserConfigToml } from './user-config.js';
import { withUserConfigLock } from './config-lock.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
async function optional<T>(action: Promise<T>, fallback: T) {
  try {
    return await action;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw e;
  }
}
function valid(name: string) {
  return (
    skillNamePattern.test(name) &&
    name.toLowerCase() !== builtinGuideName &&
    !name.endsWith('.') &&
    !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)
  );
}
async function safeFolder(dir: string) {
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error();
}
async function skillFile(base: string, id: string) {
  const dir = path.join(base, id);
  await safeFolder(dir);
  const files = await readdir(dir);
  if (files.length !== 1 || files[0] !== 'SKILL.md') throw Error();
  const target = path.join(dir, 'SKILL.md');
  const stat = await lstat(target);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) throw Error();
  const text = await readFile(target, 'utf8');
  const prefix = '---\nname: ' + id + '\ndescription: ';
  if (!text.startsWith(prefix)) throw Error();
  const end = text.indexOf('\n---\n', prefix.length);
  if (end < 0) throw Error();
  const description: unknown = JSON.parse(text.slice(prefix.length, end));
  if (typeof description !== 'string') throw Error();
  return { id, description, revision: digest(text), instructions: text.slice(end + 5) };
}
function address(value: unknown) {
  if (typeof value !== 'string' || value.length > 2048 || value.includes('$') || /[?#]/.test(value))
    throw Error();
  const u = new URL(value);
  if (
    u.username ||
    u.password ||
    !(
      u.protocol === 'https:' ||
      (u.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname))
    )
  )
    throw Error();
  return u.href;
}
function service(id: string, value: unknown) {
  const config = normalizeMcpServerEntry(value);
  if (
    config.transport !== 'http' ||
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).some((k) => !['transport', 'url', 'timeout_ms'].includes(k))
  )
    throw Error();
  const url = address(config.url);
  return {
    id,
    origin: new URL(url).origin,
    timeout: config.timeout_ms ?? 30000,
    revision: digest(JSON.stringify(value)),
  };
}
export async function webExtensions(body: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env) {
  const { kind, action, id, revision } = body;
  if (kind !== 'skills' && kind !== 'mcp') throw Error();
  if (action !== 'list' && action !== 'create' && action !== 'update' && action !== 'remove') throw Error();
  if (kind === 'skills') {
    const base = userSkillsDir(env);
    return withUserConfigLock({ env }, async () => {
      if (action === 'list') {
        const names = await optional(readdir(base), [] as string[]);
        if (names.length) await safeFolder(base);
        const items = [];
        for (const name of names.filter(valid)) {
          const result = await skillFile(base, name).catch(() => undefined);
          if (result) items.push({ id: name, description: result.description, revision: result.revision });
        }
        return { items };
      }
      if (typeof id !== 'string' || !valid(id)) throw Error();
      await mkdir(base, { recursive: true });
      await safeFolder(base);
      const dir = path.join(base, id),
        file = path.join(dir, 'SKILL.md');
      if (action !== 'create') {
        const current = await skillFile(base, id);
        if (!revision || revision !== current.revision) throw Error();
        if (action === 'remove') {
          await unlink(file);
          await rmdir(dir);
          return { ok: true };
        }
      }
      const { description, instructions } = body;
      if (
        typeof description !== 'string' ||
        !description.trim() ||
        description.length > 500 ||
        /[\r\n]/.test(description) ||
        typeof instructions !== 'string' ||
        !instructions.trim()
      )
        throw Error();
      const text =
        '---\nname: ' +
        id +
        '\ndescription: ' +
        JSON.stringify(description.trim()) +
        '\n---\n' +
        instructions;
      if (Buffer.byteLength(text) > 65536) throw Error();
      if (action === 'create') {
        await mkdir(dir);
        try {
          await writeFile(file, text, { flag: 'wx', mode: 0o600 });
        } catch (e) {
          await rmdir(dir).catch(() => {});
          throw e;
        }
      } else await atomicWriteText(file, text, 0o600);
      return { ok: true };
    });
  }
  if (action === 'list') {
    const entries = parse(await optional(readFile(userConfigPath(env), 'utf8'), '')).mcp_servers;
    const items = [];
    for (const [name, value] of Object.entries(entries ?? {})) {
      try {
        items.push(service(name, value));
      } catch {
        continue;
      }
    }
    return { items };
  }
  if (typeof id !== 'string' || !mcpServerNamePattern.test(id) || Object.hasOwn(Object.prototype, id))
    throw Error();
  await updateUserConfigToml(
    (config) => {
      const servers = config.mcp_servers ?? {};
      if (typeof servers !== 'object' || Array.isArray(servers) || servers instanceof Date) throw Error();
      const old = Object.hasOwn(servers, id) ? service(id, servers[id]) : undefined;
      if (action === 'create' ? !!old : !old || old.revision !== revision) throw Error();
      if (action === 'remove') delete servers[id];
      else {
        const timeout = Number(body.timeout);
        if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 120000) throw Error();
        const entry = { transport: 'http', url: address(body.url), timeout_ms: timeout };
        normalizeMcpServerEntry(entry);
        servers[id] = entry;
      }
      config.mcp_servers = servers;
    },
    { env },
  );
  return { ok: true };
}
