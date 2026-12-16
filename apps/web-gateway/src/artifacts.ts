import { createHash } from 'node:crypto';
import {
  parseHostStatusResult,
  isEventPosition,
  parseSessionExportResult,
  parseSessionListResult,
} from '@saturn-universe/protocol';
import { exchangeHostCommand } from './ipc.js';
import { OrgError, type OrgStore } from './org-store.js';

interface Receipt {
  id: string;
  sessionId?: string;
  runId: string;
  memberId: string;
  files: readonly { name: string; sha256: string; size: number }[];
}
interface Ref {
  artifactId: string;
  sha256: string;
  byteLength: number;
  mediaType: string;
}
export interface ArtifactSource {
  list(root: string, signal: AbortSignal, session?: string): AsyncIterable<Receipt>;
  receipt(root: string, id: string, session: string): Promise<Receipt>;
  bytes(root: string, ref: Ref): Promise<Buffer>;
  chunks?(root: string, ref: Ref): AsyncIterable<Buffer>;
  putImage?(root: string, bytes: Buffer, mediaType: string): Promise<Ref>;
}
type Row = Record<string, unknown>;
type Entry = NonNullable<ReturnType<typeof parseSessionExportResult>>['records'][number];
type Scope = { store: Pick<OrgStore, 'ownsSession' | 'run' | 'sessions'>; memberId: string };
const streamLimit = 64 * 1024 * 1024;
const maxBytes = 4 * 1024 * 1024;
const id = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f]/.test(value);
const object = (v: unknown): Row => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {});
const invalid = (): never => {
  throw new OrgError(400, 'INVALID_ARTIFACT_REQUEST');
};
const missing = (): never => {
  throw new OrgError(404, 'ARTIFACT_UNAVAILABLE');
};
const badReply = (): never => {
  throw new OrgError(502, 'INVALID_REPLY');
};

function* eventFiles(row: Entry) {
  const message = object(object(row.payload).message);
  const outcome = object(object(message.result).outcome);
  if (message.runId !== row.runId) return;
  const content =
    row.kind === 'tool.call.settled' && message.role === 'tool' && outcome.status === 'success'
      ? outcome.content
      : row.kind === 'message.assistant.added' && message.role === 'assistant'
        ? message.content
        : undefined;
  if (!Array.isArray(content)) return;
  for (const [part, value] of content.entries()) {
    const item = object(value);
    if (item.type !== 'image' && item.type !== 'file') continue;
    const { artifactId, sha256, byteLength, mediaType } = object(item.artifact);
    if (
      typeof sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(sha256) ||
      artifactId !== 'sha256:' + sha256 ||
      typeof byteLength !== 'number' ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0 ||
      !id(mediaType) ||
      /\s/.test(mediaType)
    )
      continue;
    const name = id(item.name)
      ? item.name
      : id(item.alt)
        ? item.alt
        : item.type + '-' + row.position + '-' + part;
    yield { name, part, sha256, byteLength, mediaType };
  }
}

function fileType(name: string) {
  const extension = name.split('.').at(-1)?.toLowerCase();
  switch (extension) {
    case 'md':
      return 'text/markdown';
    case 'txt':
    case 'log':
      return 'text/plain';
    case 'csv':
      return 'text/csv';
    case 'json':
      return 'application/json';
    case 'pdf':
      return 'application/pdf';
    case 'jpeg':
    case 'jpg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'png':
      return 'image/png';
    default:
      return 'application/octet-stream';
  }
}

