import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import type { ToolContext } from '@saturn-universe/core';
import { createIsolatedTool } from './isolated-tool.js';

let dir: string, entry: string;
function ctx(signal = new AbortController().signal) {
  return {
    workspaceId: 'workspace' as ToolContext['workspaceId'],
    sessionId: 'session' as ToolContext['sessionId'],
    runId: 'run' as ToolContext['runId'],
    agentSessionId: 'agent-session' as ToolContext['agentSessionId'],
    agentId: 'agent' as ToolContext['agentId'],
    turnId: 'turn' as ToolContext['turnId'],
    attemptId: 'attempt' as ToolContext['attemptId'],
    workingDirectory: dir,
    executionKey: 'receipt',
    signal,
    logger: { info() {}, error() {} },
  } satisfies ToolContext;
}
beforeEach(async () => {
  dir = await mkdtemp(path.resolve('.tmp/tool-worker-'));
  entry = pathToFileURL(path.join(dir, 'handler.mjs')).href;
  await writeFile(
    new URL(entry),
    `
  import {appendFileSync,readFileSync} from 'node:fs';
  export default {
    async invoke(value,ctx){
      if(value==='hang')while(true){}
      if(value==='crash'){
        appendFileSync('receipt.txt',ctx.executionKey);
        process.exit(7);
      }
      return {effect:'none',outcome:{status:'success',content:[{type:'text',text:value==='big'?'x'.repeat(2**21):String(process.pid)+':'+String(process.env.PRIVATE_FIXTURE)}]}};
    },
    async reconcile(key){
      if(readFileSync('receipt.txt','utf8')===key)
        return {kind:'completed',evidenceRef:key,result:{toolCallId:'test',outcome:{status:'success',content:[]},effect:'applied'}};
    }
  };`,
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true, maxRetries: 4 });
});

it('keeps Host navigation and unrelated tools responsive and terminates hung workers', async () => {
  vi.stubEnv('PRIVATE_FIXTURE', 'never-export');
  const a = createIsolatedTool({ entry, timeoutMs: 5000 });
  const b = createIsolatedTool({ entry, timeoutMs: 5000 });
  const abort = new AbortController();
  const hung = a.handler.invoke('hang', ctx(abort.signal));
  const rejected = expect(hung).rejects.toMatchObject({ code: 'PLUGIN_CANCELLED' });
  const refresh = vi.fn();
  setImmediate(refresh);
  const result = await b.handler.invoke('ok', ctx());
  expect(refresh).toHaveBeenCalled();
  expect(a.handler.health().active).toBe(1);
  expect(JSON.stringify(result)).toContain(':undefined');
  expect(result.outcome).toMatchObject({
    status: 'success',
    content: [{ text: expect.not.stringMatching(new RegExp('^' + process.pid + ':')) }],
  });
  abort.abort();
  await rejected;
  expect(a.handler.health()).toMatchObject({ active: 0, failures: 1 });
  await expect(
    createIsolatedTool({ entry, timeoutMs: 150 }).handler.invoke('hang', ctx()),
  ).rejects.toMatchObject({ code: 'PLUGIN_TIMEOUT' });
  expect(b.handler.health()).toEqual({ active: 0, failures: 0 });
}, 12000);

it('bounds both directions and reconciles a crashed write with a fresh worker without replay', async () => {
  const first = createIsolatedTool({ entry, timeoutMs: 5000, reconcile: true });
  await expect(first.handler.invoke('x'.repeat(2 ** 21), ctx())).rejects.toMatchObject({
    code: 'PLUGIN_INPUT_LIMIT',
  });
  await expect(first.handler.invoke('big', ctx())).rejects.toMatchObject({ code: 'PLUGIN_OUTPUT_LIMIT' });
  await expect(first.handler.invoke('crash', ctx())).rejects.toMatchObject({ code: 'PLUGIN_EXIT' });
  first.dispose();
  const fresh = createIsolatedTool({ entry, timeoutMs: 5000, reconcile: true });
  await expect(fresh.handler.reconcile!('receipt', ctx(), 'crash')).resolves.toMatchObject({
    kind: 'completed',
    evidenceRef: 'receipt',
  });
  expect(await readFile(path.join(dir, 'receipt.txt'), 'utf8')).toBe('receipt');
  expect(fresh.handler.health().active).toBe(0);
}, 15000);
