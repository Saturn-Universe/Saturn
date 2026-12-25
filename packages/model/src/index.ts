import { createRequire } from 'node:module';
import { z } from 'zod';
import { createOpenAI } from '@ai-sdk/openai';
import { generateText, streamText, jsonSchema, stepCountIs, Output } from 'ai';
import { createProviderFetch } from './provider-fetch.js';
import {
  NO_PROVIDER_CREDENTIAL,
  canonicalJson,
  defaultModelTotalTimeoutMs,
  isLoopbackProviderEndpoint,
  isOpenCodeGoEndpoint,
  modelConfiguration,
  providerProtocols,
} from '@saturn-universe/core';
import type {
  ModelCapabilities,
  ProviderBinding,
  ProviderProfile,
  ModelRef,
  ModelRequest,
  ModelResponse,
  ModelInvocationOptions,
  ModelGateway,
  ModelFailureDetails,
  ModelStreamEvent,
  ModelToolCall,
  JsonValue,
} from '@saturn-universe/core';
import { Admission, type ModelAdmissionOptions } from './admission.js';
export type { ModelAdmissionOptions } from './admission.js';
import { PoolRouter } from './pool.js';
import { GatewayError, classify, unsupportedCapability } from './errors.js';
import { decodeToolCalls, digest, responsesCodecs } from './codec.js';
export { resolveAnthropicThinkingBudget } from './sdk-adapter.js';
import { type SdkCapture, acceptSdkResponse, createSdkSettings, sdkStreamProgress } from './sdk-adapter.js';
import { sdkProviderFailure } from './provider-errors.js';
import { createWireBridge, type WireCapture, type WireProgress } from './wire.js';
export { GatewayError } from './errors.js';
export { digest, responsesCodec, responsesCodecV2, responsesCodecs } from './codec.js';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
const saturnUserAgent = `saturn/${version}`;

export interface CredentialVault {
  available?(ref: string): boolean;
  resolve(ref: string): Promise<string>;
}
function validProviderRoute({
  baseURL,
  protocol,
  connectTimeoutMs,
  apiKeyRef,
}: Pick<ProviderProfile, 'baseURL' | 'protocol' | 'connectTimeoutMs' | 'apiKeyRef'>): boolean {
  try {
    const endpoint = new URL(baseURL);
    return (
      providerProtocols.includes(protocol) &&
      (apiKeyRef !== NO_PROVIDER_CREDENTIAL || isLoopbackProviderEndpoint(baseURL)) &&
      ['https:', 'http:'].includes(endpoint.protocol) &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.search &&
      !endpoint.hash &&
      (connectTimeoutMs === undefined || (Number.isSafeInteger(connectTimeoutMs) && connectTimeoutMs > 0)) &&
      !endpoint.pathname.endsWith('/responses')
    );
  } catch {
    return false;
  }
}

