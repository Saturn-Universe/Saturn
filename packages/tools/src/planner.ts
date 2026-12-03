import { RuntimeError, validateTeamConfig } from '@saturn-universe/core';
import type { JsonValue, TeamConfig, ToolBinding, ToolObservation } from '@saturn-universe/core';

export const plannerToolName = 'submit_plan';

interface PlannerToolInput {
  readonly decision: 'single' | 'team';
  readonly reason: string;
  readonly plan_summary?: string;
  readonly evidence?: readonly string[];
  readonly execution_steps?: readonly string[];
  readonly verification_criteria?: readonly string[];
  readonly concurrency?: number;
  readonly members?: readonly { readonly id: string; readonly parent: string; readonly task: string }[];
}

export function createPlannerTool({ legacyLimits = false } = {}): ToolBinding {
  return {
    definition: {
      name: plannerToolName,
      version: legacyLimits ? '1' : '2',
      description:
        'Record the execution plan deciding between single-agent execution or a multi-agent team. Inspect relevant workspace files first when workspace tools are available, and include structured evidence (observed files/symbols/findings), execution_steps, and verification_criteria.',
      inputSchema: {
        type: 'object',
        properties: {
          decision: { type: 'string', enum: ['single', 'team'] },
          reason: { type: 'string', minLength: 1, maxLength: 1000 },
          plan_summary: { type: 'string', maxLength: 4000 },
          evidence: {
            type: 'array',
            maxItems: 20,
            items: { type: 'string', minLength: 1, maxLength: 1000 },
          },
          execution_steps: {
            type: 'array',
            maxItems: 20,
            items: { type: 'string', minLength: 1, maxLength: 1000 },
          },
          verification_criteria: {
            type: 'array',
            maxItems: 10,
            items: { type: 'string', minLength: 1, maxLength: 1000 },
          },
          concurrency: { type: 'integer', minimum: 1, ...(legacyLimits ? { maximum: 16 } : {}) },
          members: {
            type: 'array',
            ...(legacyLimits ? { maxItems: 15 } : {}),
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', minLength: 1, maxLength: 64 },
                parent: { type: 'string', minLength: 1, maxLength: 64 },
                task: { type: 'string', minLength: 1, maxLength: 4000 },
              },
              required: ['id', 'parent', 'task'],
              additionalProperties: false,
            },
          },
        },
        required: ['decision', 'reason'],
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'parallel',
      timeoutMs: 10000,
    },
    handler: {
      async invoke(input): Promise<ToolObservation> {
        const parsed = input as unknown as PlannerToolInput;
        const reason = parsed.reason.trim();
        if (!reason) return invalidPlan('reason must not be empty');
        const summary = parsed.plan_summary?.trim();
        const evidence = parsePlanList(parsed.evidence, 'evidence', 20);
        if (!Array.isArray(evidence)) return evidence;
        const executionSteps = parsePlanList(parsed.execution_steps, 'execution_steps', 20);
        if (!Array.isArray(executionSteps)) return executionSteps;
        const verificationCriteria = parsePlanList(parsed.verification_criteria, 'verification_criteria', 10);
        if (!Array.isArray(verificationCriteria)) return verificationCriteria;
        const structuredData = {
          ...(summary ? { summary } : {}),
          ...(evidence.length ? { evidence } : {}),
          ...(executionSteps.length ? { executionSteps } : {}),
          ...(verificationCriteria.length ? { verificationCriteria } : {}),
        };
        if (parsed.decision === 'single') {
          if (parsed.members && parsed.members.length > 0)
            return invalidPlan('single decision must not include team members');
          return {
            effect: 'none',
            outcome: {
              status: 'success',
              content: [{ type: 'text', text: 'Plan recorded: single agent.' }],
              data: {
                decision: 'single',
                reason,
                ...structuredData,
              },
            },
          };
        }
        if (!parsed.members?.length) return invalidPlan('team decision requires at least one worker member');
        const members = parsed.members.map((member) => ({
          id: member.id,
          parent: member.parent,
          task: member.task,
        }));
        const team: TeamConfig = {
          members,
          ...(parsed.concurrency !== undefined ? { concurrency: parsed.concurrency } : {}),
        };
        try {
          validateTeamConfig(team);
        } catch (err) {
          if (err instanceof RuntimeError) {
            return {
              effect: 'none',
              outcome: {
                status: 'error',
                error: { code: err.code, message: err.message, retryable: false },
              },
            };
          }
          throw err;
        }
        const teamData: { [key: string]: JsonValue } = {
          members: members.map((member) => ({ ...member })),
          ...(parsed.concurrency !== undefined ? { concurrency: parsed.concurrency } : {}),
        };
        return {
          effect: 'none',
          outcome: {
            status: 'success',
            content: [{ type: 'text', text: `Plan recorded: team with ${team.members.length} worker(s).` }],
            data: {
              decision: 'team',
              reason,
              ...structuredData,
              team: teamData,
            },
          },
        };
      },
    },
  };
}

function parsePlanList(value: unknown, field: string, maxItems: number): string[] | ToolObservation {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems)
    return invalidPlan(`${field} must be an array of at most ${maxItems} items`);
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim())
      return invalidPlan(`${field} entries must be non-empty strings`);
    normalized.push(item.trim());
  }
  return normalized;
}

function invalidPlan(message: string): ToolObservation {
  return {
    effect: 'none',
    outcome: {
      status: 'error',
      error: { code: 'INVALID_TEAM_CONFIG', message, retryable: false },
    },
  };
}
