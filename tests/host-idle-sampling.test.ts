// Opt in with SATURN_HOST_IDLE_SAMPLE_MS=600000 after building the workspace.
import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { terminalLease } from '../apps/cli/dist/client.js';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import { callItem, modelFixture, nativeResponse, sseResponse } from './fixtures/responses-fixtures.js';
const { hostCommand, until } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
);
const { observeHost } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-observer.mjs')).href
);
const sampleIdleMs = Number(process.env.SATURN_HOST_IDLE_SAMPLE_MS ?? 0);

it.runIf(sampleIdleMs > 0)(
  'samples five offline idle Host states concurrently',
  async () => {
    const reports = await Promise.all(
      ['empty', 'completed', 'cancelled', 'disconnect', 'paused'].map(async (state) => {
        const root = await mkdtemp(path.resolve('.tmp/idle-sample-'));
        const fixture = await modelFixture((body) => {
          const response =
            state === 'paused' ? nativeResponse([callItem('counter', '{"delta":1}')]) : nativeResponse();
          return {
            delayMs: state === 'cancelled' ? 2000 : 0,
            ...(body.stream ? { sse: true, text: sseResponse(response) } : { response }),
          };
        });
        const file = path.join(root, 'host.toml');
        await writeFile(
          file,
          [
            'version=1',
            'default_profile="local/fixed"',
            '[providers.local]',
            'protocol="openai-responses"',
            'base_url=' + JSON.stringify(fixture.baseURL),
            'credential_ref="none"',
            'models=["fixed"]',
            '[counter]',
            'approval="ask"',
            '[run_defaults]',
            'permission_mode="default"',
          ].join('\n'),
        );
        const child = spawn(
          process.execPath,
          [
            '--import',
            pathToFileURL(path.resolve('tests/fixtures/host-idle-probe.mjs')).href,
            'apps/runtime-host/dist/index.js',
            root,
            '--config',
            file,
          ],
          {
            env: fixtureProcessEnvironment({ ...process.env, SATURN_HOME: path.join(root, 'private') }),
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          },
        );
        const owner = observeHost(child, new Set(), 30000);
        try {
          await owner.ready;
          if (state === 'disconnect') {
            const lease = terminalLease(root);
            await lease.attach(await hostCommand(root, { type: 'host.status' }));
            lease.close(false);
          } else if (state !== 'empty') {
            const { workspaceId } = await hostCommand(root, {
              type: 'workspace.create',
              rootUri: pathToFileURL(root).href,
            });
            const { sessionId } = await hostCommand(root, {
              type: 'session.create',
              workspaceId,
              title: 'Idle test',
            });
            const { runId } = await hostCommand(root, {
              type: 'run.submit',
              input: { workspaceId, sessionId, content: [{ type: 'text', text: 'fixture' }] },
            });
            if (state === 'cancelled') {
              await until(() => fixture.requests.length, Boolean);
              await hostCommand(root, { type: 'run.cancel', runId, reason: 'fixture' });
            }
            await until(
              () => hostCommand(root, { type: 'run.query', runId }),
              (run: { status: string }) => run.status === state,
            );
          }
          await delay(3000);
          owner.assertRunning();
          const report = once(child, 'message');
          child.send({ sampleIdleMs });
          const [result] = await report;
          owner.assertRunning();
          return { state, ...result };
        } finally {
          if (child.exitCode === null) child.kill();
          await owner.exited;
          await fixture.close();
        }
      }),
    );
    console.log(JSON.stringify(reports));
    expect(reports).toHaveLength(5);
  },
  sampleIdleMs + 90000,
);
