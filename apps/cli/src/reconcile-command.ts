import { parseReconciliationToolResult } from '@saturn-universe/protocol';
import type { HostCommandInput, RunQueryResult } from '@saturn-universe/protocol';
import { CliError } from './cli-diagnostics.js';
import type { ChoicePrompt } from './composer.js';

export function pausePrompt(reason: string): { label: string; action: string } {
  switch (reason) {
    case 'operator':
      return { label: '等待人工回应', action: '/respond 回应请求' };
    case 'approval':
      return { label: '等待工具审批', action: '/approve 批准 · /deny 拒绝' };
    case 'tool_outcome_unknown':
      return { label: '工具操作结果待核对', action: '/reconcile 核对工具操作 · /cancel 结束任务' };
    case 'PLUGIN_VERSION_UNAVAILABLE':
      return {
        label: '原插件版本不可用',
        action: '恢复原插件版本后输入「继续」或 /resume · /cancel 结束任务',
      };
    default:
      return { label: '任务等待继续', action: '输入「继续」或 /resume' };
  }
}

export const reconciliationOptions = {
  'tool-call': { type: 'string' },
  'all-unknown': { type: 'boolean' },
  'not-applied': { type: 'boolean' },
  completed: { type: 'boolean' },
  'abandon-unknown': { type: 'boolean' },
  evidence: { type: 'string' },
  'result-json': { type: 'string' },
  reason: { type: 'string' },
  'decided-by': { type: 'string' },
} as const;

export function reconciliationUsage(invocation: string): string {
  const prefix = `  ${invocation} --tool-call ID`;
  return [
    `${prefix} --not-applied --evidence REF`,
    `${prefix} --completed --result-json JSON --evidence REF`,
    `${prefix} --abandon-unknown --reason TEXT [--decided-by ID]`,
    `  ${invocation} --all-unknown --abandon-unknown --reason TEXT [--decided-by ID]`,
  ].join('\n');
}

export type ReconciliationRequest = Extract<HostCommandInput, { type: 'tool.reconcile' }>;

export function toolReconciliationPrompt(tool: NonNullable<RunQueryResult['tools']>[number]): ChoicePrompt {
  const { call, memberId, reconciliationPreview: evidence } = tool;
  const fields = [
    ['目标', evidence?.target],
    ['句柄', evidence?.handle],
    ['证据引用', evidence?.reference],
    ['暂停原因', evidence?.reason],
    ['工具报告', evidence?.error],
    ['标准输出', evidence?.stdout],
    ['错误输出', evidence?.stderr],
    ['部分输出', evidence?.output],
  ];
  const details = fields.flatMap(([label, value]) => (value ? [`${label} · ${value}`] : []));
  if (
    ![evidence?.handle, evidence?.reference, evidence?.stdout, evidence?.stderr, evidence?.output].some(
      Boolean,
    )
  )
    details.push('未保留可核对的句柄或输出');
  return {
    title: `核对工具操作 · ${memberId ? `${memberId} / ` : ''}${call.toolName}`,
    subtitle: '先核对实际状态，再选择处理方式。',
    details,
    options: [
      { id: 'later', label: '稍后核对' },
      { id: 'applied', label: '已确认生效，记录核对结论并继续' },
      { id: 'abandon', label: '无法确认，跳过此操作并继续' },
      { id: 'retry', label: '已确认未生效，允许重新执行' },
    ],
  };
}

export function toolReconciliationDecision(
  choice: string | null,
): ReconciliationRequest['decision'] | undefined {
  if (choice === 'retry')
    return { kind: 'not_applied', evidenceRef: 'User verified that the operation took no effect' };
  if (choice === 'applied' || choice === 'abandon')
    return {
      kind: 'abandon_unknown',
      acceptedBy: 'cli',
      reason:
        choice === 'applied'
          ? 'The user confirmed that the operation took effect. The full tool result could not be recovered. Do not repeat the operation.'
          : 'The user could not verify the outcome. Do not repeat this operation because it may already have taken effect.',
    };
}

export type ReconciliationSelection =
  | ReconciliationRequest
  | {
      readonly allUnknown: true;
      readonly decision: Extract<ReconciliationRequest['decision'], { kind: 'abandon_unknown' }>;
    };

type Values = Partial<Record<keyof typeof reconciliationOptions, string | boolean | undefined>>;

export function reconciliationCommand(values: Values): ReconciliationSelection | { readonly error: string } {
  const {
    'tool-call': toolCallId,
    'all-unknown': allUnknown,
    'not-applied': notApplied,
    completed,
    'abandon-unknown': abandonUnknown,
    evidence,
    'result-json': resultJson,
    reason,
    'decided-by': decidedBy,
  } = values;
  if (
    (allUnknown
      ? toolCallId !== undefined || !abandonUnknown
      : typeof toolCallId !== 'string' || !toolCallId) ||
    [notApplied, completed, abandonUnknown].filter(Boolean).length !== 1
  ) {
    return {
      error: 'Provide --tool-call and one reconciliation decision, or --all-unknown with --abandon-unknown',
    };
  }
  const target = { type: 'tool.reconcile' as const, toolCallId: toolCallId as string };
  if (abandonUnknown) {
    if (typeof reason !== 'string' || !reason) return { error: '--abandon-unknown requires --reason' };
    if (evidence !== undefined || resultJson !== undefined)
      return { error: '--abandon-unknown cannot be combined with --evidence or --result-json' };
    const acceptedBy = decidedBy ?? 'cli';
    if (typeof acceptedBy !== 'string' || !acceptedBy) return { error: '--decided-by requires an actor ID' };
    const decision = { kind: 'abandon_unknown' as const, acceptedBy, reason };
    return allUnknown ? { allUnknown: true, decision } : { ...target, decision };
  }
  const mode = completed ? '--completed' : '--not-applied';
  if (typeof evidence !== 'string' || !evidence) return { error: `${mode} requires --evidence` };
  if (reason !== undefined || decidedBy !== undefined)
    return { error: `${mode} cannot be combined with --reason or --decided-by` };
  if (!completed) {
    if (resultJson !== undefined) return { error: '--not-applied cannot be combined with --result-json' };
    return { ...target, decision: { kind: 'not_applied', evidenceRef: evidence } };
  }
  if (typeof resultJson !== 'string' || !resultJson) return { error: '--completed requires --result-json' };
  let value: unknown;
  try {
    value = JSON.parse(resultJson);
  } catch {
    return { error: '--result-json requires valid JSON' };
  }
  const result = parseReconciliationToolResult(value);
  if (!result) throw new CliError('INVALID_COMMAND');
  return { ...target, decision: { kind: 'completed', evidenceRef: evidence, result } };
}
