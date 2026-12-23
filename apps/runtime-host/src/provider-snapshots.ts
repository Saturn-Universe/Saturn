import { createHmac, randomBytes } from 'node:crypto';
import { readFile, stat, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalJson,
  NO_PROVIDER_CREDENTIAL,
  RuntimeError,
  type ModelRef,
  type RunId,
} from '@saturn-universe/core';
import { ProviderRegistry } from '@saturn-universe/model';
import {
  resolveCredentialMap,
  saturnHomeDir,
  userConfigPath,
  userCredentialsPath,
  userAuthCredentialsPath,
  userEnvPath,
  userWebSearchEnvPath,
  workspaceConfigPath,
  workspaceEnvPath,
  withSqliteWriteLock,
} from '@saturn-universe/protocol';
import { privateWorkspaceDir } from '@saturn-universe/storage/workspace-paths';
import { loadProviderConfiguration } from './host-configuration.js';
import { catalogRegistrations, profileModel, selectProfile } from './provider-catalog.js';

type Options = { configFile?: string; profile?: string; taskProfile?: string };
type Snapshot = Awaited<ReturnType<typeof prepare>>;
const unavailable = (profileRef?: string) =>
  new RuntimeError(
    'PLUGIN_VERSION_UNAVAILABLE',
    `The original Provider revision${profileRef ? ' for ' + profileRef : ''} is unavailable. Restore its configuration and credentials before resuming.`,
  );

async function prepare(
  root: string,
  options: Options,
  key: Buffer,
  deactivated: Record<string, string>,
  strict = false,
) {
  const { catalog, environmentProfile, configSource, userProfileNames, userCatalog } =
    await loadProviderConfiguration(root, options.configFile);
  // Startup tolerates a broken optional user layer when the workspace has
  // its own catalog. During refresh, dropping that layer would look like removal.
  if (strict && configSource === 'workspace' && !userCatalog) {
    const present = await stat(userConfigPath()).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return undefined;
      throw e;
    });
    if (present) throw new Error('Invalid user catalog');
  }
  // An untrusted workspace cannot opt in to a second recipient or replace
  // the credentials of a trusted fallback, including individual pool members.
  const summaryFallback =
    (configSource === 'user' || configSource === 'explicit') && catalog?.summaryFallbackProfile
      ? catalog.profiles.find((profile) => profile.name === catalog.summaryFallbackProfile)
      : undefined;
  const protectedKeys = new Set(
    [
      summaryFallback?.credentialRef,
      ...(summaryFallback?.pool?.members.map((m) => m.apiKeyRef) ?? []),
    ].flatMap((ref) => (ref?.startsWith('env:') ? [ref.slice(4)] : [])),
  );
  const map = await resolveCredentialMap(root, process.env, undefined, protectedKeys);
  const credentials = new Map<string, string>();
  const registry = new ProviderRegistry();
  const entryProfile = options.profile ?? environmentProfile ?? process.env.SATURN_PROVIDER_PROFILE;
  const profiles = catalog?.profiles ?? [];
  const userProviders = new Set(
    profiles.filter((p) => userProfileNames.has(p.name)).map((p) => p.providerId),
  );
  const registrations = catalog ? catalogRegistrations(catalog) : [];
  for (const profile of registrations) {
    registry.register(profile);
    const refs = [
      profile.apiKeyRef,
      ...(profile.pool?.members ?? []).map((m) => m.apiKeyRef),
      ...Object.values(profile.modelRoutes ?? {}).flatMap(
        (r) => r.pool?.members.map((m) => m.apiKeyRef) ?? [],
      ),
    ];
    for (const ref of refs) {
      if (ref !== NO_PROVIDER_CREDENTIAL) {
        const value = map.values.get(ref.slice(4));
        if (value?.trim()) credentials.set(ref, value);
      }
    }
  }
  for (const p of profiles) registry.resolve(profileModel(p));
  const defaultModel =
    catalog &&
    (profiles.length || entryProfile || options.taskProfile) &&
    (!strict || !entryProfile || profiles.some((p) => p.name === entryProfile))
      ? profileModel(
          selectProfile(catalog, {
            ...(entryProfile ? { entryProfile } : {}),
            ...(options.taskProfile ? { taskProfile: options.taskProfile } : {}),
          }),
        )
      : undefined;
  // The HMAC key is private to this workspace and never leaves the Host.
  // A bare credential digest would let readers of a checkpoint guess weak keys.
  const id = createHmac('sha256', key)
    .update(
      canonicalJson([
        registrations,
        [...credentials],
        profiles.map(({ metadataSources: _sources, ...profile }) => profile),
        [...userProviders].map((provider) => [
          provider,
          Object.hasOwn(deactivated, provider) ? deactivated[provider] : null,
        ]),
      ]),
    )
    .digest('hex');
  const signature = JSON.stringify([
    id,
    catalog?.defaultProfile,
    catalog?.taskProfiles,
    configSource,
    summaryFallback?.name,
  ]);
  return {
    id,
    signature,
    registry,
    credentials,
    entryProfile,
    summaryFallbackProfile: summaryFallback?.name,
    defaultModel,
    catalog,
    configSource,
    userProviders,
    disabled: new Set<string>(),
  };
}

