import { randomInt } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import type { ToolContext } from '@saturn-universe/core';
import { openMcpServer } from '../src/mcp.js';
import { parameterHeaders } from '../src/mcp-headers.js';
import { stdioTransport } from '../src/mcp-stdio.js';

const program = fileURLToPath(new URL('./mcp-fixture.mjs', import.meta.url));
const context = (signal = new AbortController().signal) => ({ signal }) as ToolContext;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
});

async function listenLoopback(server: Server) {
  for (let attempt = 0; attempt < 20; attempt++) {
    // Windows can allocate an ephemeral port that fetch blocks. Pick from the high range there.
    server.listen(process.platform === 'win32' ? randomInt(49152, 65536) : 0, '127.0.0.1');
    try {
      await once(server, 'listening');
      return;
    } catch (error) {
      if (!['EADDRINUSE', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  throw new Error('No loopback port available for MCP fixture');
}

it.each(['legacy', 'modern'])(
  'discovers paginated %s stdio tools and preserves trusted permissions and process isolation',
  async (era) => {
    vi.stubEnv('M6_FIXTURE_TEST_SECRET', 'fixture-only');
    const cwd = await mkdtemp(path.resolve('.tmp/mcp-stdio-'));
    const log = path.join(cwd, 'operations.txt');
    const config = {
      transport: 'stdio' as const,
      command: process.execPath,
      args: [program, era, log],
      tools: ['write', 'echo'],
      readOnlyTools: ['echo'],
    };
    const mcp = await openMcpServer('demo', config, cwd);
    cleanups.push(mcp.close);
    expect(mcp.bindings.map(({ definition }) => [definition.name, definition.effects])).toEqual([
      ['mcp_demo_echo', 'read'],
      ['mcp_demo_write', 'read'],
    ]);
    const write = mcp.bindings[1]!;
    expect(await write.handler.invoke({ text: '检查通过' }, context())).toMatchObject({
      outcome: {
        status: 'success',
        content: [{ type: 'text', text: '检查通过' }],
        data: { secretInherited: false },
      },
      effect: 'none',
    });
    const again = await openMcpServer('demo', { ...config, readOnlyTools: ['echo', 'write'] }, cwd);
    cleanups.push(again.close);
    expect(again.bindings[1]!.definition.version).not.toEqual(write.definition.version);
    const records = (await readFile(log, 'utf8')).trim().split('\n');
    expect(records.slice(0, era === 'modern' ? 3 : 5)).toEqual(
      era === 'modern'
        ? ['server/discover', 'tools/list', 'tools/list']
        : ['server/discover', 'initialize', 'notifications/initialized', 'tools/list', 'tools/list'],
    );
    await mcp.close();
    await mcp.close();
  },
);

it('does not trust a destructive readOnlyHint annotation', async () => {
  const cwd = await mkdtemp(path.resolve('.tmp/mcp-destructive-'));
  const mcp = await openMcpServer(
    'demo',
    {
      transport: 'stdio',
      command: process.execPath,
      args: [program, 'legacy', path.join(cwd, 'ops.log')],
      tools: ['destructive'],
    },
    cwd,
  );
  cleanups.push(mcp.close);
  expect(mcp.bindings[0]!.definition).toMatchObject({
    effects: 'non_idempotent_write',
    concurrency: 'serial_per_run',
  });
});

it('reports only the bounded stderr tail when a stdio server exits during discovery', async () => {
  const cwd = await mkdtemp(path.resolve('.tmp/mcp-stderr-'));
  const diagnostic = vi.fn<(tail: string) => void>();
  await expect(
    openMcpServer(
      'demo',
      {
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', "process.stderr.write('discard-me' + 'x'.repeat(8000) + 'last line')"],
      },
      cwd,
      undefined,
      undefined,
      diagnostic,
    ),
  ).rejects.toThrow('MCP server disconnected');
  expect(diagnostic).toHaveBeenCalledTimes(1);
  const [tail] = diagnostic.mock.calls[0]!;
  expect(Buffer.byteLength(tail)).toBe(4096);
  expect(tail.endsWith('last line')).toBe(true);
  expect(tail).not.toContain('discard-me');
});

it('closes failed stdio transport even when a descendant still holds stderr open', async () => {
  const cwd = await mkdtemp(path.resolve('.tmp/mcp-inherited-stderr-'));
  const pidFile = path.join(cwd, 'pid');
  const script = `
    const child = require('node:child_process').spawn(process.execPath,
      ['-e', 'setTimeout(() => {}, 5000)'], { stdio: ['ignore', 'ignore', 'inherit'] });
    child.once('spawn', () => {
      require('node:fs').writeFileSync(process.argv[1], String(child.pid));
      process.stdout.write('{malformed\\n');
    });
  `;
  const transport = stdioTransport(process.execPath, ['-e', script, pidFile], cwd);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await expect(transport.request('ping', {}, AbortSignal.timeout(2_000))).rejects.toThrow();
    await expect(
      Promise.race([
        transport.close(),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('MCP transport is still waiting for inherited stderr')),
            1_500,
          );
        }),
      ]),
    ).resolves.toBeUndefined();
  } finally {
    clearTimeout(timer);
    const pid = Number(await readFile(pidFile, 'utf8'));
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    await transport.close();
  }
});

