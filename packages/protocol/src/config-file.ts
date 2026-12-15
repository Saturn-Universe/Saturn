import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const windowsReplaceRetryMs = [25, 50, 100, 200] as const;

async function replaceConfigFile(temporary: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, target);
      return;
    } catch (error) {
      const wait = windowsReplaceRetryMs[attempt];
      // A Windows reader can briefly prevent replacing the target file.
      if (
        process.platform !== 'win32' ||
        (error as NodeJS.ErrnoException).code !== 'EPERM' ||
        wait === undefined
      ) {
        throw error;
      }
      await delay(wait);
    }
  }
}

export async function atomicWriteText(target: string, data: string, mode: number): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  const file = await open(temporary, 'wx', mode);
  try {
    try {
      await file.writeFile(data, 'utf8');
      if (process.platform !== 'win32') await file.chmod(mode);
    } finally {
      await file.close();
    }
    await replaceConfigFile(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

const SQLITE_BUSY = 5;
const sqlitePrimaryCodeMask = 0xff;

export async function withSqliteWriteLock<T>(
  filename: string,
  timeoutError: () => Error,
  update: () => Promise<T>,
): Promise<T> {
  const { DatabaseSync } = await import('node:sqlite');
  const lock = new DatabaseSync(filename, { timeout: 0 });
  const deadline = performance.now() + 4_000;
  try {
    // Keep the lock file's identity stable. The transaction provides the lock without storing config data.
    for (;;) {
      try {
        lock.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        const { code, errcode } = error as { code?: string; errcode?: number };
        if (
          code !== 'ERR_SQLITE_ERROR' ||
          errcode === undefined ||
          (errcode & sqlitePrimaryCodeMask) !== SQLITE_BUSY
        )
          throw error;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw timeoutError();
        await delay(Math.min(40, remaining));
      }
    }
    return await update();
  } finally {
    lock.close();
  }
}
