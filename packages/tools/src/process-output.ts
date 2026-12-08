import { createHash } from 'node:crypto';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';

export const maxProcessOutputBytes = 64 * 1024;
export const maxProcessOutputSpillBytes = 8 * 1024 * 1024;
const headBytes = 8 * 1024;
const tailBytes = maxProcessOutputBytes - headBytes;
const spillHeadBytes = maxProcessOutputSpillBytes / 2;
const spillTailBytes = maxProcessOutputSpillBytes - spillHeadBytes;
const spillDirectory = ['.saturn', 'tmp'] as const;

interface ProcessOutputCapture {
  stdout: string;
  stderr: string;
  truncated: boolean;
  totalBytes: number;
  totalLines: number;
  spillPath?: string;
  spillOmittedBytes?: number;
  /** Older process journals used this flag when output terminated the process. */
  spillLimitExceeded?: boolean;
  spillError?: string;
}

export function isProcessOutputPath(relative: string): boolean {
  const parts = relative.split(path.sep);
  return (
    parts.length === 3 &&
    parts[0] === spillDirectory[0] &&
    parts[1] === spillDirectory[1] &&
    /^saturn-output-[a-f0-9]{64}\.log$/.test(parts[2]!)
  );
}

/** Capture in the order that chunks arrive from the two pipes. */
export class ProcessOutput {
  private readonly root: string;
  private readonly key: readonly string[];
  private readonly head = Buffer.alloc(headBytes);
  private readonly headStreams = Buffer.alloc(headBytes);
  private readonly tail = Buffer.alloc(tailBytes);
  private readonly tailStreams = Buffer.alloc(tailBytes);
  private totalBytes = 0;
  private newlines = 0;
  private lastByte: number | undefined;
  private file?: FileHandle;
  private spillTail = Promise.resolve();
  private spillPath: string | undefined;
  private spillBytes = 0;
  private spillError?: string;

  constructor(root: string, key: readonly string[]) {
    this.root = root;
    this.key = key;
  }

  append(chunk: Buffer, stream: 0 | 1): Promise<void> | undefined {
    const before = this.totalBytes;
    const after = before + chunk.length;
    let pending: Promise<void> | undefined;
    if (after > maxProcessOutputBytes && !this.spillError) {
      if (before <= maxProcessOutputBytes) {
        const prefix = Buffer.concat([
          this.head.subarray(0, Math.min(before, headBytes)),
          this.tail.subarray(0, Math.max(0, before - headBytes)),
        ]);
        pending = this.enqueueSpill(chunk, prefix);
      } else {
        pending = this.enqueueSpill(chunk);
      }
    }
    for (let index = chunk.indexOf(10); index !== -1; index = chunk.indexOf(10, index + 1)) this.newlines++;
    this.lastByte = chunk.at(-1) ?? this.lastByte;
    this.totalBytes = after;

    const headLength = Math.max(0, Math.min(chunk.length, headBytes - before));
    if (headLength) {
      chunk.copy(this.head, before, 0, headLength);
      this.headStreams.fill(stream, before, before + headLength);
    }
    // The tail is a ring indexed by absolute output position after the head.
    const start = Math.max(headLength, chunk.length - tailBytes);
    if (start < chunk.length) {
      const cursor = (before + start - headBytes) % tailBytes;
      const count = Math.min(chunk.length - start, tailBytes - cursor);
      chunk.copy(this.tail, cursor, start, start + count);
      this.tailStreams.fill(stream, cursor, cursor + count);
      const remaining = chunk.length - start - count;
      if (remaining) {
        chunk.copy(this.tail, 0, start + count);
        this.tailStreams.fill(stream, 0, remaining);
      }
    }
    return pending;
  }

  private enqueueSpill(chunk: Buffer, prefix?: Buffer): Promise<void> {
    this.spillTail = this.spillTail.then(() => this.spill(chunk, prefix));
    return this.spillTail;
  }