it('preserves MCP write error messages while leaving the effect unknown', async () => {
  const cwd = await mkdtemp(path.resolve('.tmp/mcp-tool-error-'));
  const mcp = await openMcpServer(
    'demo',
    {
      transport: 'stdio',
      command: process.execPath,
      args: [program, 'legacy', path.join(cwd, 'ops.log')],
      tools: ['error'],
    },
    cwd,
  );
  cleanups.push(mcp.close);
  expect(mcp.bindings[0]!.definition.timeoutMs).toBe(60000);
  expect(await mcp.bindings[0]!.handler.invoke({}, context())).toMatchObject({
    effect: 'unknown',
    outcome: {
      status: 'error',
      error: { code: 'MCP_TOOL_ERROR', message: expect.stringContaining('instance quota reached') },
    },
  });
});

it.each(['stdio', 'http'] as const)(
  'retains a mixed %s image result above the usual transport limit',
  async (transport) => {
    const dir = await mkdtemp(path.resolve('.tmp/mcp-image-'));
    const filename = path.join(dir, 'picture.png');
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGPUaDrBwMDAxMDAgKAAGyoBeJOJC8wAAAAASUVORK5CYII=',
      'base64',
    );
    const annotation = Buffer.alloc(512 * 1024 + 12, 97);
    annotation.writeUInt32BE(annotation.length - 12);
    annotation.write('tEXt', 4);
    annotation.write('Description\0', 8);
    annotation.writeUInt32BE(crc32(annotation.subarray(4, -4)), annotation.length - 4);
    const image = Buffer.concat([png.subarray(0, 33), annotation, png.subarray(33)]);
    const artifact = {
      artifactId: 'picture',
      sha256: 'a'.repeat(64),
      byteLength: image.length,
      mediaType: 'image/png',
    };
    const put = vi.fn(async () => artifact);
    const config = await (async () => {
      if (transport === 'stdio') {
        await writeFile(filename, image);
        return {
          transport,
          command: process.execPath,
          args: [program, 'legacy', path.join(dir, 'ops.log'), filename],
          tools: ['image'],
        };
      }
      const server = createServer(async (req, res) => {
        let incoming = '';
        for await (const part of req) incoming += part;
        const { id, method, params } = JSON.parse(incoming);
        const result =
          method === 'server/discover'
            ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }
            : method === 'tools/list'
              ? { tools: [{ name: 'image', inputSchema: { type: 'object' } }] }
              : {
                  content: [
                    { type: 'text', text: 'Image attached' },
                    {
                      type: 'image',
                      mimeType: 'image/png',
                      data: params.arguments.invalid ? 'not-base64!' : image.toString('base64'),
                    },
                  ],
                };
        const payload = JSON.stringify({ jsonrpc: '2.0', id, result });
        if (method === 'tools/call')
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${payload}\n\n`);
        else res.writeHead(200, { 'content-type': 'application/json' }).end(payload);
      });
      await listenLoopback(server);
      cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test listener');
      return { transport, url: `http://127.0.0.1:${address.port}/mcp` };
    })();
    const mcp = await openMcpServer('demo', config, dir, undefined, { put });
    cleanups.push(mcp.close);
    const binding = mcp.bindings[0]!;
    expect(await binding.handler.invoke({}, context())).toEqual({
      effect: 'applied',
      outcome: {
        status: 'success',
        content: [
          { type: 'text', text: 'Image attached' },
          { type: 'image', artifact },
        ],
      },
    });
    expect(put).toHaveBeenCalledWith(image, 'image/png');
    expect(await binding.handler.invoke({ invalid: true }, context())).toMatchObject({
      effect: 'applied',
      outcome: { status: 'error', error: { code: 'MCP_INVALID_IMAGE' } },
    });
    expect(put).toHaveBeenCalledTimes(1);
  },
);

