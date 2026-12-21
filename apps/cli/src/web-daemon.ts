import { main, type LocalProviders, type ArtifactSource } from '@saturn-universe/web-gateway/daemon';
import { constants } from 'node:fs';
import { ensureHost } from './host-launcher.js';
import { ensureHostWorkspace } from './host-command.js';
import { lstat, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { listDeliveries, readDelivery, fingerprint } from '@saturn-universe/storage/deliverables';
import { sandboxDirectoryExists, workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { OrgError } from '@saturn-universe/web-gateway/org';
import {
  atomicWriteText,
  saturnHomeDir,
  isLoopbackProviderEndpoint,
  NO_PROVIDER_CREDENTIAL,
  normalizeProviderBaseUrl,
  normalizeProviderProtocol,
} from '@saturn-universe/protocol';

// The browser cannot choose a credential ref or configuration path. Use the
// same atomic, locked writer as the terminal without probing external services.
const rootsFile = path.join(saturnHomeDir(), 'web-workspaces.json');
const providers: LocalProviders = {
  async pickFolder(signal) {
    return (await import('./workspace-picker.js')).chooseWorkspaceFolder(signal);
  },
  async savedRoots() {
    const roots: unknown = JSON.parse(
      await readFile(rootsFile, 'utf8').catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return '[]';
        throw e;
      }),
    );
    if (!Array.isArray(roots) || !roots.every((r) => typeof r === 'string' && path.isAbsolute(r)))
      throw Error();
    return roots;
  },
  async activate(root, remember) {
    await ensureHost(root, { detach: true });
    await ensureHostWorkspace(root);
    if (remember) {
      const roots = await providers.savedRoots!();
      if (!roots.includes(root)) await atomicWriteText(rootsFile, JSON.stringify([...roots, root]), 0o600);
    }
  },
  async extensions(body) {
    return (await import('./web-extensions.js')).webExtensions(body);
  },
  async list(root) {
    const { userProviderSettings } = await import('./auth-config.js');
    return userProviderSettings(process.env, root);
  },
  async remove(id, deactivate) {
    const { removeProviderLogin } = await import('./auth-config.js');
    await removeProviderLogin(id, false, process.env, true, deactivate);
  },
  async save(root, id, body, edit) {
    const { apiKey, models, defaultModel, baseURL } = body;
    const invalid = new OrgError(400, 'INVALID_PROVIDER');
    if (
      Object.keys(body).some(
        (k) => !['id', 'apiKey', 'models', 'defaultModel', 'protocol', 'baseURL'].includes(k),
      ) ||
      (body.id !== undefined && body.id !== id) ||
      typeof baseURL !== 'string' ||
      baseURL.length > 2048 ||
      /[?#\x00-\x20\x7f]/.test(baseURL) ||
      typeof body.protocol !== 'string' ||
      typeof apiKey !== 'string' ||
      apiKey.length > 8192 ||
      !Array.isArray(models) ||
      models.length > 128 ||
      new Set(models).size !== models.length ||
      models.some((m) => typeof m !== 'string' || m.trim() !== m) ||
      (defaultModel !== undefined && (typeof defaultModel !== 'string' || !models.includes(defaultModel)))
    )
      throw invalid;
    const baseUrl = normalizeProviderBaseUrl(baseURL);
    const protocol = normalizeProviderProtocol(body.protocol);
    if (!baseUrl || !protocol) throw invalid;
    const local = isLoopbackProviderEndpoint(baseUrl);
    if (!local && (!baseUrl.startsWith('https:') || !apiKey)) throw invalid;
    const { validateProviderApiKey, validateProviderModels } = await import('./provider-validation.js');
    if (
      (apiKey &&
        (validateProviderApiKey(apiKey, id, baseUrl) ||
          id.includes(apiKey) ||
          baseURL.includes(apiKey) ||
          decodeURIComponent(baseUrl).includes(apiKey))) ||
      validateProviderModels(id, models, protocol, [], apiKey)
    )
      throw invalid;
    const { layeredProviderNames, saveProviderLogin } = await import('./auth-config.js');
    if ((await layeredProviderNames(process.env)).has(id) !== edit)
      throw new OrgError(409, 'PROVIDER_CONFLICT');
    await saveProviderLogin(
      {
        providerId: id,
        baseUrl,
        protocol,
        explicitProtocol: protocol,
        apiKey,
        models,
        expectedExisting: edit,
        discovered: [],
        ...(defaultModel ? { defaultModel } : {}),
        ...(!apiKey ? { credentialRef: NO_PROVIDER_CREDENTIAL } : {}),
      },
      process.env,
      root,
    );
  },
};

// Only the gateway's checked event/receipt resolver can supply an object reference.
const artifacts: ArtifactSource = {
  list: (root, signal, session) => listDeliveries(workspaceDataDir(root), () => {}, signal, session),
  receipt: (root, id, session) => readDelivery(workspaceDataDir(root), id, session),
  async putImage(root, bytes, type) {
    const data = workspaceDataDir(root);
    const { createArtifactStore } = await import('@saturn-universe/storage');
    const store = createArtifactStore(path.join(data, 'artifacts'));
    await sandboxDirectoryExists(data, store.objectsRoot);
    return store.put(bytes, type);
  },
  async bytes(root, ref) {
    const blocks: Buffer[] = [];
    for await (const chunk of this.chunks!(root, ref)) blocks.push(chunk);
    return Buffer.concat(blocks);
  },
  async *chunks(root, ref) {
    const data = workspaceDataDir(root);
    const { createArtifactStore } = await import('@saturn-universe/storage');
    const store = createArtifactStore(path.join(data, 'artifacts'));
    const filename = store.pathFor(ref);
    if (!(await sandboxDirectoryExists(data, store.objectsRoot))) throw new Error('Missing object');
    const info = await lstat(filename);
    if (!info.isFile() || info.nlink !== 1 || info.size !== ref.byteLength) throw new Error('Invalid object');
    const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const unchanged = async () => fingerprint(info) === fingerprint(await handle.stat());
      if (!(await unchanged())) throw new Error('Changed object');
      for (let offset = 0; offset < ref.byteLength; ) {
        const chunk = Buffer.alloc(Math.min(256 * 1024, ref.byteLength - offset));
        let read = 0;
        while (read < chunk.length) {
          const { bytesRead } = await handle.read(chunk, read, chunk.length - read, offset + read);
          if (!bytesRead) throw new Error('Incomplete object');
          read += bytesRead;
        }
        if (!(await unchanged())) throw new Error('Changed object');
        offset += read;
        yield chunk;
      }
    } finally {
      await handle.close();
    }
  },
};

main(providers, artifacts, new URL('./ui/', import.meta.url)).catch(() => {
  console.error('Web gateway failed');
  process.exitCode = 1;
});
