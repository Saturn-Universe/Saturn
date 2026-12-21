import {
  realpath,
  mkdtemp,
  rename,
  rm,
  lstat,
  mkdir,
  readdir,
  readFile,
  writeFile,
  unlink,
  rmdir,
} from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parse } from 'smol-toml';
import {
  inspectSkillDirectory,
  userModeDirectories,
  validateRelativeSkillResourcePath,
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
  if (kind === 'wiki') return wikiPages(body, env);
  if (kind === 'skills' && (action === 'inspect' || action === 'install'))
    return withUserConfigLock({ env }, () => skillPackage(body, env));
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
          else {
            const folder = path.join(base, name);
            const manifest = path.join(folder, 'SKILL.md');
            if (!(await optional(lstat(folder), undefined))?.isDirectory()) continue;
            const stat = await optional(lstat(manifest), undefined);
            if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 65536) continue;
            const pack = await inspectSkillDirectory(folder, { requireManifest: true }).catch(
              () => undefined,
            );
            items.push({
              id: name,
              package: true,
              valid: !!pack,
              description: pack?.description,
              skillName: pack?.name,
            });
          }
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

async function skillPackage(body: Record<string, unknown>, env: NodeJS.ProcessEnv) {
  const files = body.files;
  if (!Array.isArray(files) || !files.length || files.length > 256) throw Error();
  const base = userSkillsDir(env);
  await mkdir(base, { recursive: true });
  await safeFolder(base);
  const stage = await mkdtemp(path.join(base, '.import-'));
  let installed = false;
  try {
    let size = 0;
    for (const file of files) {
      const checked = validateRelativeSkillResourcePath(file?.name);
      if (
        !checked.ok ||
        checked.normalized !== file.name ||
        file.name.length > 240 ||
        file.name
          .split('/')
          .some(
            (s: string) =>
              !s ||
              s.startsWith('.') ||
              /[.: ]$|[:\\<>?*"|\x00-\x1f]|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s),
          ) ||
        typeof file.data !== 'string'
      )
        throw Error();
      const bytes = Buffer.from(file.data, 'base64');
      size += bytes.length;
      if (size > 4 * 1024 * 1024 || bytes.toString('base64') !== file.data) throw Error();
      const dest = path.join(stage, file.name);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, bytes, { flag: 'wx', mode: 0o600 });
    }
    const { name, description } = await inspectSkillDirectory(stage, { requireManifest: true });
    if (!valid(name)) throw Error();
    const target = path.join(base, name);
    const exists = await optional(lstat(target), undefined);
    if (body.action === 'install') {
      if (exists) throw Error();
      await rename(stage, target);
      installed = true;
    }
    return { name, description, exists: !!exists, count: files.length };
  } finally {
    if (!installed) await rm(stage, { recursive: true, force: true });
  }
}

async function wikiPages(body: Record<string, unknown>, env: NodeJS.ProcessEnv) {
  if (typeof body.workspaceRoot !== 'string' || typeof body.modeRef !== 'string') throw Error();
  const workspace = await realpath(body.workspaceRoot);
  const registryPath = path.join(path.dirname(userConfigPath(env)), 'knowledge', 'libraries.json');
  const registry = JSON.parse(await optional(readFile(registryPath, 'utf8'), '{}'));
  type WikiMode = {
    web?: { settings?: { wiki_library?: string } };
    plugins?: Record<string, { config?: Record<string, unknown> }>;
  };
  const layer = async (file: string) => {
    const text = await optional(readFile(file, 'utf8'), '');
    const manifest = parse(text) as { modes?: Record<string, WikiMode> };
    return manifest.modes?.[String(body.modeRef)];
  };
  const user = await layer(userConfigPath(env));
  let bundle: WikiMode | undefined;
  for (const dir of await userModeDirectories(env)) {
    bundle = await layer(path.join(dir, 'mode.toml'));
    if (bundle) break;
  }
  // A Mode may select a named library, never a path supplied by a browser.
  const selected =
    user?.web?.settings?.wiki_library ??
    bundle?.web?.settings?.wiki_library ??
    registry.selections?.[digest(process.platform === 'win32' ? workspace.toLowerCase() : workspace)];
  let root = path.join(workspace, '.saturn-wiki');
  if (selected && selected !== 'local') {
    const directory = registry.libraries?.[selected];
    if (
      typeof directory !== 'string' ||
      !path.isAbsolute(directory) ||
      !(await lstat(directory)).isDirectory() ||
      path.relative(directory, await realpath(directory))
    )
      throw Error();
    root = directory;
  } else if (!selected) {
    for (const mode of [user, bundle]) {
      const cfg = mode?.plugins?.['knowledge-wiki']?.config;
      const configured = cfg?.wikiRoot ?? cfg?.wiki_root ?? cfg?.root_wiki;
      if (typeof configured === 'string' && configured.trim()) {
        root = path.resolve(workspace, configured);
        break;
      }
    }
  }
  const pages: string[] = [];
  const folder = path.join(root, 'wiki');
  async function scan(dir: string, depth: number) {
    if (depth > 8 || pages.length >= 1000) return;
    if (path.relative(dir, await realpath(dir))) throw Error();
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.name.startsWith('.') || item.isSymbolicLink()) continue;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) await scan(full, depth + 1);
      if (item.isFile() && /\.md$/i.test(item.name))
        pages.push(path.relative(folder, full).split(path.sep).join('/'));
      if (pages.length >= 1000) break;
    }
  }
  await optional(scan(folder, 0), undefined);
  if (body.page !== undefined) {
    if (typeof body.page !== 'string' || !pages.includes(body.page)) throw Error();
    const file = path.join(folder, body.page);
    const info = await lstat(file);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > 512 * 1024 ||
      path.relative(file, await realpath(file))
    )
      throw Error();
    return { text: await readFile(file, 'utf8') };
  }
  return { pages: pages.sort(), library: selected ?? path.basename(root), location: root };
}
