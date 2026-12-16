import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { artifactRequest, type ArtifactSource } from './artifacts.js';
import { OrgError } from './org-store.js';

const bytes = Buffer.from('Sample output');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const artifact = {
  artifactId: 'sha256:' + sha256,
  sha256,
  byteLength: bytes.length,
  mediaType: 'text/plain',
};
const parts = [
  { type: 'text', text: 'a reply' },
  { type: 'file', name: 'note.txt', artifact },
  { type: 'file', name: 'large.txt', artifact: { ...artifact, byteLength: 5000000 } },
  { type: 'file', name: 'bad.txt', artifact: { ...artifact, artifactId: 'wrong' } },
];
const address = { sessionId: 'one', runId: 'run', position: '23', part: 1 };
const source: ArtifactSource = {
  async *list() {
    yield* [];
  },
  async receipt() {
    throw new Error('No receipt');
  },
  async bytes() {
    return bytes;
  },
};
vi.mock('./ipc.js', () => ({
  exchangeHostCommand: async (_root: string, command: { through?: string; after: string }) => {
    const base = {
      ts: 'now',
      sessionId: 'one',
      agentId: 'agent',
      agentRole: 'worker',
      memberId: 'writer',
      runId: 'run',
    };
    const records = [
      {
        ...base,
        position: '21',
        kind: 'message.user.added',
        payload: { message: { role: 'user', runId: 'run', content: parts } },
      },
      {
        ...base,
        position: '22',
        kind: 'message.assistant.added',
        payload: { message: { role: 'assistant', runId: 'run', content: parts.slice(0, 1) } },
      },
      {
        ...base,
        position: '23',
        kind: 'tool.call.settled',
        payload: {
          message: { role: 'tool', runId: 'run', result: { outcome: { status: 'success', content: parts } } },
        },
      },
    ];
    const through = command.through ?? '23';
    return {
      ok: true,
      result: {
        sessionId: 'one',
        through,
        records: records.filter(
          (r) => Number(r.position) > Number(command.after) && Number(r.position) <= Number(through),
        ),
      },
    };
  },
}));
const request = (read: boolean, body: Record<string, unknown>, check = () => {}) =>
  artifactRequest(read, body, source, 'root', undefined, check, new AbortController().signal);
it('pages real file parts within one event and excludes arbitrary user attachments and ordinary replies', async () => {
  const filter = { sessionId: 'one', author: 'writer', limit: 1 };
  const first = await request(false, filter);
  expect(first).toMatchObject({
    items: [{ ...address, readable: true, name: 'note.txt' }],
    nextCursor: expect.any(String),
  });
  if (!('nextCursor' in first)) throw new Error('No continuation');
  expect(await request(false, { ...filter, cursor: first.nextCursor })).toMatchObject({
    items: [{ part: 2, readable: false, reason: 'TOO_LARGE' }],
  });
  expect(await request(false, { ...filter, author: 'other' })).toEqual({ items: [] });
  expect(await request(true, address)).toEqual({ base64: bytes.toString('base64') });
  await expect(request(true, { ...address, position: '21' })).rejects.toMatchObject({ status: 404 });
  await expect(request(true, { ...address, runId: 'other' })).rejects.toMatchObject({ status: 404 });
  await expect(request(true, { ...address, part: 2 })).rejects.toMatchObject({ status: 413 });
});
it('rechecks authorization before returning downloaded bytes', async () => {
  let permitted = true;
  const check = () => {
    if (!permitted) throw new OrgError(401, 'AUTH_REQUIRED');
  };
  const cancel = {
    ...source,
    async bytes() {
      permitted = false;
      return bytes;
    },
  };
  await expect(
    artifactRequest(true, address, cancel, 'root', undefined, check, new AbortController().signal),
  ).rejects.toMatchObject({ status: 401 });
});
