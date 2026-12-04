import pino from 'pino';
import type { DestinationStream } from 'pino';
import type { JsonValue, LoggerPort } from '@saturn-universe/core';
import { redactExportValue } from '@saturn-universe/protocol/host-bootstrap';
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, writeSync } from 'node:fs';
import path from 'node:path';

export { redactExportValue };

export function openHostDiagnostics(directory: string) {
  const filename = path.join(directory, 'host-diagnostics.jsonl');
  let file: number | undefined;
  let size = 0;
  try {
    const existing = lstatSync(filename, { throwIfNoEntry: false });
    if (!existing || (existing.isFile() && existing.nlink === 1)) {
      file = openSync(
        filename,
        constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      const stat = fstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1) {
        closeSync(file);
        file = undefined;
      } else {
        size = stat.size;
      }
    }
  } catch {
    if (file !== undefined) closeSync(file);
    file = undefined;
  }
  return {
    destination: {
      write(line: string) {
        if (file === undefined) return process.stderr.write(line);
        try {
          const bytes = Buffer.byteLength(line);
          if (size + bytes > 1024 * 1024) {
            ftruncateSync(file, 0);
            size = 0;
          }
          size += writeSync(file, line);
        } catch {
          process.stderr.write(line);
        }
        return true;
      },
    },
    close() {
      if (file !== undefined) closeSync(file);
      file = undefined;
    },
  };
}

export function createHostLogger(
  secrets: readonly string[],
  destination: DestinationStream = process.stderr,
): LoggerPort {
  const log = pino({ base: null, timestamp: pino.stdTimeFunctions.isoTime }, destination);
  const redact = (text: string): string => (redactExportValue(text, secrets) as string).slice(0, 4096);
  const sanitize = (value: JsonValue, depth = 0): JsonValue => {
    if (typeof value === 'string') return redact(value);
    if (value === null || typeof value !== 'object') return value;
    if (depth >= 4) return '[TRUNCATED]';
    if (Array.isArray(value)) return value.slice(0, 32).map((item) => sanitize(item, depth + 1));
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 32)
        .map(([key, item]) => [
          redact(key),
          /auth|api.?key|token|secret|password|cookie|headers|arguments|input|output/i.test(key)
            ? '[REDACTED]'
            : sanitize(item, depth + 1),
        ]),
    );
  };
  return {
    info(fields, message) {
      log.info(sanitize(fields), redact(message));
    },
    error(fields, message) {
      log.error(sanitize(fields), redact(message));
    },
  };
}
