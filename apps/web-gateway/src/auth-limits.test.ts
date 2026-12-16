import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { OrgError, OrgStore } from './org-store.js';
import { OrganizationFailures, startGateway } from './server.js';
import { gatewayUrl } from './state.js';

it('keeps proxy users separate and expires failures on a sliding window', () => {
  let now = 0;
  const limiter = new OrganizationFailures(() => now);
  const key = limiter.key('127.0.0.1', 'alice');
  limiter.fail(key);
  now = 10_000;
  for (let i = 0; i < 7; i++) limiter.fail(key);
  expect(limiter.retryAfter(limiter.key('::ffff:127.0.0.1', 'ALICE'))).toBe(50);
  expect(limiter.retryAfter(limiter.key('127.0.0.1', 'bob'))).toBe(0);
  now = 60_000;
  expect(limiter.retryAfter(key)).toBe(0);
});

it('bounds aggregate failures across distinct accounts and peers', () => {
  let now = 0;
  const limiter = new OrganizationFailures(() => now);
  for (let i = 0; i < 128; i++) limiter.fail(limiter.key('::1', String(i)));
  const key = limiter.key('127.0.0.1', 'other');
  expect(limiter.retryAfter(key)).toBe(60);
  now = 60_000;
  expect(limiter.retryAfter(key)).toBe(0);
});

it('counts only credential failures during password changes and shares the account limit with login', async ({
  onTestFinished,
}) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'saturn-auth-limits-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const org = await OrgStore.open(root, true);
  onTestFinished(() => org.close());
  const initial = await org.initialize('Test', 'admin', root);
  const gw = await startGateway({
    host: '127.0.0.1',
    port: 0,
    defaultRoot: root,
    version: 'test',
    logPath: '',
    org,
  });
  onTestFinished(gw.stop);
  const { origin } = gatewayUrl(gw.state);
  const post = (route: string, body: object, cookie = '') =>
    fetch(origin + '/api/auth/' + route, {
      method: 'POST',
      headers: { Origin: origin, 'X-Saturn-CSRF': '1', 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body),
    });
  const login = await post('login', initial);
  expect(login.status).toBe(200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const change = vi
    .spyOn(org, 'changePassword')
    .mockRejectedValueOnce(new OrgError(400, 'INVALID_PASSWORD'))
    .mockRejectedValue(new OrgError(401, 'INVALID_CREDENTIALS'));
  expect((await post('change-password', {}, cookie)).status).toBe(400);
  for (let i = 0; i < 8; i++) expect((await post('change-password', {}, cookie)).status).toBe(401);
  const limited = await post('change-password', {}, cookie);
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(change).toHaveBeenCalledTimes(9);
  expect((await post('login', initial)).status).toBe(429);
});
