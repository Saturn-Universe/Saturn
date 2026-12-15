import { isDeepStrictEqual } from 'node:util';
import { parse } from 'smol-toml';
import { z } from 'zod';

const keys = ['default_concurrency', 'max_concurrency'] as const;
export type TeamSettings = Partial<Record<(typeof keys)[number], number | undefined>>;

// The undo record contains offsets and replaced integer literals only, never TOML or secrets.
export const undoSchema = z
  .array(
    z.strictObject({
      start: z.number().int().nonnegative(),
      length: z.number().int().nonnegative(),
      original: z.string().regex(/^(?:\+?[0-9][0-9_]*)?$/),
    }),
  )
  .max(3);

export function undoTeamEdit(text: string, edits: z.infer<typeof undoSchema>) {
  for (const { start, length, original } of [...edits].reverse()) {
    text = text.slice(0, start) + original + text.slice(start + length);
  }
  return text;
}

export function editTeamSettings(text: string, ref: string, changes: TeamSettings) {
  const expected = parse(text);
  const modes = (expected.modes ??= Object.create(null)) as Record<string, Record<string, unknown>>;
  const mode = (modes[ref] ??= Object.create(null));
  const team = (mode.team ??= Object.create(null)) as TeamSettings;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/(?<=\n)/);
  const edits: z.infer<typeof undoSchema> = [];
  const section = lines.findIndex((line) => {
    const match = /^\s*\[\s*modes\s*\.\s*["']([^"']+)["']\s*\.\s*team\s*\]\s*(?:#.*)?$/.exec(line.trimEnd());
    return match?.[1] === ref;
  });
  const remaining = new Set(keys.filter((k) => changes[k] !== undefined && changes[k] !== team[k]));
  let result = '';
  function replace(original: string, value: string) {
    edits.push({ start: result.length, length: value.length, original });
    result += value;
  }
  let inside = false;
  for (const [index, line] of lines.entries()) {
    if (/^\s*\[/.test(line)) inside = index === section;
    const match = inside && /^(\s*(default_concurrency|max_concurrency)\s*=\s*)(\+?\d[\d_]*)/.exec(line);
    const key = match && (match[2] as (typeof keys)[number]);
    if (match && key && remaining.delete(key)) {
      result += match[1];
      replace(match[3]!, String(changes[key]));
      result += line.slice(match[0].length);
    } else result += line;
    if (index === section) {
      let added = '';
      for (const k of remaining)
        if (team[k] === undefined) {
          added += k + ' = ' + changes[k] + newline;
          remaining.delete(k);
        }
      if (added) replace('', (line.endsWith('\n') ? '' : newline) + added);
    }
  }
  if (section < 0 && remaining.size) {
    let added =
      (text.endsWith('\n') ? '' : newline) + newline + '[modes.' + JSON.stringify(ref) + '.team]' + newline;
    for (const key of remaining) added += key + ' = ' + changes[key] + newline;
    replace('', added);
  }
  Object.assign(team, changes);
  // A header-looking line in a multiline value or an unsupported inline table must fail closed.
  if (!isDeepStrictEqual(expected, parse(result))) throw new Error('Unsupported team configuration layout');
  return { text: result, edits };
}