export async function artifactRequest(
  read: boolean,
  body: Row,
  source: ArtifactSource | undefined,
  root: string,
  scope: Scope | undefined,
  check: () => void,
  signal: AbortSignal,
  write?: (chunk: Buffer, total: number) => Promise<void>,
) {
  const { sessionId, sessionIds, runId, author, position, part } = body;
  const keys = read ? ['position', 'part'] : ['author', 'sessionIds', 'limit', 'cursor'];
  if (
    Object.keys(body).some((k) => !['workspaceRoot', 'sessionId', 'runId', ...keys].includes(k)) ||
    (sessionId !== undefined && !id(sessionId)) ||
    (runId !== undefined && !id(runId)) ||
    (author !== undefined && !id(author))
  )
    return invalid();
  const owns = (session: string) => !scope || scope.store.ownsSession(root, session, scope.memberId);
  const allowed = (session: string, run: string) =>
    !scope || (owns(session) && scope.store.run(root, run, scope.memberId)?.session_id === session);
  const host = async (command: Row) => {
    check();
    const result = await exchangeHostCommand(root, command, signal);
    check();
    if (!result.ok) throw new OrgError(502, 'HOST_UNAVAILABLE');
    return result.result;
  };
  async function events(session: string, after: string, through?: string) {
    if (!isEventPosition(after) || (through !== undefined && !isEventPosition(through))) return invalid();
    const command = {
      type: 'session.export',
      sessionId: session,
      after,
      limit: through ? 1 : 64,
      ...(through ? { through } : {}),
    };
    const page = parseSessionExportResult(await host(command), command);
    if (!page || page.sessionId !== session) return badReply();
    return page;
  }

  if (read) {
    if (
      !id(sessionId) ||
      !id(runId) ||
      typeof position !== 'string' ||
      typeof part !== 'number' ||
      !Number.isSafeInteger(part) ||
      part < 0
    )
      return invalid();
    if (!allowed(sessionId, runId)) throw new OrgError(403, 'ARTIFACT_FORBIDDEN');
    if (!source) return missing();
    let ref: Omit<Ref, 'artifactId'> | undefined;
    if (/^d:[a-f0-9]{64}$/.test(position)) {
      const receipt = await source.receipt(root, position.slice(2), sessionId).catch(missing);
      const file = receipt.files[part];
      if (
        receipt.id !== position.slice(2) ||
        receipt.sessionId !== sessionId ||
        receipt.runId !== runId ||
        !file
      )
        return missing();
      ref = { sha256: file.sha256, byteLength: file.size, mediaType: fileType(file.name) };
    } else {
      if (!isEventPosition(position) || position === '0') return invalid();
      const [row] = (await events(sessionId, String(BigInt(position) - 1n), position)).records;
      if (!row || row.position !== position || row.runId !== runId) return missing();
      for (const file of eventFiles(row))
        if (file.part === part) {
          ref = file;
          break;
        }
    }
    if (!ref) return missing();
    if (write) {
      if (!source.chunks) return missing();
      if (ref.byteLength > streamLimit) throw new OrgError(413, 'ARTIFACT_TOO_LARGE');
      const verified = { ...ref, artifactId: 'sha256:' + ref.sha256 };
      // Validate the entire object before returning any bytes. Keep only block
      // hashes and verify the second pass too, including a replaced object.
      const hashes: string[] = [];
      const digest = createHash('sha256');
      for (const send of [false, true]) {
        let index = 0,
          received = 0;
        for await (const chunk of source.chunks(root, verified)) {
          signal.throwIfAborted();
          check();
          if (!allowed(sessionId, runId)) throw new OrgError(403, 'ARTIFACT_FORBIDDEN');
          received += chunk.length;
          if (!chunk.length || received > verified.byteLength || index >= 1024) return missing();
          const hash = createHash('sha256').update(chunk).digest('hex');
          if (send) {
            if (hashes[index] !== hash) return missing();
            await write(chunk, verified.byteLength);
          } else {
            hashes.push(hash);
            digest.update(chunk);
          }
          index++;
        }
        if (
          received !== verified.byteLength ||
          index !== hashes.length ||
          (!send && digest.digest('hex') !== verified.sha256)
        )
          return missing();
      }
      return {};
    }
    if (ref.byteLength > maxBytes) throw new OrgError(413, 'ARTIFACT_TOO_LARGE');
    check();
    const bytes = await source.bytes(root, { ...ref, artifactId: 'sha256:' + ref.sha256 }).catch(missing);
    check();
    if (
      !allowed(sessionId, runId) ||
      bytes.length !== ref.byteLength ||
      createHash('sha256').update(bytes).digest('hex') !== ref.sha256
    )
      return missing();
    return { base64: bytes.toString('base64') };
  }

  if (
    sessionIds !== undefined &&
    (sessionId !== undefined ||
      !Array.isArray(sessionIds) ||
      sessionIds.length > 100 ||
      !sessionIds.every(id))
  )
    return invalid();
  const selected = sessionId
    ? [sessionId]
    : Array.isArray(sessionIds)
      ? [...new Set<string>(sessionIds)]
      : undefined;
  if (selected?.some((session) => !owns(session))) throw new OrgError(403, 'SESSION_FORBIDDEN');
  const limit = body.limit === undefined ? 32 : body.limit;
  const cursor = body.cursor === undefined ? 'd:0' : body.cursor;
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    typeof cursor !== 'string' ||
    !/^(d:\d{1,9}|e:\d{1,9}:\d{1,19}:\d{1,9})$/.test(cursor)
  )
    return invalid();
  const items: Row[] = [];
  const add = (item: Row & { byteLength: number }) => {
    const reason =
      item.byteLength > (source?.chunks ? streamLimit : maxBytes)
        ? 'TOO_LARGE'
        : !source
          ? 'UNAVAILABLE'
          : undefined;
    items.push({ ...item, readable: !reason, ...(reason ? { reason } : {}) });
  };
  const [phase, index, after = '0', startPart = '0'] = cursor.split(':');
  if (!isEventPosition(after)) return invalid();
  if (selected?.length === 0) return { items };
  if (phase === 'd' && source) {
    let n = 0;
    for await (const receipt of source.list(root, signal, selected?.length === 1 ? selected[0] : undefined)) {
      const { sessionId: session, runId: run, memberId: member } = receipt;
      if (
        !session ||
        (selected && !selected.includes(session)) ||
        (runId && runId !== run) ||
        (author && author !== member) ||
        !allowed(session, run)
      )
        continue;
      check();
      for (const [i, file] of receipt.files.entries()) {
        if (n < Number(index)) {
          n++;
          continue;
        }
        if (items.length === limit) return { items, nextCursor: 'd:' + n };
        add({
          sessionId: session,
          runId: run,
          position: 'd:' + receipt.id,
          author: member,
          ts: '',
          part: i,
          name: file.name,
          sha256: file.sha256,
          mediaType: fileType(file.name),
          byteLength: file.size,
        });
        n++;
      }
    }
    if (items.length === limit) return { items, nextCursor: 'e:0:0:0' };
  }

  // Limit Host work even for very long histories with no files. An empty page
  // with a continuation is valid. Revisit a split event at its next content part.
  const offset = phase === 'e' ? Number(index) : 0;
  const sessions = selected ?? (scope ? scope.store.sessions(root, scope.memberId) : undefined);
  const batch = 8;
  const ids = sessions
    ? sessions.slice(offset, offset + batch)
    : (parseSessionListResult(
        await host({ type: 'session.list', limit: batch, offset }),
        undefined,
        batch,
      )?.map((s) => s.id) ?? badReply());
  for (const [i, session] of ids.entries()) {
    if (!owns(session)) throw new OrgError(403, 'SESSION_FORBIDDEN');
    let previous = i === 0 ? String(after) : '0';
    let first = i === 0 ? Number(startPart) : 0;
    const page = await events(session, previous);
    for (const row of page.records) {
      const member = row.memberId ?? row.agentId ?? row.agentRole;
      if (row.runId && (!runId || runId === row.runId) && (!author || author === member)) {
        for (const file of eventFiles(row)) {
          if (file.part < first || !allowed(session, row.runId)) continue;
          if (items.length === limit)
            return { items, nextCursor: ['e', offset + i, previous, file.part].join(':') };
          add({
            ...file,
            sessionId: session,
            runId: row.runId,
            author: member,
            position: row.position,
            ts: row.ts,
          });
        }
      }
      previous = row.position;
      first = 0;
    }
    if (page.nextAfter) return { items, nextCursor: ['e', offset + i, page.nextAfter, 0].join(':') };
  }
  const more = sessions ? offset + batch < sessions.length : ids.length === batch;
  return { items, ...(more ? { nextCursor: 'e:' + (offset + batch) + ':0:0' } : {}) };
}

