import { createServer } from 'node:http';
import type {
  ModelRequest,
  ProviderProfile,
  ProtocolJsonObject,
  ModelCapabilities,
  ModelStreamEvent,
  ModelInvocationOptions,
} from '@saturn-universe/core';
import { ProviderRegistry, createModelGateway, digest } from '@saturn-universe/model';
import { modelConfiguration } from '@saturn-universe/core';
import { config, capabilities as baselineCapabilities } from './event-fixtures.js';
import { listenLoopbackFixture } from './fixture-server.js';

export const streamingCapabilities: ModelCapabilities = { ...baselineCapabilities, streaming: true };
export const textItem = (text = 'done', phase = 'final_answer', id = 'msg_1'): ProtocolJsonObject => ({
  type: 'message',
  role: 'assistant',
  id,
  phase,
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});
export const reasoningItem = (): ProtocolJsonObject => ({
  type: 'reasoning',
  id: 'rs_1',
  summary: [],
  encrypted_content: 'opaque-encrypted-state',
});
export const callItem = (name = 'counter', args = '{}', id = 'call_1'): ProtocolJsonObject => ({
  type: 'function_call',
  id: 'fc_' + id,
  call_id: id,
  name,
  arguments: args,
  status: 'completed',
});
export function nativeResponse(
  output: readonly ProtocolJsonObject[] = [textItem()],
  extra: ProtocolJsonObject = {},
): ProtocolJsonObject {
  return {
    id: 'resp_fixture',
    object: 'response',
    model: 'fixed',
    created_at: 1,
    status: 'completed',
    output,
    usage: {
      input_tokens: 20,
      output_tokens: 10,
      total_tokens: 30,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 2 },
    },
    ...extra,
  };
}
export function sseResponse(
  response: ProtocolJsonObject,
  options: { truncate?: boolean; missingDone?: boolean; reverse?: boolean; malformed?: boolean } = {},
): string {
  const output = response.output as ProtocolJsonObject[];
  const events: unknown[] = [
    { type: 'response.created', response: { id: response.id, model: 'fixed', created_at: 1 } },
  ];
  const indices = output.map((_, index) => index);
  if (options.reverse) indices.reverse();
  for (const index of indices) {
    const item = output[index]!;
    events.push({
      type: 'response.output_item.added',
      output_index: index,
      item: {
        ...item,
        ...(item.type === 'function_call' ? { arguments: '' } : {}),
        ...(item.type === 'message' ? { content: [] } : {}),
        ...(item.type === 'reasoning' ? { encrypted_content: 'partial' } : {}),
      },
    });
    if (item.type === 'function_call')
      events.push({
        type: 'response.function_call_arguments.delta',
        output_index: index,
        item_id: item.id,
        delta: item.arguments,
      });
    if (item.type === 'message') {
      for (const [content_index, part] of (item.content as ProtocolJsonObject[]).entries()) {
        events.push({
          type: 'response.content_part.added',
          output_index: index,
          content_index,
          item_id: item.id,
          part: { type: 'output_text', text: '', annotations: [] },
        });
        events.push({
          type: 'response.output_text.delta',
          output_index: index,
          content_index,
          item_id: item.id,
          delta: part.text,
        });
      }
    }
    if (!options.missingDone) events.push({ type: 'response.output_item.done', output_index: index, item });
  }
  if (!options.truncate)
    events.push({
      type: response.status === 'incomplete' ? 'response.incomplete' : 'response.completed',
      response,
    });
  return (
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') +
    (options.malformed ? 'data: {broken\n\n' : '')
  );
}

