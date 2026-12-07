import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SessionExportPage } from '@saturn-universe/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CliError } from './cli-diagnostics.js';
import { defaultExportFilename, exportSessionToJsonl } from './export.js';

const sendCommand = vi.fn();

let tempDir: string | undefined;

afterEach(async () => {
  sendCommand.mockReset();
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe('session JSONL export', () => {
  it('merges main and worker records chronologically across paginated session.export pages and redacts secrets', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'saturn-export-'));
    let deepPayload: unknown = { token: 'deep-fixture-token', note: 'keep-this-note' };
    for (let depth = 0; depth < 15; depth++) deepPayload = { nested: deepPayload };
    sendCommand
      .mockResolvedValueOnce({
        sessionId: 'sess-12345678',
        through: '13' as SessionExportPage['through'],
        records: [
          {
            position: '10',
            ts: '2026-11-26T10:00:01.000Z',
            sessionId: 'sess-12345678',
            runId: 'run-1',
            agentId: 'agent-main',
            agentRole: 'main',
            memberId: 'main',
            kind: 'message.user.added',
            payload: {
              text: 'Use Bearer secret-bearer-token and https://alice:pass123@proxy.local:8080',
              headers: { Authorization: 'Bearer xyz', 'x-api-key': 'sk-proj-1234567890abcdef' },
              deepPayload,
            },
          },
          {
            position: '12',
            ts: '2026-11-26T10:00:03.000Z',
            sessionId: 'sess-12345678',
            runId: 'run-1',
            agentId: 'agent-main',
            agentRole: 'main',
            memberId: 'main',
            kind: 'message.assistant.added',
            payload: { text: 'Main done' },
          },
        ],
        nextAfter: '12',
      } satisfies SessionExportPage)
      .mockResolvedValueOnce({
        sessionId: 'sess-12345678',
        through: '13' as SessionExportPage['through'],
        records: [
          {
            position: '13',
            ts: '2026-11-26T10:00:02.000Z',
            sessionId: 'sess-12345678',
            runId: 'run-1',
            agentId: 'agent-worker',
            agentRole: 'worker',
            memberId: 'researcher',
            kind: 'tool.call.settled',
            payload: { token: 'tvly-abcdef1234567890', url: 'https://example.test' },
          },
        ],
      } satisfies SessionExportPage);

    const res = await exportSessionToJsonl({
      workdir: tempDir,
      sessionId: 'member-alias',
      outputPath: 'nested/out.jsonl',
      sendCommand,
    });

    expect(res.path).toBe(path.join(tempDir, 'nested', 'out.jsonl'));
    expect(res.sessionId).toBe('sess-12345678');
    expect(sendCommand.mock.calls.map(([command]) => command)).toEqual([
      { type: 'session.export', sessionId: 'member-alias', limit: 200 },
      { type: 'session.export', sessionId: 'member-alias', limit: 200, after: '12', through: '13' },
    ]);
    expect(res.count).toBe(3);
    expect(res.bytes).toBeGreaterThan(0);

    const raw = await readFile(res.path, 'utf8');
    const parsed = raw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(parsed.map((item) => item.ts)).toEqual([
      '2026-11-26T10:00:01.000Z',
      '2026-11-26T10:00:02.000Z',
      '2026-11-26T10:00:03.000Z',
    ]);
    expect(parsed[0]).toMatchObject({
      sessionId: 'sess-12345678',
      runId: 'run-1',
      agentId: 'agent-main',
      agentRole: 'main',
      memberId: 'main',
      kind: 'message.user.added',
    });
    expect(parsed[1]).toMatchObject({
      sessionId: 'sess-12345678',
      runId: 'run-1',
      agentId: 'agent-worker',
      agentRole: 'worker',
      memberId: 'researcher',
      kind: 'tool.call.settled',
    });
    expect(raw).not.toContain('secret-bearer-token');
    expect(raw).not.toContain('alice:pass123');
    expect(raw).not.toContain('sk-proj-1234567890abcdef');
    expect(raw).not.toContain('tvly-abcdef1234567890');
    expect(raw).not.toContain('deep-fixture-token');
    expect(raw).toContain('keep-this-note');
    expect(raw).toContain('[REDACTED]');
  });

  it.each(['changed session', 'changed snapshot', 'rejected IPC response'] as const)(
    'does not replace an existing export for %s',
    async (kind) => {
      tempDir = await mkdtemp(path.join(os.tmpdir(), 'saturn-export-'));
      const target = path.join(tempDir, 'session.jsonl');
      await writeFile(target, 'previous export\n', 'utf8');
      const sessionId = 'session-1';
      const record = {
        position: '1',
        sessionId,
        ts: '2026-11-26T10:00:01.000Z',
        runId: 'run-1',
        agentId: null,
        agentRole: 'main',
        kind: 'message.user.added',
        payload: { text: 'hello' },
      } as const;
      sendCommand.mockResolvedValueOnce({ sessionId, through: '2', records: [record], nextAfter: '1' });
      if (kind === 'rejected IPC response') {
        sendCommand.mockRejectedValueOnce(new CliError('INVALID_REPLY'));
      } else {
        sendCommand.mockResolvedValueOnce(
          kind === 'changed session'
            ? { sessionId: 'session-2', through: '2', records: [] }
            : { sessionId, through: '3', records: [] },
        );
      }

      await expect(
        exportSessionToJsonl({ workdir: tempDir, sessionId, outputPath: target, sendCommand }),
      ).rejects.toMatchObject({ code: 'INVALID_REPLY' });
      expect(sendCommand).toHaveBeenCalledTimes(2);
      expect(await readFile(target, 'utf8')).toBe('previous export\n');
    },
  );

  it('preserves an existing draft even when the exported session is empty', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'saturn-export-'));
    const target = path.join(tempDir, 'notes.md');
    await writeFile(target, 'keep this draft');
    sendCommand.mockResolvedValueOnce({ sessionId: 'test', through: '0', records: [] });
    await expect(
      exportSessionToJsonl({ workdir: tempDir, sessionId: 'test', outputPath: target, sendCommand }),
    ).rejects.toThrow('已存在');
    expect(await readFile(target, 'utf8')).toBe('keep this draft');
  });

  it('builds default filenames with short session id and timestamp', () => {
    const name = defaultExportFilename('sess-abcdef987654', new Date(2026, 10, 26, 21, 30, 5));
    expect(name).toBe('saturn-export-sess-abc-20261126-213005.jsonl');
  });
});
