import type { ToolObservation } from '@saturn-universe/core';
import { expect } from 'vitest';

// A foreground managed shell may yield a handle before its child exits. Never rerun the command.
export async function terminalManagedShellObservation(
  first: ToolObservation,
  readProcess: (id: string) => Promise<ToolObservation>,
): Promise<ToolObservation> {
  const data = first.outcome.data;
  if (!data || typeof data !== 'object' || !('status' in data) || data.status !== 'running') return first;
  expect(first.outcome.status).toBe('success');
  const id = data.process_id;
  if (typeof id !== 'string' || !id) throw new Error('Running shell did not return a process_id');
  let observation = first;
  try {
    await expect
      .poll(
        async () => {
          observation = await readProcess(id);
          return observation;
        },
        { timeout: 9000 },
      )
      .toMatchObject({
        effect: 'none',
        outcome: { data: { process_id: id, status: 'exited' } },
      });
  } catch (error) {
    if (process.platform === 'win32' && process.env.CI === 'true') {
      const last = observation.outcome.data as
        | {
            status?: string;
            exit_code?: number | null;
            stdout?: string;
            stderr?: string;
          }
        | undefined;
      console.info('Windows managed shell last observation', {
        processStatus: last?.status,
        exitCode: last?.exit_code,
        stdoutBytes: Buffer.byteLength(last?.stdout ?? ''),
        stderrBytes: Buffer.byteLength(last?.stderr ?? ''),
      });
    }
    throw error;
  }
  return observation;
}
