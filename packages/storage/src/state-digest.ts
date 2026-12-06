import { createHash } from 'node:crypto';

// Feed canonical JSON in bounded pieces. A complete ProjectionState can exceed
// V8's string limit while every individual property remains representable.
export function stateDigest(value: unknown): string {
  const hash = createHash('sha256');
  let pending = '';
  function append(text: string) {
    pending += text;
    if (pending.length >= 64 * 1024) {
      hash.update(pending);
      pending = '';
    }
  }
  function visit(item: unknown) {
    if (Array.isArray(item)) {
      append('[');
      for (let i = 0; i < item.length; i++) {
        if (i) append(',');
        visit(item[i]);
      }
      append(']');
    } else if (item !== null && typeof item === 'object') {
      const object = item as Record<string, unknown>;
      append('{');
      let first = true;
      for (const key of Object.keys(object).sort()) {
        if (object[key] === undefined) continue;
        if (!first) append(',');
        first = false;
        append(JSON.stringify(key) + ':');
        visit(object[key]);
      }
      append('}');
    } else if (item !== undefined) append(JSON.stringify(item));
  }
  visit(value);
  return hash.update(pending).digest('hex');
}