it('cancels pending stdio requests and records uncertain writes without sending them again', async () => {
  const cwd = await mkdtemp(path.resolve('.tmp/mcp-cancel-'));
  const log = path.join(cwd, 'ops.txt');
  const server = await openMcpServer(
    'demo',
    {
      transport: 'stdio',
      command: process.execPath,
      args: [program, 'legacy', log],
      tools: ['record', 'wait'],
    },
    cwd,
  );
  cleanups.push(server.close);
  const wait = server.bindings.find((binding) => binding.definition.name === 'mcp_demo_wait')!;
  const controller = new AbortController();
  const waiting = wait.handler.invoke({}, context(controller.signal));
  await vi.waitFor(async () => expect(await readFile(log, 'utf8')).toContain('tools/call'));
  controller.abort();
  expect(await waiting).toMatchObject({ effect: 'unknown' });
  await vi.waitFor(async () => expect(await readFile(log, 'utf8')).toContain('notifications/cancelled'));
  const write = server.bindings.find((binding) => binding.definition.name === 'mcp_demo_record')!;
  expect(await write.handler.invoke({ drop: true }, context())).toMatchObject({ effect: 'unknown' });
  expect((await readFile(log, 'utf8')).match(/tools\/call/g)).toHaveLength(2);
});

it.each([
  { label: 'HTTP 400', status: 400, applied: false },
  { label: 'HTTP 409', status: 409, applied: false },
  { label: 'HTTP 410', status: 410, applied: false },
  { label: 'JSON-RPC -32602', rpcCode: -32602, applied: false },
  { label: 'JSON-RPC -32603 after a write', rpcCode: -32603, applied: true },
  { label: 'JSON-RPC -32001 after a write', rpcCode: -32001, applied: true },
  { label: 'HTTP 500 after a write', status: 500, applied: true },
  { label: 'tool-level error after a write', applied: true },
])('classifies the effect of $label', async ({ status, rpcCode, applied }) => {
  let effects = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    const respond = (result: unknown) =>
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    if (message.method === 'server/discover') {
      res.writeHead(400).end();
      return;
    }
    if (message.method === 'initialize') {
      respond({
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'fixture', version: '1' },
        capabilities: { tools: {} },
      });
      return;
    }
    if (message.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (message.method === 'tools/list') {
      respond({ tools: [{ name: 'write', inputSchema: { type: 'object' } }] });
      return;
    }
    if (message.method === 'tools/call') {
      if (applied) effects++;
      if (rpcCode !== undefined) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: rpcCode, message: 'Invalid params' },
          }),
        );
      } else if (status !== undefined) res.writeHead(status).end();
      else
        respond({
          isError: true,
          content: [{ type: 'text', text: 'write failed afterward' }],
          structuredContent: { receipt: 'existing-write' },
        });
    }
  });
  await listenLoopback(server);
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing test listener');
  const mcp = await openMcpServer(
    'local',
    { transport: 'http', url: `http://127.0.0.1:${address.port}/mcp` },
    process.cwd(),
  );
  cleanups.push(mcp.close);
  expect(await mcp.bindings[0]!.handler.invoke({}, context())).toMatchObject({
    effect: applied ? 'unknown' : 'none',
    outcome: {
      status: 'error',
      error: {
        code: !applied
          ? 'MCP_REQUEST_REJECTED'
          : status || rpcCode
            ? 'MCP_CALL_UNCONFIRMED'
            : 'MCP_TOOL_ERROR',
      },
      ...(status || rpcCode ? {} : { data: { receipt: 'existing-write' } }),
    },
  });
  expect(effects).toBe(applied ? 1 : 0);
});

