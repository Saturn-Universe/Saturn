import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { AuthError } from './cli-diagnostics.js';
import { chooseInTerminal, type ChoiceItem, type ChoicePrompt } from './choice-menu.js';

export interface AuthPrompt extends ChoicePrompt {
  close(): void;
}

export function terminalPrompt(input: NodeJS.ReadStream, output: NodeJS.WriteStream): AuthPrompt {
  let hidden = false;
  const display = new Writable({
    write(chunk, _encoding, callback) {
      if (hidden) callback();
      else output.write(chunk, callback);
    },
  });
  let cli: ReturnType<typeof createInterface> | undefined;
  let closed: AbortController;
  const open = () => {
    if (cli) return cli;
    const active = createInterface({ input, output: display, terminal: true, historySize: 0 });
    const signal = new AbortController();
    active.on('SIGINT', () => active.close());
    active.on('close', () => signal.abort());
    closed = signal;
    cli = active;
    return active;
  };
  const close = () => {
    cli?.close();
    cli = undefined;
  };
  const supportsPicker =
    input.isTTY &&
    output.isTTY &&
    process.env.TERM !== 'dumb' &&
    (output.columns || 80) >= 24 &&
    (output.rows || 24) >= 6;
  return {
    async question(label, secret = false) {
      const active = open();
      hidden = secret;
      if (secret) output.write(label);
      try {
        return (await active.question(secret ? '' : label, { signal: closed.signal })).trim();
      } catch {
        throw new AuthError('已取消设置。', 'USAGE');
      } finally {
        hidden = false;
        if (secret) output.write('\n');
      }
    },
    ...(supportsPicker
      ? {
          async choose(title: string, items: readonly ChoiceItem[]) {
            close();
            return (await chooseInTerminal(input, output, title, items))[0]!;
          },
          async chooseMany(title: string, items: readonly ChoiceItem[]) {
            close();
            return chooseInTerminal(input, output, title, items, true);
          },
        }
      : {}),
    close,
  };
}

export async function askChoice(
  prompt: AuthPrompt,
  print: (s: string) => void,
  title: string,
  labels: readonly string[],
  defaultIndex?: number,
) {
  if (!labels.length) throw new AuthError('当前没有可选择的项目。');
  if (prompt.choose) {
    return prompt.choose(
      title,
      labels.map((label, i) => ({
        label,
        ...(defaultIndex === i ? { detail: '默认' } : {}),
      })),
    );
  }
  print(title);
  labels.forEach((label, i) => print('  ' + (i + 1) + '. ' + label));
  for (;;) {
    const answer = await prompt.question('编号: ');
    const index = answer.trim() === '' && defaultIndex !== undefined ? defaultIndex : Number(answer) - 1;
    if (Number.isInteger(index) && index >= 0 && index < labels.length) return index;
    print('请选择列表中的编号。');
  }
}

export async function pickAction(title: string, labels: readonly string[]) {
  const prompt = terminalPrompt(process.stdin, process.stdout);
  try {
    return await askChoice(
      prompt,
      (line) => process.stdout.write(line + '\n'),
      title,
      labels.map((s) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')),
    );
  } finally {
    prompt.close();
  }
}
