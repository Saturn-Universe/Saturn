import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { RunId, SessionId } from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { expect, it } from 'vitest';
import {
  formatProviderCatalog,
  parseProviderCatalog,
  resolveRunDefaults,
} from '../apps/runtime-host/src/provider-catalog.js';
import { Sqlite } from '../packages/storage/src/driver.js';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import { callItem, modelFixture, nativeResponse } from './fixtures/responses-fixtures.js';

const runCli = promisify(execFile);

it(
  'records the field behind unsupported_capability in the host diagnostics file',
  { timeout: 15000 },
  async () => {
    const cwd = await mkdtemp(path.resolve('.tmp/model-capability-diagnostics-'));
    const fixture = await modelFixture(() => ({ response: nativeResponse() }));
    const { startHost, hostCommand, until } = await import(
      pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
    );
    const configPath = path.join(cwd, 'config.toml');
    const capabilities = fixture.profile.models.fixed!;
    const model = { providerId: 'fixture', modelId: 'fixed', profileRef: 'fixture@1' };
    await writeFile(
      configPath,
      formatProviderCatalog(
        parseProviderCatalog({
          version: 1,
          default_profile: 'fixture',
          profiles: {
            fixture: {
              provider_id: model.providerId,
              revision: '1',
              codec_version: 1,
              base_url: fixture.baseURL,
              model_id: model.modelId,
              credential_ref: 'env:DIAGNOSTICS_FIXTURE_KEY',
              capabilities: {
                ...capabilities,
                responses: { ...capabilities.responses, assistantPhase: 'not_emitted' },
              },
            },
          },
        }),
      ),
    );
    const env = {
      ...fixtureProcessEnvironment(),
      SATURN_HOME: cwd,
      DIAGNOSTICS_FIXTURE_KEY: 'synthetic-capability-key',
    };
    const host = startHost(cwd, configPath, env, new Set());
    const send = (command: object) => hostCommand(cwd, command);
    try {
      await host.ready;
      const { workspaceId } = await send({ type: 'workspace.create', rootUri: pathToFileURL(cwd).href });
      const { sessionId } = await send({ type: 'session.create', workspaceId, title: 'Capability fixture' });
      const { runId } = await send({
        type: 'run.submit',
        input: { workspaceId, sessionId, content: [{ type: 'text', text: 'Start' }], config: {} },
      });
      const log = path.join(workspaceDataDir(cwd, env), 'host-diagnostics.jsonl');
      const diagnostic = await until(
        async () =>
          (await readFile(log, 'utf8'))
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => JSON.parse(line))
            .find((row) => row.runId === runId && row.code === 'unsupported_capability'),
        Boolean,
        5000,
      );
      expect(diagnostic).toMatchObject({
        msg: 'Model attempt failed',
        reason: expect.stringContaining('assistantPhase'),
      });
      await send({ type: 'host.shutdown' });
      expect(await host.exited).toBe(0);
    } finally {
      if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill();
      await host.exited;
      await fixture.close();
    }
  },
);