export class ProviderRegistry {
  private readonly profiles = new Map<
    string,
    { profile: ProviderProfile; active: boolean; registration: symbol }
  >();
  register(profile: ProviderProfile): () => void {
    const profileRef = `${profile.id}@${profile.revision}`;
    if (
      !validProviderRoute(profile) ||
      [profile.pool, ...Object.values(profile.modelRoutes ?? {}).map((r) => r.pool)].some(
        (pool) =>
          pool &&
          (pool.members.length < 2 ||
            pool.members.length > 128 ||
            pool.members.some(
              (m) =>
                !m.apiKeyRef ||
                !m.modelId ||
                !Number.isSafeInteger(m.weight) ||
                m.weight < 1 ||
                !validProviderRoute({ ...m, protocol: profile.protocol }),
            )),
      ) ||
      Object.entries(profile.modelRoutes ?? {}).some(
        ([model, route]) =>
          !Object.hasOwn(profile.models, model) ||
          !validProviderRoute({
            apiKeyRef: profile.apiKeyRef,
            protocol: route.protocol ?? profile.protocol,
            baseURL: route.baseURL ?? profile.baseURL,
            ...(route.connectTimeoutMs !== undefined ? { connectTimeoutMs: route.connectTimeoutMs } : {}),
          }),
      ) ||
      !profile.apiKeyRef ||
      !profile.credentialScopeRef ||
      this.profiles.has(profileRef)
    )
      throw new GatewayError('profile_mismatch');
    if (
      Object.entries(profile.headers).some(
        ([key, value]) => /auth|api[-_]?key|token|secret|cookie/i.test(key) && value.kind !== 'secret_ref',
      )
    )
      throw new GatewayError('profile_mismatch');
    responsesCodecs.get(profile.codecId, profile.codecVersion);
    const registration = Symbol();
    this.profiles.set(profileRef, { profile: structuredClone(profile), active: true, registration });
    return () => {
      const entry = this.profiles.get(profileRef);
      if (entry?.registration === registration) entry.active = false;
    };
  }
  deactivate(profileRef: string): void {
    const entry = this.profiles.get(profileRef);
    if (entry) entry.active = false;
  }
  activate(profileRef: string): void {
    const entry = this.profiles.get(profileRef);
    if (entry) entry.active = true;
  }
  isActive(profileRef: string): boolean {
    return this.profiles.get(profileRef)?.active ?? false;
  }
  listActive(): readonly ProviderProfile[] {
    return [...this.profiles.values()]
      .filter((entry) => entry.active)
      .map((entry) => structuredClone(entry.profile));
  }
  /** Remove the profile after callers that need the old revision have drained. */
  release(profileRef: string): boolean {
    return this.profiles.delete(profileRef);
  }
  resolve(model: ModelRef): {
    profile: ProviderProfile;
    binding: ProviderBinding;
    capabilities: ModelCapabilities;
  } {
    const registered = this.profiles.get(model.profileRef)?.profile;
    if (!registered || registered.id !== model.providerId || !Object.hasOwn(registered.models, model.modelId))
      throw new GatewayError('profile_mismatch');
    const capabilities = registered.models[model.modelId]!;
    const route =
      registered.modelRoutes && Object.hasOwn(registered.modelRoutes, model.modelId)
        ? registered.modelRoutes[model.modelId]
        : undefined;
    const profile = route
      ? {
          ...registered,
          baseURL: route.baseURL ?? registered.baseURL,
          protocol: route.protocol ?? registered.protocol,
          ...(route.connectTimeoutMs !== undefined ? { connectTimeoutMs: route.connectTimeoutMs } : {}),
          ...(route.pool ? { pool: route.pool } : {}),
          ...(route.promptCache !== undefined ? { promptCache: route.promptCache } : {}),
        }
      : registered;
    const endpointFingerprint = digest(profile.pool ?? profile.baseURL.replace(/\/$/, ''));
    const capabilityDigest = digest(capabilities);
    const binding: ProviderBinding = {
      profileId: profile.id,
      profileRevision: profile.revision,
      endpointFingerprint,
      credentialScopeRef: profile.pool ? 'pool:' + endpointFingerprint : profile.credentialScopeRef,
      modelId: model.modelId,
      codecId: profile.codecId,
      codecVersion: profile.codecVersion,
      capabilityDigest,
      compatibilityKey: digest({
        endpointFingerprint,
        scope: profile.credentialScopeRef,
        model: model.modelId,
        codec: [profile.codecId, profile.codecVersion],
        capabilityDigest,
        ...(profile.protocol === 'openai-responses' ? {} : { protocol: profile.protocol }),
      }),
    };
    return structuredClone({ profile, binding, capabilities });
  }
}

