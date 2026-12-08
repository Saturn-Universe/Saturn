import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runBoundedHostProcess } from './execution-backend.js';
import { maxProcessOutputBytes, maxProcessOutputSpillBytes, ProcessOutput } from './process-output.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('ProcessOutput', () => {
  it('drains consecutive stdout and stderr chunks in arrival order when finishing', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'saturn-process-output-'));
    tempDirs.push(root);
    const output = new ProcessOutput(root, ['spill-order']);
    const prefix = Buffer.alloc(maxProcessOutputBytes, 0x41);
    const first = Buffer.from('stdout');
    const second = Buffer.from('stderr');

    output.append(prefix, 0);
    output.append(first, 0);
    output.append(second, 1);
    const capture = await output.finish();

    expect(capture).toMatchObject({
      truncated: true,
      totalBytes: prefix.length + first.length + second.length,
    });
    expect(capture.spillError).toBeUndefined();
    expect(capture.spillLimitExceeded).toBeUndefined();
    await expect(readFile(capture.spillPath!)).resolves.toEqual(Buffer.concat([prefix, first, second]));
  });

  it('keeps the first and last half of an oversized spill in arrival order', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'saturn-process-output-'));
    tempDirs.push(root);
    const output = new ProcessOutput(root, ['spill-limit']);

    const first = Buffer.alloc(maxProcessOutputBytes + 1, 0x41);
    output.append(first, 0);
    output.append(Buffer.alloc(maxProcessOutputSpillBytes + 1, 0x42), 0);
    const last = Buffer.from('last result retained');
    output.append(last, 1);
    const capture = await output.finish();

    expect(capture.spillLimitExceeded).toBeUndefined();
    expect(capture.spillOmittedBytes).toBe(first.length + 1 + last.length);
    expect(capture.spillError).toBeUndefined();
    const bytes = await readFile(capture.spillPath!);
    expect(bytes).toHaveLength(maxProcessOutputSpillBytes);
    expect(bytes.subarray(0, first.length).equals(first)).toBe(true);
    expect(
      bytes
        .subarray(first.length, -last.length)
        .equals(Buffer.alloc(bytes.length - first.length - last.length, 0x42)),
    ).toBe(true);
    expect(bytes.subarray(-last.length)).toEqual(last);
  });

  it('lets a command finish and keeps its final output after exceeding the spill budget', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'saturn-process-output-'));
    tempDirs.push(root);
    const result = await runBoundedHostProcess(
      process.execPath,
      ['-e', 'process.stdout.write(Buffer.alloc(12 * 1024 * 1024, 65)); process.stdout.write("FINISHED");'],
      root,
      new AbortController().signal,
      'none',
      new ProcessOutput(root, ['large-command']),
    );
    expect(result.outcome).toMatchObject({
      status: 'success',
      data: { exitCode: 0, spillOmittedBytes: 4 * 1024 * 1024 + 8 },
    });
    if (result.outcome.status !== 'success') throw Error('Command did not finish');
    const { spillPath } = result.outcome.data as { spillPath: string };
    const bytes = await readFile(spillPath);
    expect(bytes).toHaveLength(maxProcessOutputSpillBytes);
    expect(bytes.subarray(-8).toString()).toBe('FINISHED');
  });
});
