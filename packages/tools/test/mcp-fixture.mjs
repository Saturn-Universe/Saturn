import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [era, log, imagePath] = process.argv.slice(2);
const modern = era === 'modern';
const info = { name: 'fixture', version: '1' };
let initialized = false;
let ready = modern;
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const { method, id, params } = JSON.parse(line);
  appendFileSync(log, method + '\n');
  if (method === 'server/discover' && !modern) {
    send({ id, error: { code: -32601, message: 'Method not found' } });
    continue;
  }
  if (modern && id && params?._meta?.['io.modelcontextprotocol/protocolVersion'] !== '2026-07-28') {
    send({ id, error: { code: -32022, message: 'Unsupported version' } });
    continue;
  }
  switch (method) {
    case 'server/discover':
      send({
        id,
        result: {
          resultType: 'complete',
          supportedVersions: ['2026-07-28'],
          capabilities: { tools: {} },
          _meta: { 'io.modelcontextprotocol/serverInfo': info },
        },
      });
      break;
    case 'initialize':
      initialized = true;
      send({ id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: info } });
      break;
    case 'notifications/initialized':
      ready = initialized;
      break;
    case 'tools/list':
      if (!ready) {
        send({ id, error: { code: -32002, message: 'Not initialized' } });
        break;
      }
      send({
        id,
        result: !params.cursor
          ? { tools: [{ name: 'echo', inputSchema: { type: 'object' } }], nextCursor: 'second' }
          : {
              tools: [
                { name: 'write', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
                {
                  name: 'destructive',
                  annotations: { readOnlyHint: true, destructiveHint: true },
                  inputSchema: { type: 'object' },
                },
                { name: 'record', inputSchema: { type: 'object' } },
                { name: 'wait', inputSchema: { type: 'object' } },
                { name: 'error', inputSchema: { type: 'object' } },
                ...(imagePath ? [{ name: 'image', inputSchema: { type: 'object' } }] : []),
              ],
            },
      });
      break;
    case 'tools/call':
      if (params.name === 'wait') break;
      if (params.arguments.drop) process.exit(0);
      if (params.name === 'error') {
        send({
          id,
          result: { isError: true, content: [{ type: 'text', text: 'instance quota reached' }] },
        });
        break;
      }
      if (params.name === 'image' && imagePath) {
        send({
          id,
          result: {
            content: [
              { type: 'text', text: 'Image attached' },
              {
                type: 'image',
                mimeType: 'image/png',
                data: params.arguments.invalid ? 'not-base64!' : readFileSync(imagePath, 'base64'),
              },
            ],
          },
        });
        break;
      }
      send({
        id,
        result: {
          content: [{ type: 'text', text: params.arguments.text ?? 'ok' }],
          structuredContent: { secretInherited: process.env.M6_FIXTURE_TEST_SECRET !== undefined },
        },
      });
      break;
  }
}
