import type { JsonValue } from '@saturn-universe/core';
import { maxToolImageBytes } from './tool-image.js';

export const modernVersion = '2026-07-28';
export const maxMessageBytes = 512 * 1024;
export const maxImageResultMessageBytes = Math.ceil(maxToolImageBytes / 3) * 4 + maxMessageBytes;
export type Fields = Record<string, JsonValue>;
export type RpcMessage = Fields & { jsonrpc: '2.0' };

export function object(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isImageToolResult(message: RpcMessage): boolean {
  const result = message.result;
  return (
    object(result) &&
    Array.isArray(result.content) &&
    result.content.some((part) => object(part) && part.type === 'image')
  );
}

export class McpError extends Error {
  readonly kind: 'auth_required' | 'forbidden' | 'http_error' | 'protocol_error';

  constructor(
    message: string,
    readonly rpcCode?: number,
    readonly httpStatus?: number,
    readonly stage?: string,
    readonly authScheme?: string,
    readonly errorCode?: string,
    readonly rpcErrorData?: JsonValue,
    readonly rpcErrorMessage?: string,
  ) {
    super(message);
    this.kind =
      httpStatus === 401
        ? 'auth_required'
        : httpStatus === 403
          ? 'forbidden'
          : httpStatus !== undefined && (httpStatus < 200 || httpStatus >= 300)
            ? 'http_error'
            : 'protocol_error';
  }
}

export function decodeMessage(text: string): RpcMessage {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new McpError('Invalid MCP JSON');
  }
  if (!object(value) || value.jsonrpc !== '2.0') throw new McpError('Invalid MCP envelope');
  return value as RpcMessage;
}

export function responseResult(message: RpcMessage, id: number, status?: number): Fields {
  if (
    message.id !== id ||
    'method' in message ||
    Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error')
  )
    throw new McpError('Invalid MCP response', undefined, status);
  if (object(message.error) && typeof message.error.code === 'number')
    throw new McpError(
      'MCP request failed',
      message.error.code,
      status,
      undefined,
      undefined,
      undefined,
      message.error.data,
      typeof message.error.message === 'string' ? message.error.message : undefined,
    );
  if (!object(message.result)) throw new McpError('Invalid MCP result', undefined, status);
  return message.result;
}

export interface McpTransport {
  version: string;
  changed: boolean;
  request(
    method: string,
    params: Fields,
    signal: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<Fields>;
  notify(method: string, params: Fields, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

export const clientInfo = { name: 'saturn', version: '1' };

export function requestMessage(version: string, id: number, method: string, params: Fields): RpcMessage {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params:
      version === modernVersion
        ? {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': version,
              'io.modelcontextprotocol/clientInfo': clientInfo,
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          }
        : params,
  };
}

export function encode(message: RpcMessage): string {
  const text = JSON.stringify(message);
  if (Buffer.byteLength(text) > maxMessageBytes) throw new McpError('MCP message exceeds the size limit');
  return text;
}

export function serverReply(message: RpcMessage): RpcMessage | undefined {
  if (typeof message.method !== 'string' || !('id' in message)) return;
  if (typeof message.id !== 'number' && typeof message.id !== 'string')
    throw new McpError('Invalid MCP server request id');
  return message.method === 'ping'
    ? { jsonrpc: '2.0', id: message.id, result: {} }
    : { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Unsupported client method' } };
}