// A Host may mount several Modes over one frozen catalog. They share counters
// and cooldowns, and retiring the snapshot releases its routers.
const schedulers = new WeakMap<ProviderRegistry, Map<string, Admission>>();
const sharedPools = new WeakMap<ProviderRegistry, Map<string, PoolRouter>>();
export function createModelGateway(
  registry: ProviderRegistry,
  credentials: CredentialVault,
  transportOverride?: typeof fetch,
  poolOwner: (model: ModelRef) => ProviderRegistry = () => registry,
  admission: false | ModelAdmissionOptions = {},
): ModelGateway & {
  poolStatus(model: ModelRef): ReturnType<PoolRouter['status']> | undefined;
} {
  const policy = new Admission(admission);
  const available = (ref: string) => credentials.available?.(ref) ?? true;
  function router(model: ModelRef, profile: ProviderProfile, binding: ProviderBinding) {
    const owner = poolOwner(model);
    let pools = sharedPools.get(owner);
    if (!pools) {
      pools = new Map();
      sharedPools.set(owner, pools);
    }
    const key = digest([binding, profile.pool ?? profile.apiKeyRef, policy.key]);
    let pool = pools.get(key);
    if (!pool) {
      const policies = schedulers.get(owner) ?? new Map<string, Admission>();
      const scheduler = policies.get(policy.key) ?? new Admission(admission);
      policies.set(policy.key, scheduler);
      schedulers.set(owner, policies);
      pool = new PoolRouter(
        profile.pool ?? {
          strategy: 'priority',
          stickyPerSession: false,
          members: [
            {
              providerId: profile.id,
              modelId: model.modelId,
              baseURL: profile.baseURL,
              apiKeyRef: profile.apiKeyRef,
              weight: 1,
            },
          ],
        },
        scheduler,
        !profile.pool,
      );
      pools.set(key, pool);
    }
    return pool;
  }
  type Lease = Awaited<ReturnType<PoolRouter['schedule']>>;
  function completed(response: ModelResponse, lease?: Lease): ModelResponse {
    if (!lease) return response;
    lease.finish(response.usage);
    if (lease.single) return response;
    return {
      ...response,
      poolMember: lease.member,
      continuation: {
        ...response.continuation,
        providerMetadata: { ...response.continuation.providerMetadata, poolMember: lease.member },
      },
    };
  }
  const fetchFor = createProviderFetch();
  async function prepare(
    request: ModelRequest,
    options: ModelInvocationOptions,
    timeouts: ReturnType<typeof startRequestTimeouts>,
    capture: WireCapture,
    selected: (lease: Lease) => void,
    onProgress?: (event: WireProgress) => void,
  ) {
    const { signal } = timeouts;
    signal.throwIfAborted();
    const { profile: logical, binding, capabilities } = registry.resolve(request.model);
    validateRequest(request, binding, capabilities, logical.protocol);
    const queuedAt = Date.now();
    const routes = router(request.model, logical, binding);
    const scheduling = {
      ...options,
      signal,
      ...(options.purpose === 'prewarm' && {
        yieldPrewarm: () =>
          timeouts.abort(
            new GatewayError('cancelled', false, true, undefined, 'Yielded to foreground recovery'),
          ),
      }),
    };
    let lease = await routes.schedule(request, scheduling, available, timeouts.expiresAt);
    selected(lease);
    signal.throwIfAborted();
    let queueMs = Math.max(0, Date.now() - queuedAt);
    let profile = logical;
    if (!lease.single) {
      const { baseURL, apiKeyRef, modelId, connectTimeoutMs } = lease.route;
      const { connectTimeoutMs: _timeout, ...common } = logical;
      profile = {
        ...common,
        baseURL,
        apiKeyRef,
        ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
      };
      request = { ...request, model: { ...request.model, modelId } };
      options = { ...options, promptCacheOnly: true };
    }
    const fetchProvider = transportOverride ?? fetchFor(profile.baseURL, profile.connectTimeoutMs);
    const openCodeGo = isOpenCodeGoEndpoint(new URL(profile.baseURL));
    const transport: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      if (profile.apiKeyRef === NO_PROVIDER_CREDENTIAL) {
        headers.delete('authorization');
        headers.delete('x-api-key');
        headers.delete('x-goog-api-key');
      }
      const userAgent = headers.get('user-agent');
      headers.set('user-agent', userAgent ? `${saturnUserAgent} ${userAgent}` : saturnUserAgent);
      if (openCodeGo) headers.set('x-opencode-session', request.agentSessionId);
      signal.throwIfAborted();
      // Auth and SDK preparation can race a sibling's 429 or DNS failure.
      // Credentials and request body are now bound to this exact route.
      while (!lease.valid()) {
        const since = Date.now();
        lease.withdraw();
        try {
          lease = await routes.schedule(request, scheduling, available, timeouts.expiresAt, lease.member);
        } catch (error) {
          timeouts.abort(error);
          throw error;
        }
        if (signal.aborted) lease.withdraw();
        signal.throwIfAborted();
        selected(lease);
        queueMs += Math.max(0, Date.now() - since);
      }
      timeouts.checkDeadline();
      timeouts.onActivity('awaiting_headers');
      options.onDispatch?.({ queueMs, ...(!lease.single && { poolMember: lease.member }) });
      const response = await fetchProvider(input, { ...init, headers });
      if (response.ok) lease.observe(response.headers);
      return response;
    };
    const { apiKey, headers, secrets } = await withAbort(signal, resolveAuthentication(profile, credentials));
    if (profile.protocol !== 'openai-responses')
      return {
        protocol: profile.protocol,
        settings: createSdkSettings(
          request,
          {
            protocol: profile.protocol,
            baseURL: profile.baseURL,
            ...(profile.promptCache !== undefined ? { promptCache: profile.promptCache } : {}),
            apiKey,
            headers,
            secrets,
          },
          capabilities,
          timeouts,
          transport,
          capture,
          options,
          onProgress !== undefined,
        ),
        capabilities,
        secrets,
      };
    const provider = createOpenAI({
      baseURL: profile.baseURL,
      apiKey,
      headers,
      fetch: createWireBridge(
        request,
        profile,
        capabilities,
        signal,
        capture,
        secrets,
        { ...timeouts, promptCacheOnly: options.promptCacheOnly === true },
        transport,
        onProgress,
      ),
    });
    const tools = Object.fromEntries(
      request.tools.map((tool) => [
        tool.wireName,
        { description: tool.description, inputSchema: jsonSchema(tool.inputSchema), strict: false },
      ]),
    );
    const settings = {
      model: provider.responses(request.model.modelId),
      prompt: 'Saturn native input is supplied by the Responses wire bridge.',
      tools,
      maxRetries: 0,
      stopWhen: stepCountIs(1),
      maxOutputTokens: request.maxOutputTokens,
      abortSignal: signal,
      providerOptions: {
        openai: {
          store: false,
          strictJsonSchema: request.output.kind === 'json',
          forceReasoning: capabilities.responses.reasoningModel,
        },
      },
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
      ...(request.output.kind === 'json'
        ? { output: Output.object({ schema: jsonSchema(request.output.schema), name: request.output.name }) }
        : {}),
    };
    return { protocol: profile.protocol, settings, capabilities, secrets };
  }
  async function execute(request: ModelRequest, options: ModelInvocationOptions): Promise<ModelResponse> {
    const timeouts = startRequestTimeouts(request, options);
    const capture: WireCapture & SdkCapture = { source: 'wire_json', sent: 0 };
    let lease: Lease | undefined;
    let sdkSecrets: readonly string[] | undefined;
    try {
      const prepared = await prepare(request, options, timeouts, capture, (l) => {
        lease = l;
      });
      if (prepared.protocol !== 'openai-responses') sdkSecrets = prepared.secrets;
      const result = await withAbort(timeouts.signal, generateText(prepared.settings));
      timeouts.signal.throwIfAborted();
      return completed(
        prepared.protocol === 'openai-responses'
          ? accept(request, capture, prepared.capabilities, result)
          : acceptSdkResponse(request, prepared.protocol, result, prepared.secrets, capture),
        lease,
      );
    } catch (error) {
      const failure = classify(
        capture.error ??
          (sdkSecrets
            ? sdkProviderFailure(error, sdkSecrets, request.tools.length > 0, capture.retryHeader)
            : error),
        timeouts.signal,
      ).withObservation(timeouts.details(), capture.usage);
      throw lease ? lease.fail(failure, false) : failure;
    } finally {
      timeouts.close();
    }
  }

  async function publishStream(
    request: ModelRequest,
    options: ModelInvocationOptions,
    timeouts: ReturnType<typeof startRequestTimeouts>,
    publish: (event: ModelStreamEvent) => void,
  ) {
    const capture: WireCapture & SdkCapture = { source: 'wire_json', sent: 0 };
    let lease: Lease | undefined;
    let sdkSecrets: readonly string[] | undefined;
    let partialOutput = false;
    const longFirstAttempt =
      options.purpose === 'main' && request.attempt === 1 && request.budget.estimatedInputTokens >= 256_000;
    const effort = request.responsesOptions.reasoning?.effort;
    if (longFirstAttempt && (!effort || ['none', 'off', 'minimal', 'low', 'medium'].includes(effort))) {
      timeouts.watchFirstOutput(
        () =>
          partialOutput ||
          !!capture.toolStarted ||
          !!capture.chatCommitted ||
          !!capture.usage ||
          !!capture.outputCompleted ||
          !!capture.response,
      );
    }
    let chat = false;
    const progressEvent = (event: ModelStreamEvent) => {
      if (
        event.type === 'activity'
          ? [
              'response.function_call_arguments.delta',
              'response.reasoning_text.delta',
              'tool-input-delta',
              'tool-call',
            ].includes(event.stage)
          : !('text' in event) || event.text.length > 0
      )
        partialOutput = true;
      publish(event);
    };
    try {
      const prepared = await prepare(
        request,
        options,
        timeouts,
        capture,
        (l) => {
          lease = l;
        },
        progressEvent,
      );
      if (prepared.protocol !== 'openai-responses') sdkSecrets = prepared.secrets;
      chat = prepared.protocol === 'openai-chat';
      if (!prepared.capabilities.streaming)
        throw unsupportedCapability('The provider does not support streaming.');
      const result = streamText({
        ...prepared.settings,
        onError: () => {
          /* SDK diagnostics stay inside the adapter. */
        },
      });
      const reader = result.fullStream.getReader();
      const progress =
        prepared.protocol === 'openai-responses'
          ? undefined
          : sdkStreamProgress(request, prepared.secrets, progressEvent);
      try {
        while (true) {
          const part = await withAbort(timeouts.signal, reader.read());
          if (part.done) break;
          if (part.value.type === 'error') throw part.value.error;
          if (part.value.type === 'tool-input-start' || part.value.type === 'tool-call') partialOutput = true;
          progress?.(part.value);
        }
      } finally {
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      timeouts.signal.throwIfAborted();
      const [text, content, toolCalls, usage, sdkResponse, finishReason] = await withAbort(
        timeouts.signal,
        Promise.all([
          result.text,
          result.content,
          result.toolCalls,
          result.usage,
          result.response,
          result.finishReason,
        ]),
      );
      timeouts.signal.throwIfAborted();
      const sdk = {
        text,
        content,
        toolCalls,
        usage,
        response: sdkResponse,
        finishReason,
      };
      const response =
        prepared.protocol === 'openai-responses'
          ? accept(request, capture, prepared.capabilities, sdk)
          : acceptSdkResponse(request, prepared.protocol, sdk, prepared.secrets, capture);
      for (const [callIndex, call] of response.toolCalls.entries())
        publish({
          type: 'tool_delta',
          requestId: request.id,
          callIndex,
          fragment: String(response.continuation.outputItems[call.outputIndex]!.value.arguments),
        });
      publish({ type: 'usage', requestId: request.id, usage: response.usage });
      publish({ type: 'finished', requestId: request.id, response: completed(response, lease) });
    } catch (error) {
      const failure = classify(
        capture.error ??
          (sdkSecrets
            ? sdkProviderFailure(error, sdkSecrets, request.tools.length > 0, capture.retryHeader)
            : error),
        timeouts.signal,
      ).withObservation(timeouts.details(), capture.usage);
      const partial = partialOutput || capture.toolStarted === true;
      const failed = (lease ? lease.fail(failure, partial) : failure).error;
      // An SSE error is a provider response, even if no token reached the user.
      // Keep it distinct from a local idle timer and a broken connection.
      const providerCode = timeouts.signal.aborted
        ? undefined
        : capture.httpStatus !== undefined
          ? `http_${capture.httpStatus}`
          : capture.error
            ? undefined
            : capture.chatError;
      const socketLost =
        failed.code === 'transport' &&
        (failed.details?.underlyingCode === 'UND_ERR_SOCKET' ||
          failed.details?.underlyingCode === 'ECONNRESET' ||
          (failed.details?.underlyingCode === undefined &&
            failed.details?.causes?.[0]?.message === 'terminated'));
      // Change transport once in an existing retry slot, never after output or usage.
      const silent = failed.details?.timeoutKind === 'first_output' && !options.signal.aborted;
      const retryAsJson =
        chat &&
        lease?.single &&
        longFirstAttempt &&
        !partial &&
        !capture.usage &&
        !failed.usage &&
        (!timeouts.signal.aborted || silent) &&
        !capture.chatCommitted &&
        failed.retryable &&
        (silent ||
          ((failed.details?.phase === 'stream_idle' || failed.details?.phase === 'awaiting_first_frame') &&
            (socketLost ||
              (failed.code === 'provider_internal' &&
                !failure.poolFailure &&
                (providerCode === 'sse_error' ||
                  providerCode === 'sse_timeout' ||
                  providerCode === 'http_502' ||
                  providerCode === 'http_504')))));
      publish({
        type: 'failed',
        requestId: request.id,
        error: {
          ...failed,
          ...(providerCode ? { providerCode } : {}),
          ...(retryAsJson ? { retryWithoutStreaming: true } : {}),
        },
      });
    } finally {
      timeouts.close();
    }
  }
  return {
    poolStatus(model) {
      const { profile, binding } = registry.resolve(model);
      return profile.pool ? router(model, profile, binding).status(available) : undefined;
    },
    async describe(model) {
      const { binding, capabilities } = registry.resolve(model);
      return { binding, capabilities };
    },
    validateRequest(request) {
      const { profile, binding, capabilities } = registry.resolve(request.model);
      validateRequest(request, binding, capabilities, profile.protocol);
    },
    execute,
    generate: execute,
    async *stream(request, options): AsyncIterable<ModelStreamEvent> {
      yield { type: 'started', requestId: request.id };
      const timeouts = startRequestTimeouts(request, options);
      let cancelled = false;
      // Wire-only frames may never produce a part in the SDK stream.
      const events = new ReadableStream<ModelStreamEvent>({
        start(controller) {
          void publishStream(request, options, timeouts, (event) => {
            if (!cancelled) controller.enqueue(event);
          }).then(
            () => {
              if (!cancelled) controller.close();
            },
            (error: unknown) => {
              if (!cancelled) controller.error(error);
            },
          );
        },
        cancel() {
          cancelled = true;
          timeouts.close();
        },
      });
      yield* events;
    },
  };
}

