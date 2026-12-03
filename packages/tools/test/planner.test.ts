import { describe, expect, it } from 'vitest';
import type { ToolContext } from '@saturn-universe/core';
import { createPlannerTool, plannerToolName, Registry } from '../src/index.js';

const dummyContext = {} as ToolContext;

describe('submit_plan tool', () => {
  it('registers with strict JSON schema and handles single and team plans', async () => {
    const binding = createPlannerTool();
    expect(binding.definition.name).toBe(plannerToolName);
    const registry = new Registry('planner', ['planner']);
    registry.register(binding.definition, binding.handler);
    expect(registry.validateInput('submit_plan', '2', { decision: 'single', reason: 'Simple task' })).toBe(
      true,
    );
    expect(registry.validateInput('submit_plan', '2', { decision: 'single', reason: 'x', extra: true })).toBe(
      false,
    );

    const single = await binding.handler.invoke(
      { decision: 'single', reason: '  Straightforward change  ', plan_summary: '  Step 1  ' },
      dummyContext,
    );
    expect(single.outcome).toEqual({
      status: 'success',
      content: [{ type: 'text', text: 'Plan recorded: single agent.' }],
      data: { decision: 'single', reason: 'Straightforward change', summary: 'Step 1' },
    });

    const team = await binding.handler.invoke(
      {
        decision: 'team',
        reason: 'Parallelizable modules',
        plan_summary: 'Split work',
        concurrency: 2,
        members: [
          { id: 'worker-a', parent: 'main', task: 'Do A' },
          { id: 'worker-b', parent: 'main', task: 'Do B' },
        ],
      },
      dummyContext,
    );
    expect(team.outcome).toMatchObject({
      status: 'success',
      content: [{ type: 'text', text: 'Plan recorded: team with 2 worker(s).' }],
      data: {
        decision: 'team',
        reason: 'Parallelizable modules',
        summary: 'Split work',
        team: {
          concurrency: 2,
          members: [
            { id: 'worker-a', parent: 'main', task: 'Do A' },
            { id: 'worker-b', parent: 'main', task: 'Do B' },
          ],
        },
      },
    });
  });

  it('returns self-correctable tool errors for invalid plans', async () => {
    const { handler } = createPlannerTool();

    const emptyReason = await handler.invoke({ decision: 'single', reason: '   ' }, dummyContext);
    expect(emptyReason.outcome).toMatchObject({
      status: 'error',
      error: { code: 'INVALID_TEAM_CONFIG', retryable: false },
    });

    const singleWithMembers = await handler.invoke(
      { decision: 'single', reason: 'ok', members: [{ id: 'a', parent: 'main', task: 't' }] },
      dummyContext,
    );
    expect(singleWithMembers.outcome).toMatchObject({
      status: 'error',
      error: { code: 'INVALID_TEAM_CONFIG', retryable: false },
    });

    const teamNoMembers = await handler.invoke({ decision: 'team', reason: 'ok' }, dummyContext);
    expect(teamNoMembers.outcome).toMatchObject({
      status: 'error',
      error: { code: 'INVALID_TEAM_CONFIG', retryable: false },
    });

    const teamInvalidParent = await handler.invoke(
      { decision: 'team', reason: 'ok', members: [{ id: 'a', parent: 'ghost', task: 't' }] },
      dummyContext,
    );
    expect(teamInvalidParent.outcome).toMatchObject({
      status: 'error',
      error: { code: 'INVALID_TEAM_CONFIG', retryable: false },
    });

    const blankEvidence = await handler.invoke(
      { decision: 'single', reason: 'ok', evidence: ['   '] },
      dummyContext,
    );
    expect(blankEvidence.outcome).toMatchObject({
      status: 'error',
      error: { code: 'INVALID_TEAM_CONFIG', retryable: false },
    });
  });

  it('validates and returns structured evidence, execution_steps, and verification_criteria', async () => {
    const binding = createPlannerTool();
    const registry = new Registry('planner', ['planner']);
    registry.register(binding.definition, binding.handler);
    expect(
      registry.validateInput('submit_plan', '2', {
        decision: 'single',
        reason: 'Inspect and fix',
        evidence: ['src/app.ts:42'],
        execution_steps: ['Update handler', 'Run unit tests'],
        verification_criteria: ['vitest passes'],
      }),
    ).toBe(true);
    expect(
      registry.validateInput('submit_plan', '2', {
        decision: 'single',
        reason: 'Too many criteria',
        verification_criteria: Array.from({ length: 11 }, (_, i) => `criterion ${i}`),
      }),
    ).toBe(false);

    const res = await binding.handler.invoke(
      {
        decision: 'single',
        reason: 'Targeted fix',
        plan_summary: 'Patch parser bug',
        evidence: ['  src/parser.ts:10  '],
        execution_steps: ['  Fix edge case  ', '  Add test  '],
        verification_criteria: ['  pnpm test passes  '],
      },
      dummyContext,
    );
    expect(res.outcome).toEqual({
      status: 'success',
      content: [{ type: 'text', text: 'Plan recorded: single agent.' }],
      data: {
        decision: 'single',
        reason: 'Targeted fix',
        summary: 'Patch parser bug',
        evidence: ['src/parser.ts:10'],
        executionSteps: ['Fix edge case', 'Add test'],
        verificationCriteria: ['pnpm test passes'],
      },
    });
  });
});