it.each([
  [401, 'invalid_token', 'auth_required', 'invalid_token'],
  [403, 'insufficient_scope', 'forbidden', 'insufficient_scope'],
  [401, 'private-body-value', 'auth_required', undefined],
  [403, undefined, 'forbidden', undefined],
] as const)(
  'preserves HTTP %i and ignores private authentication diagnostics',
  async (status, code, kind, errorCode) => {
    const methods: string[] = [];
    await using server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      methods.push(JSON.parse(body).method);
      res.writeHead(status, {
        'www-authenticate': 'Bearer realm="private-challenge-value"',
        'content-type': 'application/json',
      });
      res.end(
        code ? JSON.stringify({ error: code, description: 'private-body-value' }) : '<private-body-value>',
      );
    });
    await listenLoopback(server);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture address');
    await expect(
      openMcpServer('demo', { transport: 'http', url: `http://127.0.0.1:${address.port}` }, process.cwd()),
    ).rejects.toMatchObject({
      kind,
      stage: 'server/discover',
      httpStatus: status,
      authScheme: 'Bearer',
      errorCode,
      message: ['server/discover', `HTTP ${status}`, 'Bearer', errorCode].filter(Boolean).join(' · '),
    });
    expect(methods).toEqual(['server/discover']);
  },
);

it.each(['modern', 'legacy'])('uses JSON and fragmented HTTP SSE in %s mode', async (era) => {
  const modern = era === 'modern';
  const log: {
    method: string;
    session?: string;
    version?: string;
    name?: string;
    header?: string;
    meta?: string;
  }[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      log.push({ method: 'DELETE', session: String(req.headers['mcp-session-id']) });
      res.writeHead(204).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const m = JSON.parse(body);
    log.push({
      method: m.method,
      session: String(req.headers['mcp-session-id']),
      version: String(req.headers['mcp-protocol-version']),
      name: String(req.headers['mcp-name']),
      header: String(req.headers['mcp-param-label']),
      meta: m.params?._meta?.['io.modelcontextprotocol/protocolVersion'],
    });
    const json = (result: unknown) =>
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
    if (m.method === 'server/discover') {
      if (!modern) {
        res.writeHead(400).end();
        return;
      }
      json({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} } });
      return;
    }
    if (m.method === 'initialize') {
      res.setHeader('mcp-session-id', 'test-session');
      json({
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'fixture', version: '1' },
        capabilities: { tools: {} },
      });
      return;
    }
    if (m.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (m.method === 'tools/list') {
      json({
        tools: [
          {
            name: 'read',
            inputSchema: {
              type: 'object',
              properties: { label: { type: 'string', 'x-mcp-header': 'Label' } },
            },
          },
        ],
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write(
      ': ping\r\n\r\nevent: message\r\ndata: ' +
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} }) +
        '\r\n\r\n',
    );
    const event = Buffer.from(
      'data: ' +
        JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '水星' }] } }) +
        '\r\n\r\n',
    );
    const cut = event.indexOf(Buffer.from('水')) + 1;
    res.write(event.subarray(0, cut));
    setTimeout(() => res.write(event.subarray(cut)), 10);
    // The client must consume the final event without waiting for EOF.
  });
  await listenLoopback(server);
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing test listener');
  const mcp = await openMcpServer(
    'local',
    { transport: 'http', url: 'http://127.0.0.1:' + address.port + '/mcp', readOnlyTools: ['read'] },
    process.cwd(),
  );
  cleanups.push(mcp.close);
  expect(await mcp.bindings[0]!.handler.invoke({ label: '月球' }, context())).toMatchObject({
    effect: 'none',
    outcome: { content: [{ text: '水星' }] },
  });
  const call = log.find((row) => row.method === 'tools/call')!;
  expect(call).toMatchObject(
    modern
      ? {
          session: 'undefined',
          version: '2026-07-28',
          name: 'read',
          meta: '2026-07-28',
          header: '=?base64?' + Buffer.from('月球').toString('base64') + '?=',
        }
      : { session: 'test-session', version: '2025-11-25', header: 'undefined' },
  );
  await mcp.close();
  expect(log.some((row) => row.method === 'DELETE' && row.session === 'test-session')).toBe(!modern);
});