function startRequestTimeouts(request: ModelRequest, options: ModelInvocationOptions) {
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const idleMs = options.streamIdleTimeoutMs ?? options.timeoutMs;
  const totalMs =
    options.requestTotalTimeoutMs ??
    defaultModelTotalTimeoutMs(
      Math.max(idleMs, options.timeoutMs),
      request.responsesOptions.reasoning?.effort,
    );
  let hasOutput: (() => boolean) | undefined;
  let firstOutput: ReturnType<typeof setTimeout> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let total: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let phase: ModelFailureDetails['phase'] = 'queued';
  const startedAt = performance.now();
  const details = (): ModelFailureDetails => ({
    phase,
    elapsedMs: Math.round(performance.now() - startedAt),
  });
  const expire = (timeoutKind: NonNullable<ModelFailureDetails['timeoutKind']>, message: string) =>
    controller.abort(
      new GatewayError(
        'timeout',
        timeoutKind !== 'deadline' && phase !== 'queued',
        phase !== 'queued',
        undefined,
        message,
        {
          details: { ...details(), timeoutKind },
        },
      ),
    );
  const clear = () => {
    clearTimeout(idle);
    clearTimeout(firstOutput);
    clearTimeout(total);
    clearTimeout(deadline);
  };
  const onActivity = (nextPhase = phase) => {
    if (signal.aborted) return;
    phase = nextPhase;
    // Queue time and heartbeats must not consume or extend the first-output budget.
    const firstOutputMs = 120_000;
    if (
      phase === 'awaiting_headers' &&
      hasOutput &&
      !firstOutput &&
      idleMs > firstOutputMs &&
      totalMs > firstOutputMs
    ) {
      firstOutput = setTimeout(() => {
        if (!hasOutput?.()) expire('first_output', 'Model stream produced no output');
      }, firstOutputMs);
    }
    clearTimeout(idle);
    idle = setTimeout(() => expire('idle', 'Model stream idle timeout'), idleMs);
  };
  if (!signal.aborted) {
    signal.addEventListener('abort', clear, { once: true });
    total = setTimeout(() => expire('total', 'Model request total timeout'), totalMs);
    if (options.deadlineTimeoutMs !== undefined)
      deadline = setTimeout(
        () => expire('deadline', 'Run or Turn deadline reached during model request'),
        options.deadlineTimeoutMs,
      );
  }
  const expiresAt = Date.now() + Math.min(totalMs, options.deadlineTimeoutMs ?? Infinity);
  return {
    signal,
    onActivity,
    watchFirstOutput: (received: () => boolean) => {
      hasOutput = received;
    },
    details,
    expiresAt,
    checkDeadline: () => {
      if (Date.now() < expiresAt) return;
      if ((options.deadlineTimeoutMs ?? Infinity) <= totalMs)
        expire('deadline', 'Run or Turn deadline reached during model request');
      else expire('total', 'Model request total timeout');
      signal.throwIfAborted();
    },
    abort: (error: unknown) => controller.abort(error),
    close: () => controller.abort(),
  };
}