  private async spill(chunk: Buffer, prefix?: Buffer): Promise<void> {
    if (this.spillError) return;
    try {
      if (prefix) {
        let directory = await realpath(this.root);
        for (const part of spillDirectory) {
          directory = path.join(directory, part);
          await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error;
          });
          if (!(await lstat(directory)).isDirectory() || path.relative(directory, await realpath(directory)))
            throw new Error('Workspace temporary directory must be a regular directory');
        }
        const id = createHash('sha256').update(JSON.stringify(this.key)).digest('hex');
        const filename = path.join(directory, 'saturn-output-' + id + '.log');
        this.file = await open(filename, 'wx+', 0o600);
        this.spillPath = filename;
        await this.writeSpill(prefix);
      }
      await this.writeSpill(chunk);
    } catch (error) {
      this.spillError = error instanceof Error ? error.message : String(error);
    }
  }

  private async writeSpill(chunk: Buffer): Promise<void> {
    const headLength = Math.min(chunk.length, Math.max(0, spillHeadBytes - this.spillBytes));
    if (headLength) await writeAll(this.file!, chunk.subarray(0, headLength), this.spillBytes);
    const tailStart = Math.max(headLength, chunk.length - spillTailBytes);
    if (tailStart < chunk.length) {
      const cursor = (this.spillBytes + tailStart - spillHeadBytes) % spillTailBytes;
      const first = Math.min(chunk.length - tailStart, spillTailBytes - cursor);
      await writeAll(this.file!, chunk.subarray(tailStart, tailStart + first), spillHeadBytes + cursor);
      if (tailStart + first < chunk.length)
        await writeAll(this.file!, chunk.subarray(tailStart + first), spillHeadBytes);
    }
    this.spillBytes += chunk.length;
  }

  async finish(): Promise<ProcessOutputCapture> {
    await this.spillTail;
    try {
      const cursor = Math.max(0, this.spillBytes - spillHeadBytes) % spillTailBytes;
      if (!this.spillError && this.file && this.spillBytes > maxProcessOutputSpillBytes && cursor) {
        const tail = Buffer.allocUnsafe(spillTailBytes);
        for (let offset = 0; offset < tail.length; ) {
          const { bytesRead } = await this.file.read(
            tail,
            offset,
            tail.length - offset,
            spillHeadBytes + offset,
          );
          if (!bytesRead) throw new Error('Unexpected end of process output spill');
          offset += bytesRead;
        }
        await writeAll(this.file, tail.subarray(cursor), spillHeadBytes);
        await writeAll(this.file, tail.subarray(0, cursor), spillHeadBytes + tail.length - cursor);
      }
    } catch (error) {
      this.spillError = error instanceof Error ? error.message : String(error);
    }
    try {
      await this.file?.close();
    } catch (error) {
      this.spillError ??= error instanceof Error ? error.message : String(error);
    }
    if (this.spillError && this.spillPath) {
      await unlink(this.spillPath).catch(() => {});
      this.spillPath = undefined;
    }

    const headLength = Math.min(this.totalBytes, headBytes);
    const tailLength = Math.min(Math.max(0, this.totalBytes - headBytes), tailBytes);
    const truncated = this.totalBytes > maxProcessOutputBytes;
    const cursor = truncated ? (this.totalBytes - headBytes) % tailBytes : 0;
    const head = separateStreams(this.head, this.headStreams, 0, headLength);
    const tail = separateStreams(this.tail, this.tailStreams, cursor, tailLength);
    const inline = (stream: 0 | 1) => {
      const first = head[stream];
      const last = tail[stream];
      if (truncated && first.length && last.length)
        return first.toString('utf8') + '\n… (truncated)\n' + last.toString('utf8');
      return Buffer.concat([first, last]).toString('utf8');
    };
    return {
      stdout: inline(0),
      stderr: inline(1),
      truncated,
      totalBytes: this.totalBytes,
      totalLines: this.newlines + (this.lastByte !== undefined && this.lastByte !== 10 ? 1 : 0),
      ...(this.spillPath ? { spillPath: this.spillPath } : {}),
      ...(this.spillPath && this.spillBytes > maxProcessOutputSpillBytes
        ? { spillOmittedBytes: this.spillBytes - maxProcessOutputSpillBytes }
        : {}),
      ...(this.spillError ? { spillError: this.spillError } : {}),
    };
  }
}

async function writeAll(file: FileHandle, bytes: Buffer, position: number) {
  for (let offset = 0; offset < bytes.length; ) {
    const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, position + offset);
    if (!bytesWritten) throw new Error('Could not write process output spill');
    offset += bytesWritten;
  }
}

function separateStreams(bytes: Buffer, streams: Buffer, start: number, length: number) {
  const parts: [Buffer[], Buffer[]] = [[], []];
  for (let offset = 0; offset < length; ) {
    const index = (start + offset) % bytes.length;
    const stream = streams[index] as 0 | 1;
    const bound = Math.min(bytes.length, index + length - offset);
    const change = streams.indexOf(1 - stream, index);
    const end = change === -1 ? bound : Math.min(change, bound);
    parts[stream].push(bytes.subarray(index, end));
    offset += end - index;
  }
  return [Buffer.concat(parts[0]), Buffer.concat(parts[1])] as const;
}
