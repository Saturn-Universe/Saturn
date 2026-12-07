import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { listenLoopbackFixture } from './fixtures/fixture-server.js';

type NativeItem = {
  type: string;
  [key: string]: unknown;
};

type CapturedStream = {
  items: NativeItem[];
  complete: boolean;
  error?: string;
};

let server: Server;
let baseUrl: string;
let requestCount = 0;
const requestMethods: string[] = [];

function fixtureJson() {
  return {
    id: 'resp_fixture_json',
    object: 'response',
    output: [
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'encrypted-1' },
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"q":"saturn"}' },
      {
        type: 'message',
        id: 'msg_1',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'fixture answer' }],
      },
    ],
  };
}

function sseLines(truncated: boolean) {
  const events = [
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'lookup', arguments: '' },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'reasoning', id: 'rs_2', encrypted_content: 'encrypted-2' },
    },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"q"' },
    {
      type: 'response.output_item.added',
      output_index: 2,
      item: { type: 'message', id: 'msg_2', phase: 'commentary', content: [] },
    },
    { type: 'response.function_call_arguments.done', output_index: 1, arguments: '{"q":"fixture"}' },
    ...(truncated ? [] : [{ type: 'response.completed' }]),
  ];
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
}

async function startServer() {
  server = createServer((request, response) => {
    requestCount += 1;
    requestMethods.push(request.method ?? '');
    const route = request.url ?? '/';
    if (route === '/responses-json') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(fixtureJson()));
      return;
    }
    if (route === '/responses-sse' || route === '/responses-sse-truncated') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(sseLines(route.endsWith('truncated')));
      return;
    }
    if (route === '/responses-failure') {
      response.writeHead(502, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { type: 'upstream_error' } }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const address = await listenLoopbackFixture(server);
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function readJsonFixture() {
  const response = await fetch(`${baseUrl}/responses-json`, { method: 'POST', body: '{"model":"fixture"}' });
  expect(response.ok).toBe(true);
  return response.json() as Promise<{ output: NativeItem[] }>;
}

async function readStreamFixture(route: string): Promise<CapturedStream> {
  const response = await fetch(`${baseUrl}${route}`, { method: 'POST', body: '{"model":"fixture"}' });
  expect(response.ok).toBe(true);
  const body = await response.text();
  const byIndex = new Map<number, NativeItem>();
  let complete = false;
  let error: string | undefined;
  for (const line of body.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const event = JSON.parse(line.slice(6)) as {
      type: string;
      output_index?: number;
      item?: NativeItem;
      delta?: string;
      arguments?: string;
    };
    if (
      event.type === 'response.output_item.added' &&
      event.output_index !== undefined &&
      event.item !== undefined
    ) {
      byIndex.set(event.output_index, { ...event.item });
    } else if (
      event.type === 'response.function_call_arguments.delta' &&
      event.output_index !== undefined &&
      event.delta !== undefined
    ) {
      const item = byIndex.get(event.output_index);
      if (item === undefined) throw new Error(`delta before item ${event.output_index}`);
      item.arguments = `${typeof item.arguments === 'string' ? item.arguments : ''}${event.delta}`;
    } else if (
      event.type === 'response.function_call_arguments.done' &&
      event.output_index !== undefined &&
      event.arguments !== undefined
    ) {
      const item = byIndex.get(event.output_index);
      if (item === undefined) throw new Error(`done before item ${event.output_index}`);
      item.arguments = event.arguments;
    } else if (event.type === 'response.completed') {
      complete = true;
    } else if (event.type === 'response.failed') {
      error = 'response.failed';
    }
  }
  return {
    items: [...byIndex.entries()].sort(([left], [right]) => left - right).map(([, item]) => item),
    complete,
    ...(error === undefined ? {} : { error }),
  };
}

beforeAll(async () => {
  await startServer();
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

describe('Responses native fixture boundaries', () => {
  it.skipIf(process.platform === 'win32')('uses the kernel-assigned port for loopback fixtures', async () => {
    const fixture = createServer((_, response) => response.end('ready'));
    const listen = vi.spyOn(fixture, 'listen');
    try {
      const { port } = await listenLoopbackFixture(fixture);
      expect(listen).toHaveBeenCalledExactlyOnceWith(0, '127.0.0.1');
      const response = await fetch(`http://127.0.0.1:${port}`);
      expect(await response.text()).toBe('ready');
    } finally {
      listen.mockRestore();
      if (fixture.listening)
        await new Promise<void>((resolve, reject) =>
          fixture.close((error) => (error ? reject(error) : resolve())),
        );
    }
  });

  it('captures JSON output without reordering or dropping continuation fields', async () => {
    const response = await readJsonFixture();
    expect(response.output.map((item) => item.type)).toEqual(['reasoning', 'function_call', 'message']);
    expect(response.output[0]?.encrypted_content).toBe('encrypted-1');
    expect(response.output[1]?.call_id).toBe('call_1');
  });

  it('collects SSE items by output_index and preserves call_id and encrypted_content', async () => {
    const response = await readStreamFixture('/responses-sse');
    expect(response.complete).toBe(true);
    expect(response.items.map((item) => item.type)).toEqual(['reasoning', 'function_call', 'message']);
    expect(response.items[0]?.encrypted_content).toBe('encrypted-2');
    expect(response.items[1]?.call_id).toBe('call_2');
    expect(response.items[1]?.arguments).toBe('{"q":"fixture"}');
    expect(response.items[2]?.phase).toBe('commentary');
  });

  it('recognizes failed and truncated responses and counts local requests', async () => {
    const initialCount = requestCount;
    const initialMethods = requestMethods.length;
    const failure = await fetch(`${baseUrl}/responses-failure`, {
      method: 'POST',
      body: '{"model":"fixture"}',
    });
    expect(failure.ok).toBe(false);
    const truncated = await readStreamFixture('/responses-sse-truncated');
    expect(truncated.complete).toBe(false);
    expect(requestCount - initialCount).toBe(2);
    expect(requestMethods.slice(initialMethods)).toEqual(['POST', 'POST']);
  });
});
