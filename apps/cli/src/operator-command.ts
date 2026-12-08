import type { HostCommandInput, RunProgressApproval } from '@saturn-universe/protocol';
import { UsageError } from './cli-diagnostics.js';
import { stripAnsi } from './terminal-text.js';

const operatorCommandUsage = '用法：/respond <requestId> choice <option> | text <answer> | done | cancel';

type OperatorCommand = Extract<HostCommandInput, { type: 'operator.respond' }>;
export function operatorCommand(runId: string, args: readonly string[]): OperatorCommand {
  const [requestId, action, ...values] = args;
  if (!requestId) throw new UsageError(operatorCommandUsage);
  let response: OperatorCommand['response'];
  if (action === 'text' && values.length) response = { kind: 'text', text: values.join(' ') };
  else if (action === 'choice' && values.length === 1) response = { kind: 'choice', optionId: values[0]! };
  else if (action === 'done' && !values.length) response = { kind: 'external_complete' };
  else if (action === 'cancel' && !values.length) response = { kind: 'cancel' };
  else throw new UsageError(operatorCommandUsage);
  return { type: 'operator.respond', runId, requestId, response };
}

export function renderOperatorRequest(
  requestId: string,
  operator: NonNullable<RunProgressApproval['operator']>,
  memberId?: string,
  canRespond = true,
): string {
  const clean = (value: string) => stripAnsi(value).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
  const lines = [`[Operator${memberId ? ` · ${clean(memberId)}` : ''}] ${requestId}`, clean(operator.prompt)];
  if (operator.kind === 'choice')
    lines.push(...operator.options.map(({ id, label }) => `  ${clean(id)}  ${clean(label)}`));
  if (canRespond) {
    const action =
      operator.kind === 'external'
        ? 'done'
        : operator.kind === 'choice'
          ? 'choice <option>'
          : 'text <answer>';
    lines.push(`/respond ${requestId} ${action}  ·  /respond ${requestId} cancel`);
  }
  return lines.join('\n');
}
