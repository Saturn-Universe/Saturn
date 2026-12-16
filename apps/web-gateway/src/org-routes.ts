import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isLoopbackProviderEndpoint, normalizeProviderBaseUrl } from '@saturn-universe/protocol';
import { canonicalWorkspacePath } from './ipc.js';
import { budgetInput, checkedText, OrgError, sameProviderRoute } from './org-store.js';
import type { Member, MemberPolicy, OrgStore, Provider } from './org-store.js';

const immutableProviderId = /^web-[a-f0-9-]{36}$/;

function list(value: unknown, current: string[]) {
  if (value === undefined) return current;
  if (!Array.isArray(value) || value.length > 128) throw new OrgError(400, 'INVALID_POLICY');
  return [...new Set(value.map((part: unknown) => checkedText(part, 1024)))];
}
function checkRole(role: unknown): Member['role'] {
  if (role === 'org_admin' || role === 'member' || role === 'viewer') return role;
  throw new OrgError(400, 'INVALID_ROLE');
}

export function publicProviders(store: OrgStore, actor: Member) {
  return store.providers(actor).map((provider) => {
    if (actor.role === 'org_admin' || actor.id === provider.ownerId) return provider;
    return { id: provider.id, modelId: provider.modelId, label: provider.label };
  });
}

export async function readPolicy(input: Record<string, unknown>, current: MemberPolicy, defaultRoot: string) {
  const sources = list(input.allowedWorkspaces, current.allowedWorkspaces);
  let allowedWorkspaces = current.allowedWorkspaces;
  if (input.allowedWorkspaces !== undefined) {
    allowedWorkspaces = await Promise.all(
      sources.map((source) => {
        if (!path.isAbsolute(source)) throw new OrgError(400, 'INVALID_WORKSPACE');
        return canonicalWorkspacePath(source, defaultRoot).catch(() => {
          throw new OrgError(400, 'INVALID_WORKSPACE');
        });
      }),
    );
  }
  const allowCustomProvider = input.allowCustomProvider ?? current.allowCustomProvider;
  if (typeof allowCustomProvider !== 'boolean') throw new OrgError(400, 'INVALID_POLICY');
  return {
    ...budgetInput(input, current),
    allowedWorkspaces,
    allowCustomProvider,
    allowedModes: list(input.allowedModes, current.allowedModes),
    allowedProviders: list(input.allowedProviders, current.allowedProviders),
  };
}

function providerInput(actor: Member, body: Record<string, unknown>, previous?: Provider): Provider {
  const label = checkedText(body.label ?? previous?.label);
  const modelId = checkedText(body.modelId ?? previous?.modelId);
  const protocol = body.protocol ?? previous?.protocol ?? 'openai-responses';
  if (
    protocol !== 'openai-responses' &&
    protocol !== 'openai-chat' &&
    protocol !== 'anthropic' &&
    protocol !== 'gemini'
  )
    throw new OrgError(400, 'INVALID_PROVIDER');
  let baseURL: string;
  try {
    const value = new URL(checkedText(body.baseURL ?? previous?.baseURL, 2048));
    if (
      value.protocol !== 'https:' &&
      !(value.protocol === 'http:' && isLoopbackProviderEndpoint(value.href))
    )
      throw new Error();
    const normalized = normalizeProviderBaseUrl(value.href);
    if (!normalized) throw new Error();
    baseURL = normalized;
  } catch {
    throw new OrgError(400, 'INVALID_PROVIDER_URL');
  }
  const numeric = (
    key: 'contextWindow' | 'maxOutputTokens' | 'inputPerMillion' | 'outputPerMillion',
    min: number,
    max: number,
    integer = false,
  ) => {
    const value = body[key] ?? previous?.[key];
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < min ||
      value > max ||
      (integer && !Number.isInteger(value))
    )
      throw new OrgError(400, 'INVALID_PROVIDER');
    return value;
  };
  const contextWindow = numeric('contextWindow', 256, 10_000_000, true);
  return {
    id: previous?.id ?? 'web-' + randomUUID(),
    revision: randomUUID(),
    label,
    modelId,
    baseURL,
    protocol,
    contextWindow,
    maxOutputTokens: numeric('maxOutputTokens', 1, Math.min(contextWindow, 1_000_000), true),
    inputPerMillion: numeric('inputPerMillion', 0, 1e6),
    outputPerMillion: numeric('outputPerMillion', 0, 1e6),
    ownerId: previous?.ownerId ?? (actor.role === 'org_admin' ? null : actor.id),
  };
}

