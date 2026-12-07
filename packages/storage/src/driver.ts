import { createRequire } from 'node:module';
import {
  decodeEventPayload,
  decodeProjectionPayload,
  packStoredJson,
  unpackStoredJson,
} from './stored-json.js';

export type Row = Record<string, string | number | bigint | null>;
export type SqlValue = string | number | bigint | Buffer | null;
export interface Statement {
  run(...values: SqlValue[]): { lastInsertRowid: number | bigint; changes: number };
  get(...values: SqlValue[]): Row | undefined;
  all(...values: SqlValue[]): Row[];
  iterate(...values: SqlValue[]): IterableIterator<Row>;
  safeIntegers(value?: boolean): Statement;
}
export interface Database {
  function<Args extends SqlValue[]>(
    name: string,
    options: { deterministic: boolean; varargs?: boolean; safeIntegers?: boolean },
    fn: (...args: Args) => SqlValue,
  ): void;
  prepare(sql: string): Statement;
  exec(sql: string): void;
  pragma(sql: string): unknown;
  readonly inTransaction: boolean;
  transaction<Args extends unknown[], T>(
    fn: (...args: Args) => T,
  ): {
    (...args: Args): T;
    immediate(...args: Args): T;
  };
  backup(destination: string): Promise<unknown>;
  serialize(): Buffer;
  close(): void;
}
// Both SQLite drivers support positional read statements. BLOBs use Uint8Array in node:sqlite.
export interface ReadDatabase {
  prepare(sql: string): {
    get(...values: SqlValue[]): Record<string, Row[string] | Uint8Array> | undefined;
    all(...values: SqlValue[]): Record<string, Row[string] | Uint8Array>[];
  };
}
const NativeSqlite = createRequire(import.meta.url)('better-sqlite3') as new (
  path: string | Buffer,
  options?: { readonly?: boolean; fileMustExist?: boolean },
) => Database;

export class Sqlite extends NativeSqlite {
  constructor(...args: ConstructorParameters<typeof NativeSqlite>) {
    super(...args);
    this.function('saturn_pack_json', { deterministic: true }, packStoredJson);
    this.function('saturn_unpack_json', { deterministic: true }, unpackStoredJson);
    this.function('saturn_decode_event', { deterministic: true }, decodeEventPayload);
    this.function('saturn_decode_projection', { deterministic: true }, decodeProjectionPayload);
  }
}