async function withAbort<T>(signal: AbortSignal, pending: Promise<T>): Promise<T> {
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function resolveAuthentication(profile: ProviderProfile, credentials: CredentialVault) {
  const headers: Record<string, string> = {};
  const secrets: string[] = [];
  try {
    for (const [key, value] of Object.entries(profile.headers)) {
      const resolved = value.kind === 'secret_ref' ? await credentials.resolve(value.ref) : value.value;
      headers[key] = resolved;
      if (value.kind === 'secret_ref') secrets.push(resolved);
    }
    const apiKey =
      profile.apiKeyRef === NO_PROVIDER_CREDENTIAL ? '' : await credentials.resolve(profile.apiKeyRef);
    if (profile.apiKeyRef !== NO_PROVIDER_CREDENTIAL) secrets.push(apiKey);
    for (const member of profile.pool?.members ?? []) {
      if (member.apiKeyRef !== profile.apiKeyRef && credentials.available?.(member.apiKeyRef) !== false) {
        const secret = await credentials.resolve(member.apiKeyRef).catch(() => undefined);
        if (secret?.trim()) secrets.push(secret);
      }
    }
    if (secrets.some((secret) => !secret.trim())) throw new GatewayError('auth');
    return { apiKey, headers, secrets };
  } catch {
    throw new GatewayError('auth');
  }
}

function validateRequest(
  request: ModelRequest,
  binding: ProviderBinding,
  capabilities: ModelCapabilities,
  protocol: ProviderProfile['protocol'],
): void {
  if (
    canonicalJson(request.binding) !== canonicalJson(binding) ||
    canonicalJson(request.responses.binding) !== canonicalJson(binding)
  )
    throw new GatewayError('profile_mismatch');
  if (request.responses.fullInputDigest !== digest(request.responses.fullInput))
    throw new GatewayError('continuation_mismatch');
  const r = capabilities.responses;
  const options = request.responsesOptions;
  const instructions =
    request.messages
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .join('\n\n') ||
    request.responses.instructions ||
    '';
  if (
    request.responses.configurationDigest !==
    digest(
      modelConfiguration({
        binding,
        instructions,
        placement: r.instructionPlacement,
        tools: request.tools,
        output: request.output,
        reasoning: options.reasoning,
      }),
    )
  )
    throw new GatewayError('continuation_mismatch');
  if (r.instructionPlacement === 'instructions' && request.responses.instructions !== instructions)
    throw new GatewayError('continuation_mismatch');
  validateCapabilities(request, capabilities, protocol);
  if (new Set(request.tools.map((t) => t.wireName)).size !== request.tools.length)
    throw new GatewayError('invalid_request');
  for (const value of request.responses.fullInput)
    if (
      value.type === 'item_reference' ||
      (protocol === 'openai-responses' &&
        value.type === 'reasoning' &&
        (typeof value.encrypted_content !== 'string' || !value.encrypted_content))
    )
      throw new GatewayError('continuation_unavailable');
}

function validateCapabilities(
  request: ModelRequest,
  capabilities: ModelCapabilities,
  protocol: ProviderProfile['protocol'],
): void {
  const r = capabilities.responses,
    options = request.responsesOptions;
  const nativeResponses = protocol === 'openai-responses';
  if (nativeResponses && r.store === 'unsupported')
    throw unsupportedCapability('The Responses provider cannot disable store.');
  if (nativeResponses && r.truncation === 'unsupported')
    throw unsupportedCapability('The Responses provider cannot disable truncation.');
  if (request.tools.length && !capabilities.tools)
    throw unsupportedCapability('The provider does not support tools.');
  if (request.output.kind === 'json' && !capabilities.structuredOutput)
    throw unsupportedCapability('The provider does not support structuredOutput for JSON output.');
  if (request.maxOutputTokens > capabilities.maxOutputTokens || request.maxOutputTokens < 1)
    throw unsupportedCapability('maxOutputTokens is outside the provider limits.');
  if (
    options.reasoning?.effort &&
    (!r.reasoningModel ||
      (nativeResponses &&
        r.reasoningEfforts.length > 0 &&
        !r.reasoningEfforts.includes(options.reasoning.effort)))
  )
    throw unsupportedCapability('The provider does not support the requested reasoning.effort.');
  if (options.reasoning?.summary && (!nativeResponses || !r.reasoningSummary))
    throw unsupportedCapability('The provider does not support reasoning.summary.');
  if (
    options.reasoning?.context &&
    (!nativeResponses || !r.reasoningContexts.includes(options.reasoning.context))
  )
    throw unsupportedCapability('The provider does not support the requested reasoning.context.');
  if (options.parallelToolCalls !== undefined && (protocol === 'gemini' || !r.parallelToolCallsParameter))
    throw unsupportedCapability('The provider does not accept the parallelToolCalls option.');
  if (options.metadata && (!nativeResponses || !r.metadataParameter))
    throw unsupportedCapability('The provider does not support request metadata.');
  if (options.extensionOptions)
    throw unsupportedCapability('The provider does not support extensionOptions.');
  if (options.parallelToolCalls === true && !capabilities.parallelToolCalls)
    throw unsupportedCapability('The provider does not support parallelToolCalls.');
  if (nativeResponses && r.encryptedReasoning === 'required' && r.encryptedContentInclude === 'unsupported')
    throw unsupportedCapability(
      'encryptedReasoning requires include support for reasoning.encrypted_content.',
    );
}

interface SdkResult {
  text: string;
  content?: readonly { type: string; text?: string; providerMetadata?: Readonly<Record<string, unknown>> }[];
  toolCalls: readonly { toolCallId: string; toolName: string; input: unknown }[];
  usage: {
    inputTokens: number | undefined;
    outputTokens: number | undefined;
    inputTokenDetails?: { cacheReadTokens: number | undefined };
    outputTokenDetails?: { reasoningTokens: number | undefined };
  };
  response: { id: string };
}

function accept(
  request: ModelRequest,
  capture: WireCapture,
  capabilities: ModelCapabilities,
  sdk: SdkResult,
): ModelResponse {
  const raw = capture.response;
  if (!raw) throw new GatewayError('native_capture_incomplete');
  const outputItems = raw.outputItems;
  if (
    capabilities.responses.assistantPhase === 'not_emitted' &&
    outputItems.some(
      (item) => item.kind === 'message' && item.value.phase !== null && item.value.phase !== undefined,
    )
  )
    throw unsupportedCapability(
      'The provider emitted a message phase with assistantPhase set to not_emitted.',
    );
  const content = outputItems.flatMap((item) =>
    item.kind === 'message'
      ? item.value.content.map((part) => ({
          type: 'text' as const,
          text: String(part.type === 'refusal' ? part.refusal : part.text),
        }))
      : [],
  );
  const toolCalls = decodeToolCalls(request, outputItems);
  const nativeText = content.map((part) => part.text).join('');
  const usage = raw.usage;
  if (sdk.usage.inputTokens !== usage.input_tokens || sdk.usage.outputTokens !== usage.output_tokens)
    throw new GatewayError('invalid_output');
  const incomplete = raw.incomplete_details;
  const cached = usage.input_tokens_details?.cached_tokens;
  const reasoning = usage.output_tokens_details?.reasoning_tokens;
  if (
    (cached !== undefined && sdk.usage.inputTokenDetails?.cacheReadTokens !== cached) ||
    (reasoning !== undefined && sdk.usage.outputTokenDetails?.reasoningTokens !== reasoning)
  )
    throw new GatewayError('continuation_mismatch');
  const finishReason =
    raw.status === 'incomplete'
      ? incomplete?.reason === 'content_filter'
        ? 'content_filter'
        : 'length'
      : toolCalls.length
        ? 'tool_calls'
        : outputItems.some(
              (item) => item.kind === 'message' && item.value.content.some((part) => part.type === 'refusal'),
            )
          ? 'content_filter'
          : 'stop';
  if (finishReason === 'length' || finishReason === 'content_filter') {
    // A terminal incomplete envelope is authoritative. The SDK may omit its partial output.
    if (sdk.response.id !== raw.id) throw new GatewayError('continuation_mismatch');
  } else if (capture.source !== 'wire_sse' || capabilities.responses.encryptedReasoning === 'required') {
    validateSdkResponse(raw, sdk, toolCalls, nativeText);
  }
  const messageItems = outputItems.filter((item) => item.kind === 'message');
  const hasCommentary = messageItems.some((item) => item.value.phase === 'commentary');
  const hasFinalAnswer = messageItems.some((item) => item.value.phase === 'final_answer');
  const hasFinal =
    messageItems.length > 0 &&
    (capabilities.responses.assistantPhase === 'not_emitted' || hasFinalAnswer || !hasCommentary);
  const turnDisposition = toolCalls.length
    ? 'tool_calls'
    : finishReason === 'stop' && hasFinal && nativeText.trim()
      ? 'final'
      : 'continue';
  let structuredOutput: JsonValue | undefined;
  if (request.output.kind === 'json' && turnDisposition === 'final') {
    try {
      structuredOutput = JSON.parse(nativeText) as JsonValue;
      if (!z.fromJSONSchema(request.output.schema).safeParse(structuredOutput).success)
        throw new GatewayError('invalid_output');
    } catch {
      throw new GatewayError('invalid_output');
    }
  }
  return {
    requestId: request.id,
    providerResponseId: raw.id,
    content,
    toolCalls,
    ...(structuredOutput === undefined ? {} : { structuredOutput }),
    turnDisposition,
    finishReason,
    usage: {
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      accuracy: 'reported',
      ...(cached === undefined ? {} : { cachedInputTokens: cached }),
      ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
    },
    continuation: {
      version: 1,
      protocol: 'openai-responses',
      binding: request.binding,
      epochId: request.responses.epochId,
      responseId: raw.id,
      sourceRequestId: request.id,
      requestInputDigest: request.responses.fullInputDigest,
      configurationDigest: request.responses.configurationDigest,
      outputItems,
      outputDigest: digest(outputItems.map((item) => item.value)),
      providerMetadata: {
        responseId: raw.id,
        ...(raw.reasoningSummary === undefined ? {} : { reasoningSummary: raw.reasoningSummary }),
        ...(raw.normalization === undefined ? {} : { normalization: raw.normalization }),
        ...(raw.reasoning?.context === undefined ? {} : { reasoningContext: raw.reasoning.context }),
        ...(raw.model === undefined ? {} : { model: raw.model }),
        ...(raw.service_tier === null || raw.service_tier === undefined
          ? {}
          : { serviceTier: raw.service_tier }),
      },
      capture: { source: capture.source, complete: true },
    },
  };
}

function validateSdkResponse(
  raw: NonNullable<WireCapture['response']>,
  sdk: SdkResult,
  toolCalls: readonly ModelToolCall[],
  nativeText: string,
): void {
  const outputItems = raw.outputItems;
  const sdkCalls = new Map(sdk.toolCalls.map((call) => [call.toolCallId, call]));
  const nativeCallIds = new Set(toolCalls.map((call) => call.providerCallId));
  const texts = sdk.content?.filter((part) => part.type === 'text') ?? [];
  const textById = new Map<string, string>();
  for (const part of texts) {
    const metadata = part.providerMetadata?.openai as { itemId?: string; phase?: string } | undefined;
    if (!metadata?.itemId) throw new GatewayError('continuation_mismatch');
    textById.set(metadata.itemId, (textById.get(metadata.itemId) ?? '') + (part.text ?? ''));
    const native = outputItems.find((item) => item.kind === 'message' && item.value.id === metadata.itemId);
    if (
      !native ||
      (metadata.phase !== undefined && metadata.phase !== null && metadata.phase !== native.value.phase)
    )
      throw new GatewayError('continuation_mismatch');
  }
  const textMatches = texts.length
    ? outputItems
        .filter((item) => item.kind === 'message')
        .every(
          (item) =>
            item.kind === 'message' &&
            (textById.get(item.value.id) ?? '') ===
              item.value.content.map((part) => (part.type === 'refusal' ? part.refusal : part.text)).join(''),
        )
    : sdk.text === nativeText;
  if (
    sdk.response.id !== raw.id ||
    !textMatches ||
    sdkCalls.size !== sdk.toolCalls.length ||
    sdk.toolCalls.some((call) => !nativeCallIds.has(call.toolCallId)) ||
    toolCalls.some((call) => {
      const normalized = sdkCalls.get(call.providerCallId);
      // The SDK may omit a malformed call. Keep its native identity and invalid arguments
      // so the executor can answer that exact call with INVALID_ARGUMENTS.
      if (!normalized) return call.arguments.kind !== 'invalid';
      return (
        normalized.toolName !== outputItems[call.outputIndex]!.value.name ||
        (call.arguments.kind === 'json' &&
          canonicalJson(normalized.input) !== canonicalJson(call.arguments.value))
      );
    })
  )
    throw new GatewayError('continuation_mismatch');
}