// Browser images are sent together with a local submission. No upload URL,
// filesystem path or client-supplied artifact reference is needed.
export async function withImages(
  root: string,
  raw: unknown,
  images: unknown,
  source: ArtifactSource | undefined,
  signal: AbortSignal,
  check: () => void,
) {
  const command = object(raw),
    input = object(command.input);
  if (
    command.type !== 'run.submit' ||
    !id(input.sessionId) ||
    !id(input.workspaceId) ||
    input.model !== undefined ||
    input.taskProfile !== undefined ||
    !Array.isArray(input.content) ||
    input.content.some((v) => object(v).type !== 'text' || typeof object(v).text !== 'string') ||
    !Array.isArray(images) ||
    images.length < 1 ||
    images.length > 5
  )
    return invalid();
  if (!source?.putImage) throw new OrgError(409, 'IMAGES_UNAVAILABLE');
  let total = 0;
  const decoded = images.map((v) => {
    const { name, base64 } = object(v);
    if (!id(name) || typeof base64 !== 'string') return invalid();
    const bytes = Buffer.from(base64, 'base64');
    total += bytes.length;
    if (total > maxBytes) throw new OrgError(413, 'IMAGE_TOO_LARGE');
    // The Web client normalizes supported raster formats to static PNG.
    if (
      bytes.length < 45 ||
      bytes.toString('base64') !== base64 ||
      bytes.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452' ||
      bytes.toString('hex', bytes.length - 12) !== '0000000049454e44ae426082'
    )
      return invalid();
    const width = bytes.readUInt32BE(16),
      height = bytes.readUInt32BE(20);
    if (!width || !height || width > 8192 || height > 8192 || width * height > 12000000) return invalid();
    return { name, bytes };
  });
  const status = await exchangeHostCommand(root, { type: 'host.status' }, signal);
  check();
  const host = status.ok ? parseHostStatusResult(status.result) : undefined;
  const model =
    input.profile === undefined
      ? host
      : host?.profiles?.find((p) => p.name === input.profile && p.ready !== false);
  if (!model?.images) throw new OrgError(409, 'IMAGES_UNAVAILABLE');
  const content = [...input.content];
  for (const { name, bytes } of decoded) {
    check();
    signal.throwIfAborted();
    const artifact = await source.putImage(root, bytes, 'image/png');
    content.push({ type: 'image', artifact, alt: name });
  }
  check();
  return { ...command, input: { ...input, content } };
}