export async function providerSnapshots(root: string, options: Options, secrets: string[]) {
  const home = saturnHomeDir();
  const directory = privateWorkspaceDir(root);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, 'provider-revision.key');
  try {
    await writeFile(filename, randomBytes(32), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const key = await readFile(filename);
  if (key.length !== 32) throw new RuntimeError('INVALID_CONFIG', 'Invalid Provider revision key');
  const notice = path.join(home, '.provider-deactivations.json');
  const files = [
    userConfigPath(),
    userCredentialsPath(),
    userAuthCredentialsPath(),
    userEnvPath(),
    userWebSearchEnvPath(),
    workspaceConfigPath(root),
    workspaceEnvPath(root),
    notice,
    ...(options.configFile ? [options.configFile] : []),
  ];
  const stamp = async () =>
    JSON.stringify(
      await Promise.all(
        files.map(async (file) => {
          try {
            const s = await stat(file, { bigint: true });
            return [s.ino, s.mtimeNs, s.ctimeNs, s.size].join(':');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
          }
        }),
      ),
    );
  const lock = <T>(work: () => Promise<T>) =>
    withSqliteWriteLock(path.join(home, '.config-write.lock'), () => new Error('Busy'), work);
  async function notices(): Promise<Record<string, string>> {
    try {
      return JSON.parse(await readFile(notice, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  }
  let { current, last, previous } = await lock(async () => {
    const last = await stamp();
    const previous = await notices();
    return { last, current: await prepare(root, options, key, previous), previous };
  });
  const snapshots = new Map([[current.id, current]]);
  const users = new Map<RunId, { snapshot: string; providers: Set<string> }>();
  const pending = new Set<RunId>();
  let onUsageChange: ((active: boolean) => void) | undefined;
  let generation = 1;
  let failed = false;
  function remember(snapshot: Snapshot) {
    for (const value of snapshot.credentials.values()) if (!secrets.includes(value)) secrets.push(value);
  }
  remember(current);
  function prune() {
    for (const [id, snapshot] of snapshots) {
      if (snapshot === current || [...users.values()].some((u) => u.snapshot === id)) continue;
      snapshots.delete(id);
      for (const value of snapshot.credentials.values()) {
        if ([...snapshots.values()].some((s) => [...s.credentials.values()].includes(value))) continue;
        const i = secrets.indexOf(value);
        if (i >= 0) secrets.splice(i, 1);
      }
      snapshot.credentials.clear();
    }
  }
  function snapshot(id?: string, profileRef?: string) {
    const selected = id ? snapshots.get(id) : current;
    if (!selected) throw unavailable(profileRef);
    return selected;
  }
  return {
    watchUsage(listener: (active: boolean) => void) {
      onUsageChange = listener;
      listener(users.size > 0);
    },
    get current() {
      return current;
    },
    get status() {
      return { state: failed ? ('failed' as const) : ('applied' as const), generation };
    },
    snapshot,
    catalogFor(model: ModelRef) {
      return (model.providerSnapshot ? snapshots.get(model.providerSnapshot) : current)?.catalog;
    },
    pin(runId: RunId, model: ModelRef) {
      if (!model.providerSnapshot) return;
      let user = users.get(runId);
      if (!user) {
        user = { snapshot: model.providerSnapshot, providers: new Set() };
        users.set(runId, user);
        if (users.size === 1) onUsageChange?.(true);
      }
      user.providers.add(model.providerId);
      // Recovery pins the original revision before checking its availability.
      // Missing revisions must reach the normal plugin-block path.
      const registry = snapshots.get(user.snapshot)?.registry;
      if (registry?.isActive(model.profileRef))
        for (const member of registry.resolve(model).profile.pool?.members ?? [])
          user.providers.add(member.providerId);
    },
    release(runId: RunId) {
      if (users.delete(runId) && !users.size) onUsageChange?.(false);
      pending.delete(runId);
      prune();
    },
    // Status can still be read while the Host is closing. Keep execution
    // strict, but never resolve a retired snapshot just to report readiness.
    hasCredential(ref: string) {
      return (
        ref.startsWith('snapshot:') &&
        !!snapshots.get(ref.slice(9, 73))?.credentials.get(ref.slice(74))?.trim()
      );
    },
    credential(ref: string) {
      if (!ref.startsWith('snapshot:')) return;
      const selected = snapshot(ref.slice(9, 73));
      return selected.credentials.get(ref.slice(74));
    },
    async refresh(cancel: (id: RunId) => Promise<void>) {
      try {
        if (last !== (await stamp()) || failed) {
          await lock(async () => {
            const start = await stamp();
            const changes = await notices();
            for (const [id, token] of Object.entries(changes)) {
              if (previous[id] === token) continue;
              for (const item of snapshots.values()) {
                if (!item.userProviders.has(id)) continue;
                item.disabled.add(id);
                for (const [run, user] of users)
                  if (user.snapshot === item.id && user.providers.has(id)) pending.add(run);
              }
            }
            previous = changes;
            const next = await prepare(root, options, key, changes, true);
            if (start !== (await stamp())) throw new Error('Configuration changed');
            if (next.signature !== current.signature) {
              // A default-only edit or a rollback can reuse an existing revision.
              // Pinned runs resolve by ID and use the equivalent replacement map.
              snapshots.get(next.id)?.credentials.clear();
              current = next;
              snapshots.set(next.id, next);
              remember(next);
              generation++;
              prune();
            }
            last = start;
            failed = false;
          });
        }
      } catch {
        failed = true;
      }
      for (const id of pending) {
        try {
          await cancel(id);
          pending.delete(id);
        } catch {
          failed = true;
        }
      }
    },
    close() {
      onUsageChange = undefined;
      key.fill(0);
      for (const item of snapshots.values()) item.credentials.clear();
      snapshots.clear();
      users.clear();
    },
  };
}
export type ProviderSnapshots = Awaited<ReturnType<typeof providerSnapshots>>;