export function organizationRoutes(
  store: OrgStore,
  defaultRoot: string,
  disconnectMember: (id: string) => void,
) {
  return async (
    actor: Member,
    method: string | undefined,
    url: URL,
    pathname: string,
    body: () => Promise<Record<string, unknown>>,
    valid: () => boolean,
  ): Promise<{ status?: number; data: unknown }> => {
    const admin = () => {
      if (actor.role !== 'org_admin') throw new OrgError(403, 'FORBIDDEN');
    };
    const checkedBody = async () => {
      const value = await body();
      if (!valid()) throw new OrgError(401, 'AUTH_REQUIRED');
      return value;
    };
    const tail = pathname.slice('/api/org/'.length);
    if (tail === 'audit/sessions' && method === 'GET')
      return { data: store.auditPage('session', actor, url.searchParams) };
    if (tail === 'audit/operations' && method === 'GET')
      return { data: store.auditPage('admin', actor, url.searchParams) };
    if (tail === 'me' && method === 'GET')
      return { data: { ...actor, providers: publicProviders(store, actor), usage: store.usage(actor.id) } };
    if (tail === 'providers' && method === 'GET') return { data: publicProviders(store, actor) };
    if (tail === 'providers' || tail.startsWith('providers/')) {
      if (actor.role !== 'org_admin' && (!actor.allowCustomProvider || actor.role !== 'member'))
        throw new OrgError(403, 'PROVIDER_FORBIDDEN');
      const id = tail.split('/')[1];
      if (id !== undefined && !immutableProviderId.test(id)) throw new OrgError(404, 'PROVIDER_NOT_FOUND');
      if (method === 'DELETE' && id) {
        store.deleteProvider(actor, id);
        return { data: { deleted: true } };
      }
      if ((method === 'POST' && !id) || (method === 'PATCH' && id)) {
        const input = await checkedBody();
        const providers = store.providers(actor);
        const previous = id ? providers.find((provider) => provider.id === id) : undefined;
        if (id && !previous) throw new OrgError(404, 'PROVIDER_NOT_FOUND');
        if (actor.role !== 'org_admin' && previous && previous.ownerId !== actor.id)
          throw new OrgError(403, 'PROVIDER_FORBIDDEN');
        const next = providerInput(actor, input, previous);
        // Member-supplied routes can only target an endpoint approved by the administrator.
        // Match the full base URL to prevent forwarding through attacker-chosen URL paths.
        if (
          actor.role !== 'org_admin' &&
          !providers.some((provider) => !provider.ownerId && sameProviderRoute(provider, next))
        )
          throw new OrgError(403, 'PROVIDER_FORBIDDEN');
        store.putProvider(
          actor,
          next,
          input.apiKey === undefined ? undefined : checkedText(input.apiKey, 8192),
        );
        return { status: previous ? 200 : 201, data: next };
      }
      throw new OrgError(404, 'NOT_FOUND');
    }
    admin();
    if (tail === 'reservations' && method === 'GET')
      return { data: store.reviewReservations(actor.id, url.searchParams) };
    const release = /^reservations\/([a-f0-9-]{36})\/release$/.exec(tail);
    if (release && method === 'POST')
      return { data: store.releaseReservation(actor.id, release[1]!, await checkedBody()) };
    if (tail === 'settings' && method === 'GET')
      return { data: { ...store.organization(), usage: store.usage() } };
    if (tail === 'settings' && method === 'PATCH') {
      const input = await checkedBody();
      const current = store.organization();
      const defaults =
        input.defaults && typeof input.defaults === 'object' && !Array.isArray(input.defaults)
          ? await readPolicy(input.defaults as Record<string, unknown>, current.defaults, defaultRoot)
          : current.defaults;
      if (!valid()) throw new OrgError(401, 'AUTH_REQUIRED');
      store.updateOrganization(actor.id, defaults, budgetInput(input, current.budget));
      return { data: store.organization() };
    }
    if (tail === 'members' && method === 'GET')
      return { data: store.members().map((member) => ({ ...member, usage: store.usage(member.id) })) };
    if (tail === 'members' && method === 'POST') {
      const input = await checkedBody();
      const username = checkedText(input.username, 64);
      const policy = await readPolicy(input, store.organization().defaults, defaultRoot);
      if (!valid()) throw new OrgError(401, 'AUTH_REQUIRED');
      return {
        status: 201,
        data: await store.createMember(actor.id, {
          ...policy,
          username,
          displayName: checkedText(input.displayName ?? username),
          role: checkRole(input.role ?? 'member'),
        }),
      };
    }
    const match = /^members\/([a-f0-9-]{36})(\/reset-password)?$/.exec(tail);
    if (match) {
      const id = match[1]!;
      if (match[2] && method === 'POST') {
        if (!valid()) throw new OrgError(401, 'AUTH_REQUIRED');
        const password = await store.resetPassword(actor.id, id);
        disconnectMember(id);
        return { data: { password } };
      }
      if (!match[2] && method === 'PATCH') {
        const input = await checkedBody();
        const member = store.member(id);
        const next = await readPolicy(input, member, defaultRoot);
        const status = input.status ?? member.status;
        if (status !== 'active' && status !== 'disabled') throw new OrgError(400, 'INVALID_STATUS');
        if (!valid()) throw new OrgError(401, 'AUTH_REQUIRED');
        const data = store.updateMember(actor.id, id, {
          ...member,
          ...next,
          status,
          role: checkRole(input.role ?? member.role),
          displayName: checkedText(input.displayName ?? member.displayName),
        });
        disconnectMember(id);
        return { data };
      }
    }
    throw new OrgError(404, 'NOT_FOUND');
  };
}