it(
  'preserves the retry sequence, exact usage, and legacy estimated events through SQLite replay',
  { timeout: 35000 },
  async () => {
    const cwd = await mkdtemp(path.resolve('.tmp/core-stability-hotfix-'));
    let usageAttempts = 0;
    let strictAttempts = 0;
    let deadlineAttempts = 0;
    let reportedAttempts = 0;
    const fixture = await modelFixture((body) => {
      const text = JSON.stringify(body.input);
      if (text.includes('STRICT_CAP_FIXTURE')) {
        strictAttempts++;
        return {
          status: 500,
          response: { error: { code: 'server_error' } },
          headers: { 'retry-after': '0' },
        };
      }
      if (text.includes('RETRY_DEADLINE_FIXTURE')) {
        deadlineAttempts++;
        return {
          status: 429,
          response: { error: { code: 'rate_limit_exceeded' } },
          headers: { 'retry-after': '15' },
        };
      }
      if (text.includes('REPORTED_FAILURE_FIXTURE')) {
        if (++reportedAttempts === 1)
          return {
            status: 500,
            response: {
              error: { code: 'server_error' },
              usage: { input_tokens: 11, output_tokens: 3 },
            },
            headers: { 'retry-after': '0' },
          };
        return { response: nativeResponse() };
      }
      usageAttempts++;
      if (usageAttempts <= 17)
        return {
          response: nativeResponse(
            [callItem('read_file', '{"path":"config.toml"}', `read-${usageAttempts}`)],
            {
              usage:
                usageAttempts === 17
                  ? { input_tokens: 3900, output_tokens: 5884, total_tokens: 9784 }
                  : { input_tokens: 40000, output_tokens: 2500, total_tokens: 42500 },
            },
          ),
        };
      if (usageAttempts === 18)
        return {
          chunks: (async function* () {
            yield '{';
            await delay(750);
          })(),
        };
      return { disconnect: true };
    });
    const env = {
      ...fixtureProcessEnvironment(),
      SATURN_HOME: cwd,
      STABILITY_FIXTURE_KEY: 'synthetic-stability-key',
    };
    const configPath = path.join(cwd, 'config.toml');
    const model = { providerId: 'fixture', modelId: 'fixed', profileRef: 'fixture@2' };
    const defaults = { model_idle_timeout_ms: 250, model_total_timeout_ms: 2000 };
    await writeFile(
      configPath,
      formatProviderCatalog(
        parseProviderCatalog({
          version: 1,
          default_profile: 'fixture',
          run_defaults: defaults,
          profiles: {
            fixture: {
              provider_id: model.providerId,
              revision: '2',
              codec_version: 2,
              base_url: fixture.baseURL,
              model_id: model.modelId,
              credential_ref: 'env:STABILITY_FIXTURE_KEY',
              capabilities: {
                ...fixture.profile.models.fixed,
                contextWindow: 1000000,
                maxOutputTokens: 384000,
              },
            },
          },
        }),
      ),
    );
    const { startHost, hostCommand, until, facts } = await import(
      pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
    );
    const host = startHost(cwd, configPath, env, new Set());
    const send = (command: object) => hostCommand(cwd, command);
    const reported = { inputTokens: 643900, outputTokens: 45884, unknownUsageRequests: 3 };
    try {
      await host.ready;
      const { workspaceId } = await send({ type: 'workspace.create', rootUri: pathToFileURL(cwd).href });
      async function submit(
        text: string,
        limits: Partial<ReturnType<typeof resolveRunDefaults>['limits']> = {},
      ) {
        const { sessionId } = await send({ type: 'session.create', workspaceId, title: text });
        const { runId } = await send({
          type: 'run.submit',
          input: {
            workspaceId,
            sessionId,
            content: [{ type: 'text', text }],
            config: {
              limits: { ...resolveRunDefaults(model, defaults).limits, ...limits },
              continuation: { enabled: false },
              retry: { modelMaxAttemptsPerCall: 3 },
            },
          },
        });
        return { runId: runId as RunId, sessionId: sessionId as SessionId };
      }
      const waitFor = (runId: RunId, status: string) =>
        until(
          () => send({ type: 'run.query', runId }),
          (result: { status: string }) => result.status === status,
          15000,
        );
      const { runId, sessionId } = await submit('EXACT_USAGE_FIXTURE');
      const strict = await submit('STRICT_CAP_FIXTURE', { maxTotalTokens: 200_000 });
      const charged = await submit('REPORTED_FAILURE_FIXTURE');
      const [, capped] = await Promise.all([
        waitFor(runId, 'failed'),
        waitFor(strict.runId, 'failed'),
        waitFor(charged.runId, 'completed'),
      ]);
      // This 429 cools the shared credential for 15s. Exercise the short deadline after the other runs.
      const deadline = await submit('RETRY_DEADLINE_FIXTURE', { wallTimeMs: 5000 });
      await waitFor(deadline.runId, 'failed');
      expect(usageAttempts).toBe(20);
      expect(strictAttempts).toBe(1);
      expect(deadlineAttempts).toBe(1);
      expect(reportedAttempts).toBe(2);
      expect(capped).toMatchObject({
        reservedTokens: 0,
        unknownUsageRequests: 1,
        chargedUsage: { inputTokens: 0, outputTokens: 0 },
        unknownUsageTokens: expect.any(Number),
      });
      expect(Object.values(capped.turnResults)).toContainEqual(
        expect.objectContaining({
          reason: 'limit',
          budget: expect.objectContaining({ resource: 'tokens', triggeredByUnknownUsage: true }),
        }),
      );
      expect(await send({ type: 'session.usage', sessionId })).toMatchObject({
        total: { ...reported, requests: 20 },
      });
      expect(await send({ type: 'session.usage', sessionId: charged.sessionId })).toMatchObject({
        total: {
          inputTokens: 31,
          outputTokens: 13,
          unknownUsageRequests: 0,
          requests: 2,
        },
      });
      const eventFacts = facts(cwd, env) as {
        event_type: string;
        run_id: string;
        payload: Record<string, unknown>;
      }[];
      expect(
        eventFacts
          .filter((event) => event.run_id === runId && event.event_type === 'model.requested')
          .slice(-3)
          .map((event) => (event.payload.request as { maxOutputTokens: number }).maxOutputTokens),
      ).toEqual([131_072, 131_072, 131_072]);

      const entry = path.resolve('apps/cli/dist/index.js');
      const query = await runCli(process.execPath, [entry, 'query', runId, '--timeline'], { cwd, env }).catch(
        (error: unknown) => {
          expect(error).toMatchObject({ code: 4, stdout: expect.any(String) });
          return error as { stdout: string };
        },
      );
      const failures = query.stdout.split(/\r?\n/).filter((line) => line.includes('model.failed'));
      expect(failures).toMatchObject([
        expect.stringContaining('timeout (awaiting_first_frame)'),
        expect.stringMatching(/transport \((?:UND_ERR_SOCKET|ECONNRESET)\)/),
        expect.stringMatching(/transport \((?:UND_ERR_SOCKET|ECONNRESET)\)/),
      ]);
      const diagnostics = (
        await readFile(path.join(workspaceDataDir(cwd, env), 'host-diagnostics.jsonl'), 'utf8')
      )
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));
      expect(
        diagnostics.filter((row) => row.runId === runId && row.msg === 'Model attempt failed'),
      ).toMatchObject([
        {
          code: 'timeout',
          requestId: expect.any(String),
          phase: 'awaiting_first_frame',
          elapsedMs: expect.any(Number),
        },
        ...[2, 3].map((attempt) => ({
          attempt,
          code: 'transport',
          requestId: expect.any(String),
          phase: 'awaiting_headers',
          elapsedMs: expect.any(Number),
          underlyingCode: expect.stringMatching(/^(?:UND_ERR_SOCKET|ECONNRESET)$/),
        })),
      ]);
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          runId: deadline.runId,
          reason: 'retry_delay_reaches_deadline',
          retryAfterMs: 15000,
          delayMs: expect.any(Number),
          remainingMs: expect.any(Number),
        }),
      );
      await send({ type: 'host.shutdown' });
      expect(await host.exited).toBe(0);

      // Simulate an older installation by putting the historical estimates back into its EventLog.
      const filename = path.join(workspaceDataDir(cwd, env), 'runtime.sqlite');
      const db = new Sqlite(filename);
      try {
        db.exec('DROP TRIGGER events_no_update');
        const replace = db.prepare(
          'UPDATE events SET payload_json=json_set((SELECT d.payload_json FROM events_decoded d WHERE d.position=events.position), ?, json(?)) WHERE run_id=? AND event_type=?',
        );
        replace.run(
          '$.chargedUsage',
          JSON.stringify({ accuracy: 'estimated', inputTokens: 20, outputTokens: 384000 }),
          runId,
          'model.failed',
        );
        const legacy = JSON.stringify({ accuracy: 'estimated', inputTokens: 643960, outputTokens: 1197884 });
        replace.run('$.usage', legacy, runId, 'run.failed');
        replace.run('$.usage', legacy, runId, 'turn.failed');
        db.exec(
          "CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END",
        );
        db.exec("UPDATE checkpoints SET projection_version=11 WHERE projection_name='core'");
      } finally {
        db.close();
      }
      const reopened = await openSqliteStore({ filename, instanceId: 'stability-replay' });
      try {
        expect(await reopened.sessionUsage(sessionId)).toMatchObject({ total: reported });
        expect(await reopened.stateReader.run(runId)).toMatchObject({
          unknownUsageRequests: 3,
          reservedTokens: 0,
          chargedUsage: { inputTokens: 643900, outputTokens: 45884, accuracy: 'reported' },
        });
        const { turns } = await reopened.runDetails(runId);
        expect(await reopened.stateReader.turnResult(turns[0]!.id)).toMatchObject({
          usage: { inputTokens: 643900, outputTokens: 45884, accuracy: 'reported' },
        });
        expect(
          (await reopened.stateReader.modelAttempts(turns[0]!.id))
            .slice(-3)
            .map((attempt) => attempt.status === 'failed' && attempt.chargedUsage),
        ).toEqual([undefined, undefined, undefined]);
      } finally {
        await reopened.close();
      }
    } finally {
      if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill();
      await host.exited;
      await fixture.close();
    }
  },
);