type FixtureReply = {
  response?: ProtocolJsonObject;
  text?: string;
  status?: number;
  sse?: boolean;
  delayMs?: number;
  headers?: Record<string, string>;
  chunks?: readonly string[] | AsyncIterable<string>;
  disconnect?: boolean;
};
export async function modelFixture(
  handler: (body: Record<string, unknown>, index: number) => FixtureReply | Promise<FixtureReply> = () => ({
    response: nativeResponse(),
  }),
  admission?: false,
) {
  const requests: {
    url: string;
    method: string;
    body: Record<string, unknown>;
    headers: Record<string, unknown>;
    raw: string;
  }[] = [];
  const completionReviews: typeof requests = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = JSON.parse(raw) as Record<string, unknown>;
    const request = { url: req.url!, method: req.method!, body, headers: req.headers, raw };
    const completionReview = JSON.stringify([body.instructions, body.input]).includes(
      'You are a strict completion verifier for an autonomous coding/engineering agent.',
    );
    let result: FixtureReply;
    if (completionReview) {
      completionReviews.push(request);
      result = {
        response: nativeResponse(
          [
            textItem(
              JSON.stringify({
                goalAchieved: true,
                isGenuineExternalBlocker: false,
                missingCriteria: [],
                nextConcreteAction: '',
              }),
            ),
          ],
          { model: String(body.model) },
        ),
      };
    } else {
      requests.push(request);
      result = await handler(body, requests.length - 1);
    }
    if (result.delayMs) await new Promise((resolve) => setTimeout(resolve, result.delayMs));
    res.writeHead(result.status ?? 200, {
      'content-type': result.sse ? 'text/event-stream' : 'application/json',
      connection: 'close',
      ...result.headers,
    });
    if (result.chunks) {
      for await (const chunk of result.chunks) {
        res.write(chunk);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    if (result.disconnect) {
      res.destroy();
      return;
    }
    res.end(result.text ?? JSON.stringify(result.response ?? nativeResponse()));
  });
  const address = await listenLoopbackFixture(server);
  const baseURL = `http://127.0.0.1:${address.port}/custom/v1`;
  return {
    requests,
    completionReviews,
    ...(await responsesFixtureModel(baseURL, undefined, admission)),
    baseURL,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

export function inProcessModelFixture(response: ProtocolJsonObject) {
  return responsesFixtureModel('http://fixture.invalid/custom/v1', async () => Response.json(response));
}

async function responsesFixtureModel(baseURL: string, transport?: typeof fetch, admission?: false) {
  const model = config.model;
  const profile: ProviderProfile = {
    id: model.providerId,
    revision: '1',
    protocol: 'openai-responses',
    baseURL,
    apiKeyRef: 'fixture-key',
    headers: {
      'x-secret': { kind: 'secret_ref', ref: 'fixture-header' },
      'x-client': { kind: 'literal', value: 'saturn' },
    },
    credentialScopeRef: 'fixture-tenant',
    codecId: 'saturn-responses',
    codecVersion: 1,
    models: { [model.modelId]: streamingCapabilities },
  };
  const registry = new ProviderRegistry();
  registry.register(profile);
  const gateway = createModelGateway(
    registry,
    {
      async resolve(ref) {
        return ref === 'fixture-key' ? 'test-only-key' : 'test-only-header';
      },
    },
    transport,
    undefined,
    admission,
  );
  const { binding } = await gateway.describe(model);
  const fullInput = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }];
  const request: ModelRequest = {
    id: 'request-1' as ModelRequest['id'],
    callGroupId: 'group',
    attempt: 1,
    agentSessionId: 'as' as ModelRequest['agentSessionId'],
    runId: 'run' as ModelRequest['runId'],
    turnId: 'turn' as ModelRequest['turnId'],
    model,
    binding,
    messages: [],
    responses: {
      version: 1,
      binding,
      epochId: 'epoch',
      decision: { kind: 'new' },
      instructions: 'Runtime instructions',
      fullInput,
      fullInputDigest: digest(fullInput),
      configurationDigest: digest({ binding, instructions: 'Runtime instructions', tools: [] }),
      replaySources: [],
      transport: { kind: 'local_replay' },
    },
    responsesOptions: { storage: 'local_stateless' },
    tools: [],
    output: { kind: 'text' },
    maxOutputTokens: 100,
    budget: { estimatedInputTokens: 20, reservedTotalTokens: 120, accuracy: 'conservative_estimate' },
    context: { surfaceSeq: 0, selectedMessageIds: [], assemblyHash: 'assembly', providerVersions: {} },
  };
  return {
    profile,
    registry,
    gateway,
    request: sealRequest(request),
  };
}

export function sealRequest(
  request: ModelRequest,
  placement = streamingCapabilities.responses.instructionPlacement,
): ModelRequest {
  const instructions =
    request.messages
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .join('\n\n') ||
    request.responses.instructions ||
    '';
  return {
    ...request,
    responses: {
      ...request.responses,
      configurationDigest: digest(
        modelConfiguration({
          binding: request.binding,
          instructions,
          placement,
          tools: request.tools,
          output: request.output,
          reasoning: request.responsesOptions.reasoning,
        }),
      ),
    },
  };
}

export const invocation = () => ({ signal: new AbortController().signal, timeoutMs: 5000 });
export async function stream(
  f: { gateway: ReturnType<typeof createModelGateway>; request: ModelRequest },
  options: ModelInvocationOptions = invocation(),
) {
  const events: ModelStreamEvent[] = [];
  for await (const event of f.gateway.stream(f.request, options)) events.push(event);
  return events;
}
