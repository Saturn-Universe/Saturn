import type { IsolatedToolModule } from '@saturn-universe/plugin-sdk';
import { once } from 'node:events';

// One call per process. stdout is exclusively the reply channel.
async function execute() {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const { entry, method, value, context } = JSON.parse(input);
  const module: IsolatedToolModule = (await import(entry)).default;
  const result =
    method === 'invoke'
      ? await module.invoke(value, context)
      : await module.reconcile!(context.executionKey, context, value);
  const reply = JSON.stringify({ result: result ?? null });
  if (Buffer.byteLength(reply) > 1024 * 1024) return 2;
  if (!process.stdout.write(reply)) await once(process.stdout, 'drain');
  return 0;
}
execute().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.exitCode = 1;
  },
);
