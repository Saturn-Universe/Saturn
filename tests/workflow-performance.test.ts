import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import {
  callItem,
  modelFixture,
  nativeResponse,
  reasoningItem,
  textItem,
} from './fixtures/responses-fixtures.js';

const { facts } = await import(pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href);
const workloads = ['short', 'files', 'history'] as const;
type Workload = (typeof workloads)[number];

async function sample(cliEntry: string) {
  const root = await mkdtemp(path.resolve('.tmp/workflow-bench-'));
  const home = path.join(root, 'home');
  let workload: Workload = 'short';
  let requestCount = 0;
  const fixture = await modelFixture(() => {
    const round = requestCount++;
    const marker = 'BENCH_DONE_' + workload;
    if (workload !== 'files' || round === 32) return { response: nativeResponse([textItem(marker)]) };
    return {
      response: nativeResponse([
        { ...reasoningItem(), id: 'rs_' + round, encrypted_content: '12345678'.repeat(512) },
        callItem('read_file', JSON.stringify({ path: 'sample.txt' }), 'call_' + round),
      ]),
    };
  });
  await mkdir(home);
  await writeFile(path.join(root, 'sample.txt'), 'LOCAL_FILE_OK\n' + 'example line\n'.repeat(75));
  await writeFile(
    path.join(home, 'config.toml'),
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'fixture',
        workspace_tools: true,
        profiles: {
          fixture: {
            provider_id: 'fixture',
            revision: '1',
            codec_version: 1,
            base_url: fixture.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:WORKFLOW_FIXTURE_KEY',
            capabilities: fixture.profile.models.fixed,
          },
        },
      }),
    ),
  );
  const started = performance.now();
  const child = spawn(process.execPath, [cliEntry], {
    cwd: root,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...fixtureProcessEnvironment(), SATURN_HOME: home, WORKFLOW_FIXTURE_KEY: 'local-test-key' },
  });
  const exited = new Promise<void>((resolve, reject) => {
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error('CLI exit ' + code))));
    child.once('error', reject);
  });
  void exited.catch(() => {});
  let output = '';
  let stderr = '';
  let wake: (() => void) | undefined;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
    wake?.();
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  async function waitFor(pattern: RegExp) {
    const until = performance.now() + 60000;
    while (!pattern.test(output)) {
      const remaining = until - performance.now();
      if (remaining <= 0 || child.exitCode !== null)
        throw new Error('Missing ' + pattern + ' ' + output.slice(-1300) + ' ' + stderr.slice(-450));
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 50));
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
    }
    return performance.now();
  }
  try {
    const startup = (await waitFor(/saturn> /)) - started;
    const samples = [];
    let lastOutput = started;
    for (const kind of workloads) {
      workload = kind;
      requestCount = 0;
      output = '';
      const start = performance.now();
      child.stdin.write('Inspect the local file for the ' + kind + ' benchmark.\n');
      const first = (await waitFor(/\[Tool|BENCH_DONE_/)) - start;
      lastOutput = await waitFor(new RegExp('BENCH_DONE_' + kind));
      const final = lastOutput - start;
      await waitFor(/saturn> /);
      expect(requestCount).toBe(kind === 'files' ? 33 : 1);
      samples.push({ kind, first, final, requests: requestCount });
    }
    expect(JSON.stringify(fixture.requests.at(-1)?.body.input)).toContain('BENCH_DONE_files');
    child.stdin.end('/shutdown\n/exit\n');
    await exited;
    const events: {
      event_type: string;
      run_id: string;
      recorded_at: string;
      payload: { message?: { result?: { outcome?: { status: string; content: { text?: string }[] } } } };
    }[] = facts(root, { SATURN_HOME: home });
    const runs = events.filter((e) => e.event_type === 'run.started');
    expect(runs).toHaveLength(3);
    expect(events.filter((e) => e.event_type === 'run.completed')).toHaveLength(3);
    return {
      startup,
      coldTotal: lastOutput - started,
      samples: samples.map((s, i) => {
        const eventsForRun = events.filter((e) => e.run_id === runs[i]!.run_id);
        const tools = eventsForRun.filter((e) => e.event_type === 'tool.call.settled');
        expect(tools).toHaveLength(s.kind === 'files' ? 32 : 0);
        for (const event of tools) {
          const result = event.payload.message!.result!.outcome!;
          expect(result.status).toBe('success');
          expect(JSON.stringify(result.content)).toContain('LOCAL_FILE_OK');
        }
        const timestamps = (type: string) =>
          eventsForRun.filter((e) => e.event_type === type).map((e) => Date.parse(e.recorded_at));
        const requests = timestamps('model.requested');
        const responses = timestamps('model.responded');
        expect(requests).toHaveLength(s.requests);
        expect(responses).toHaveLength(s.requests);
        const modelMs = responses.reduce((total, t, j) => total + t - requests[j]!, 0);
        return {
          ...s,
          modelMs,
          tools: tools.length,
          runMs: timestamps('run.completed')[0]! - timestamps('run.started')[0]!,
        };
      }),
    };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end('/shutdown\n/exit\n');
      await exited.catch(() => {});
    }
    await fixture.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

it.skipIf(!process.env.SATURN_WORKFLOW_BENCH)(
  'measures cold boot and three sequential workflows through CLI stdout',
  async () => {
    const repetitions = Number(process.env.SATURN_BENCH_SAMPLES ?? 10);
    const current = { version: 'current', cli: path.resolve('apps/cli/dist/index.js') };
    const baseline = process.env.SATURN_BENCH_BASE_CLI;
    const builds = baseline ? [{ version: 'baseline', cli: path.resolve(baseline) }, current] : [current];
    for (let i = 0; i < repetitions; i++) {
      // Alternate A/B order to distribute page-cache and machine-load effects.
      for (const build of i % 2 ? [...builds].reverse() : builds) {
        const result = await sample(build.cli);
        console.info(
          'WORKFLOW_SAMPLE ' + JSON.stringify({ version: build.version, repetition: i + 1, ...result }),
        );
      }
    }
  },
  900000,
);