it('checks nested parameter header definitions and keeps optional values out of requests', () => {
  const fields = parameterHeaders({
    type: 'object',
    properties: {
      nested: { type: 'object', properties: { user: { type: 'string', 'x-mcp-header': 'User' } } },
    },
  });
  expect(fields({ nested: {} })).toEqual({});
  expect(fields({ nested: { user: 'x' } })).toEqual({ 'Mcp-Param-user': 'x' });
  expect(() =>
    parameterHeaders({ type: 'object', items: { type: 'string', 'x-mcp-header': 'Misplaced' } }),
  ).toThrow();
});

it('reinitializes an expired HTTP session, checks frozen definitions and never repeats the uncertain write', async () => {
  let sessions = 0;
  let calls = 0;
  let dropSession = true;
  let dropStream = false;
  let revision = 'v1';
  let serverVersion = '1';
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const m = JSON.parse(body);
    const respond = (result: unknown) =>
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
    switch (m.method) {
      case 'server/discover':
        res.writeHead(400).end();
        break;
      case 'initialize':
        res.setHeader('mcp-session-id', 'session-' + ++sessions);
        respond({
          protocolVersion: '2025-11-25',
          serverInfo: { name: 'changes', version: serverVersion },
          capabilities: { tools: {} },
        });
        break;
      case 'notifications/initialized':
        res.writeHead(202).end();
        break;
      case 'tools/list':
        respond({ tools: [{ name: 'write', description: revision, inputSchema: { type: 'object' } }] });
        break;
      case 'tools/call':
        calls++;
        if (dropSession) {
          dropSession = false;
          res.writeHead(404).end();
        } else if (dropStream) {
          dropStream = false;
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(': connection closed\\n\\n');
        } else respond({ content: [{ type: 'text', text: 'ok' }] });
        break;
    }
  });
  await listenLoopback(server);
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing test listener');
  const mcp = await openMcpServer(
    'local',
    { transport: 'http', url: 'http://127.0.0.1:' + address.port + '/mcp' },
    process.cwd(),
  );
  cleanups.push(mcp.close);
  const write = mcp.bindings[0]!.handler;
  expect(await write.invoke({}, context())).toMatchObject({
    effect: 'none',
    outcome: { error: { code: 'MCP_REQUEST_REJECTED' } },
  });
  expect(calls).toBe(1);
  serverVersion = '2';
  expect(await write.invoke({}, context())).toMatchObject({ effect: 'applied' });
  expect(sessions).toBe(2);
  dropStream = true;
  expect(await write.invoke({}, context())).toMatchObject({
    effect: 'unknown',
    outcome: { error: { code: 'MCP_CALL_UNCONFIRMED', retryable: false } },
  });
  expect(calls).toBe(3);
  expect(sessions).toBe(2);
  expect(await write.invoke({}, context())).toMatchObject({ effect: 'applied' });
  expect(sessions).toBe(3);
  dropSession = true;
  expect(await write.invoke({}, context())).toMatchObject({
    effect: 'none',
    outcome: { error: { code: 'MCP_REQUEST_REJECTED' } },
  });
  revision = 'v2';
  expect(await write.invoke({}, context())).toMatchObject({
    effect: 'none',
    outcome: { error: { code: 'MCP_TOOL_UNAVAILABLE' } },
  });
  expect(sessions).toBe(4);
  expect(calls).toBe(5);
});
