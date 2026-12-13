import type { ToolObservation } from '@saturn-universe/core';

// The journal validates the wire batch before it interns shared results. Leave
// room for event envelopes and count repeated error/evidence fields too.
const payloadBudget = 8 * 1024 * 1024 - 64 * 1024;

export function boundedObservation(value: ToolObservation, read: boolean): ToolObservation {
  let effect: ToolObservation['effect'] = read ? 'none' : 'unknown';
  let evidenceRef: string | undefined;
  const failure = (code: string, message: string): ToolObservation => ({
    effect,
    ...(evidenceRef ? { evidenceRef } : {}),
    outcome: { status: 'error', error: { code, message, retryable: false } },
  });
  const invalid = () =>
    failure('TOOL_INVALID_OBSERVATION', 'Tool returned invalid or excessively nested data.');
  const large = (): ToolObservation => {
    const message =
      effect === 'none'
        ? 'Tool output exceeds the journal budget. Request a summary, smaller range or fewer results.'
        : 'Output exceeded the journal budget. Check the affected resource before taking further action.';
    const result = failure('TOOL_RESULT_TOO_LARGE', message);
    // Some tools have no pagination. Keep a useful prefix (e.g. report counts)
    // without presenting an incomplete JSON document as a successful result.
    const first = value?.outcome?.status === 'success' ? value.outcome.content?.[0] : undefined;
    if (first?.type !== 'text' || typeof first.text !== 'string') return result;
    return {
      ...result,
      outcome: { ...result.outcome, data: { truncated: true, preview: first.text.slice(0, 4096) } },
    };
  };
  try {
    if (value?.effect === 'applied' || value?.effect === 'unknown' || value?.effect === 'none')
      effect = value.effect;
    if (typeof value?.evidenceRef === 'string' && value.evidenceRef.length <= 4096)
      evidenceRef = value.evidenceRef;

    // Bound work before recursive schema validation, hashing and JSON encoding.
    // Count shared subtrees per occurrence, as they expand on the wire.
    let remaining = payloadBudget / 2;
    let nodes = 250_000;
    const ancestors = new Set<object>();
    function check(item: unknown, depth: number): boolean {
      if (--nodes < 0 || --remaining < 0) return false;
      if (depth > 64) throw new RangeError();
      if (typeof item === 'string') remaining -= Buffer.byteLength(item);
      if (item && typeof item === 'object') {
        if (ancestors.has(item)) throw new TypeError();
        ancestors.add(item);
        if (Array.isArray(item) && item.length > nodes) return false;
        for (const key of Object.keys(item)) {
          if (!Array.isArray(item)) remaining -= Buffer.byteLength(key);
          if (!check((item as Record<string, unknown>)[key], depth + 1)) return false;
        }
        ancestors.delete(item);
      }
      return remaining >= 0;
    }
    if (!check(value, 0)) return large();
    const bytes = Buffer.byteLength(JSON.stringify(value));
    const extra =
      value.effect === 'unknown'
        ? Buffer.byteLength(JSON.stringify(value.evidenceRef ?? ''))
        : value.outcome.status === 'success'
          ? 0
          : Buffer.byteLength(JSON.stringify(value.outcome.error));
    return 2 * bytes + extra > payloadBudget ? large() : value;
  } catch {
    return invalid();
  }
}
