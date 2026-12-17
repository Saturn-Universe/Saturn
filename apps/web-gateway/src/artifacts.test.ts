import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { withImages, artifactRequest, type ArtifactSource } from './artifacts.js';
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

it('checks the full digest before streaming and each block before disclosure', async () => {
  const received: Buffer[] = [];
  const stream = async (changed: number) => {
    let pass = 0;
    return artifactRequest(
      true,
      address,
      {
        ...source,
        async *chunks() {
          const block = Buffer.from(bytes);
          if (++pass === changed) block[block.length - 1] = 0;
          yield block.subarray(0, 4);
          yield block.subarray(4);
        },
      },
      'root',
      undefined,
      () => {},
      new AbortController().signal,
      async (block) => {
        received.push(block);
      },
    );
  };
  await expect(stream(1)).rejects.toMatchObject({ status: 404 });
  expect(received).toHaveLength(0);
  await expect(stream(2)).rejects.toMatchObject({ status: 404 });
  expect(received).toEqual([bytes.subarray(0, 4)]);
  received.length = 0;
  await stream(0);
  expect(Buffer.concat(received)).toEqual(bytes);
});
it('stops mid-transfer if permission is revoked or the client cancels', async () => {
  for (const revoke of [false, true]) {
    const control = new AbortController();
    const delivered: Buffer[] = [];
    const read = artifactRequest(
      true,
      address,
      {
        ...source,
        async *chunks() {
          yield bytes.subarray(0, 4);
          yield bytes.subarray(4);
        },
      },
      'root',
      undefined,
      () => {
        if (revoke && delivered.length) throw new OrgError(403, 'ARTIFACT_FORBIDDEN');
      },
      control.signal,
      async (chunk) => {
        delivered.push(chunk);
        if (!revoke) control.abort();
      },
    );
    await expect(read).rejects.toMatchObject(revoke ? { status: 403 } : { name: 'AbortError' });
    expect(delivered).toHaveLength(1);
  }
});
it('rejects invalid images and over-budget submissions before storing files', async () => {
  const putImage = vi.fn();
  const upload = (images: unknown) =>
    withImages(
      'root',
      { type: 'run.submit', input: { sessionId: 'one', workspaceId: 'demo', content: [] } },
      images,
      { ...source, putImage },
      new AbortController().signal,
      () => {},
    );
  await expect(upload([{ name: 'test.png', base64: bytes.toString('base64') }])).rejects.toMatchObject({
    status: 400,
  });
  await expect(
    upload([{ name: 'test.png', base64: Buffer.alloc(4194305).toString('base64') }]),
  ).rejects.toMatchObject({ status: 413 });
  await expect(upload(Array(6).fill({}))).rejects.toMatchObject({ status: 400 });
  expect(putImage).not.toHaveBeenCalled();
});
