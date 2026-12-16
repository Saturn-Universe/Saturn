import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { organizationRoutes } from './org-routes.js';
import { OrgStore } from './org-store.js';
import type { Member, Provider } from './org-store.js';

it('requires explicit admin review of unbound reservations and records one release across restarts', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'saturn-budget-'));
  let store = await OrgStore.open(home, true);
  try {
    const initial = await store.initialize('Saturn', 'admin', home);
    const token = await store.login('admin', initial.password);
    const admin = store.session(
      await store.changePassword(token!, initial.password, 'updated-admin-password'),
    )!;
    const { member } = await store.createMember(admin.id, {
      ...store.organization().defaults,
      username: 'writer',
      displayName: 'Writer',
      role: 'member',
    });
    const provider: Provider = {
      id: 'test',
      revision: 'one',
      label: 'Test',
      modelId: 'model',
      baseURL: 'https://example.org',
      protocol: 'openai-responses',
      contextWindow: 8192,
      maxOutputTokens: 512,
      inputPerMillion: 50,
      outputPerMillion: 100,
      ownerId: null,
    };
    const dispatch = randomUUID();
    const bound = randomUUID();
    const request = (actor: Member, id?: string, body = {}, valid = true) => {
      const url = new URL('/api/org/reservations' + (id ? '/' + id + '/release' : ''), 'http://localhost');
      return organizationRoutes(store, home, () => {})(
        actor,
        id ? 'POST' : 'GET',
        url,
        url.pathname,
        async () => body,
        () => valid,
      );
    };
    const review = { confirmedNoRun: true, reason: 'Host history checked' };
    const release = () => request(admin, dispatch, review);
    for (const id of [dispatch, bound])
      store.reserve(member, home, 'session', 'default@1', provider, id, 1000);
    await expect(request(admin)).resolves.toMatchObject({ data: { entries: [] } });
    await expect(release()).rejects.toThrow('RESERVATION_TOO_RECENT');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 40 * 86400_000);
    try {
      expect(store.usage().monthly.tokens).toBe(2000);
      await expect(request(member)).rejects.toThrow('FORBIDDEN');
      await expect(request(member, dispatch, review)).rejects.toThrow('FORBIDDEN');
      await expect(request(admin, dispatch, review, false)).rejects.toThrow('AUTH_REQUIRED');
      await expect(request(admin, dispatch)).rejects.toThrow('REVIEW_REQUIRED');
      await expect(request(admin, dispatch, { ...review, reason: ' ' })).rejects.toThrow('INVALID_INPUT');
      store.attachRun(bound, 'run');
      await expect(request(admin, bound, review)).rejects.toThrow('RUN_ALREADY_BOUND');
      await expect(request(admin)).resolves.toMatchObject({
        data: { entries: [{ dispatchId: dispatch, tokens: 1000 }] },
      });
      await expect(release()).resolves.toMatchObject({ data: { released: true } });
      expect(store.usage(member.id).daily).toEqual({ tokens: 1000, cost: 0.1 });
      await expect(request(admin)).resolves.toMatchObject({ data: { entries: [] } });
    } finally {
      clock.mockRestore();
    }
    store.close();
    store = await OrgStore.open(home);
    await expect(release()).resolves.toMatchObject({ data: { released: true } });
    expect(store.usage().monthly).toEqual({ tokens: 1000, cost: 0.1 });
    expect(store.pendingRuns()).toMatchObject([{ run_id: 'run' }]);
    const filter = new URLSearchParams('action=budget.release');
    expect(store.auditPage('admin', admin, filter).entries).toMatchObject([
      { memberId: admin.id, target: dispatch, detail: { memberId: member.id, reason: review.reason } },
    ]);
    const entries = store.auditPage('session', member, filter).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.detail).not.toHaveProperty('reason');
  } finally {
    store.close();
    await rm(home, { recursive: true, force: true });
  }
}, 15000);
