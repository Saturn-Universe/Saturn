import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { addAbortSignal, type Readable } from 'node:stream';
import { maxFrameBytes } from '@saturn-universe/protocol';
import { UsageError } from './cli-diagnostics.js';

interface PromptOptions {
  readonly text?: string;
  readonly 'text-file'?: string;
  readonly stdin?: boolean;
}

export const submissionPromptUsage = '请从 --text、--text-file 或 --stdin 中选择一种方式提供任务内容。';

export function submissionTooLarge(): UsageError {
  return new UsageError(
    `任务内容超过 Host 的请求大小上限（${maxFrameBytes / 1024 / 1024} MiB，含 JSON 编码）。请缩短内容后重试。`,
  );
}

export async function readSubmissionPrompt(options: PromptOptions, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  let text = options.text;
  if (options['text-file'] !== undefined) {
    const file = options['text-file'];
    try {
      if (!(await stat(file)).isFile()) throw unreadableFile();
      // A non-blocking open also covers a regular file replaced by a FIFO after stat on POSIX.
      const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
      try {
        const info = await handle.stat();
        if (!info.isFile()) throw unreadableFile();
        if (info.size > maxFrameBytes) throw submissionTooLarge();
        text = await readUtf8(handle.createReadStream({ signal }));
      } finally {
        await handle.close();
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof UsageError) throw error;
      throw unreadableFile();
    }
  } else if (options.stdin) {
    if (process.stdin.isTTY) throw new UsageError('--stdin 需要通过管道或重定向传入 UTF-8 文本。');
    try {
      text = await readUtf8(signal ? addAbortSignal(signal, process.stdin) : process.stdin);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof UsageError) throw error;
      throw new UsageError('无法读取标准输入。请检查管道或重定向后重试。');
    }
  }
  if (!text?.trim()) throw new UsageError('任务内容为空。请提供含有正文的文本。');
  if (Buffer.byteLength(JSON.stringify(text)) >= maxFrameBytes) throw submissionTooLarge();
  return text;
}

function unreadableFile(): UsageError {
  return new UsageError('无法读取 --text-file 指定的文件。请检查路径与读取权限，并使用普通文件。');
}

async function readUtf8(input: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > maxFrameBytes) throw submissionTooLarge();
    chunks.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, bytes));
  } catch {
    throw new UsageError('任务内容必须使用 UTF-8 编码。');
  }
}
