import { randomUUID } from 'node:crypto';
import type { RunId } from '@saturn-universe/core';

const grantLifetimeMs = 15 * 60 * 1000;

export function createBoardGrants(now = Date.now) {
  const grants = new Map<string, { runId: RunId; expires: number; isActive: () => boolean }>();

  return {
    issue(runId: RunId, isActive: () => boolean) {
      const issuedAt = now();
      for (const [grant, entry] of grants) {
        if (entry.expires <= issuedAt || !entry.isActive()) grants.delete(grant);
        else if (entry.runId === runId && entry.isActive === isActive && entry.expires - issuedAt >= 60_000)
          return { grant, expiresAt: new Date(entry.expires).toISOString() };
      }
      const grant = randomUUID();
      const expires = issuedAt + grantLifetimeMs;
      grants.set(grant, { runId, expires, isActive });
      return { grant, expiresAt: new Date(expires).toISOString() };
    },
    allows(runId: RunId, grant: string) {
      const entry = grants.get(grant);
      return entry?.runId === runId && entry.expires > now() && entry.isActive();
    },
  };
}
