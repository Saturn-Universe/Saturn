import type { RunId } from '@saturn-universe/core';
import { expect, it } from 'vitest';
import { createBoardGrants } from './board-grants.js';

it('binds a board grant to its Run, issuance window and active plugin', () => {
  const firstRun = 'run-one' as RunId;
  const secondRun = 'run-two' as RunId;
  let now = 0;
  let active = true;
  const isActive = () => active;
  const grants = createBoardGrants(() => now);
  const { grant, expiresAt } = grants.issue(firstRun, isActive);
  expect(grants.issue(firstRun, isActive).grant).toBe(grant);
  expect(grants.allows(firstRun, grant)).toBe(true);
  expect(grants.allows(secondRun, grant)).toBe(false);
  now = Date.parse(expiresAt);
  expect(grants.allows(firstRun, grant)).toBe(false);
  const renewed = grants.issue(firstRun, isActive);
  expect(renewed.grant).not.toBe(grant);
  expect(grants.allows(firstRun, renewed.grant)).toBe(true);
  active = false;
  expect(grants.allows(firstRun, renewed.grant)).toBe(false);
});
