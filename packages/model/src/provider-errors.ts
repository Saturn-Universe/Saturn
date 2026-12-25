import { stripVTControlCharacters } from 'node:util';
import { APICallError, StreamProviderError } from 'ai';
import { z } from 'zod';
import type { ModelErrorCode, ModelFailureDetails } from '@saturn-universe/core';
import { GatewayError } from './errors.js';

const transportCode =
  /^(?:E(?:CONNRESET|TIMEDOUT|CONNREFUSED|PIPE|HOSTUNREACH|NETUNREACH|NOTFOUND|AI_AGAIN|CONNABORTED|ADDRNOTAVAIL)|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|ABORTED|RESPONSE_STATUS_CODE)|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)$/;
const transportMessage =
  /\b(?:fetch failed|terminated|other side closed|socket hang up|connection (?:reset|refused|closed)|(?:connect|headers|body|connection) timeout(?: error)?|read ECONNRESET|connect (?:ECONNREFUSED|ETIMEDOUT)|getaddrinfo (?:ENOTFOUND|EAI_AGAIN))\b/i;

export function transportFailure(error: unknown, details: ModelFailureDetails, secrets: readonly string[]) {
  const causes: { code?: string; message: string }[] = [];
  const seen = new Set<unknown>();
  let underlyingCode: string | undefined;
  let connecting = false;
  for (let cause = error; cause && typeof cause === 'object' && !seen.has(cause) && causes.length < 8; ) {
    seen.add(cause);
    const { code, message, cause: nested } = cause as { code?: unknown; message?: unknown; cause?: unknown };
    const safeCode = typeof code === 'string' && transportCode.test(code) ? code : undefined;
    if (safeCode) {
      underlyingCode = safeCode;
      // Socket timeouts and resets can also happen after upload or mid-stream.
      // Only override the phase for a confirmed connect syscall.
      connecting = 'syscall' in cause && cause.syscall === 'connect';
    }
    const redacted = providerDiagnostic(message, secrets, 4096);
    causes.push({
      ...(safeCode ? { code: safeCode } : {}),
      message: transportMessage.exec(redacted)?.[0] ?? 'Transport exception',
    });
    cause = nested;
  }
  return new GatewayError('transport', true, true, undefined, undefined, {
    cause: error,
    details: {
      ...details,
      ...(underlyingCode ? { underlyingCode } : {}),
      ...(underlyingCode && /^(ENOTFOUND|EAI_AGAIN)$/.test(underlyingCode)
        ? { phase: 'dns' as const }
        : underlyingCode &&
            (connecting ||
              /^(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/.test(underlyingCode))
          ? { phase: 'connect' as const }
          : {}),
      ...(causes.length ? { causes } : {}),
    },
  });
}

const errorEnvelope = z.object({ error: z.unknown().optional() });
const diagnosticFields = z.object({
  code: z.string().nullish().catch(undefined),
  type: z.string().nullish().catch(undefined),
  status: z.string().nullish().catch(undefined),
  param: z.string().nullish().catch(undefined),
  message: z.string().nullish().catch(undefined),
});

function readDiagnostic(value: unknown) {
  const error = errorEnvelope.safeParse(value).data?.error ?? value;
  const diagnostic = diagnosticFields.safeParse(error).data;
  const plainText = typeof error === 'string';
  return { ...diagnostic, message: plainText ? error : diagnostic?.message, plainText };
}

function providerDiagnostic(value: unknown, secrets: readonly string[], limit: number): string {
  if (typeof value !== 'string') return '';
  const redact = (text: string) => {
    for (const secret of [...secrets].sort((a, b) => b.length - a.length))
      if (secret) text = text.replaceAll(secret, '[REDACTED]');
    return text;
  };
  const clean = stripVTControlCharacters(redact(value))
    .replace(/\s+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim();
  return redact(clean)
    .replace(/\b(?:Bearer|Basic)\s+[^\s"'<>]+|\b[a-z][\w+.-]*:\/\/[^\s"'<>]+/gi, '[REDACTED]')
    .replace(/\b(?:sk-[\w-]{8,}|AIza[\w-]{20,})\b/g, '[REDACTED]')
    .replace(
      /\b(api[ _-]?key|access[ _-]?token|secret|password)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1=[REDACTED]',
    )
    .slice(0, limit);
}

const overflowCodes = new Set([
  'contextlengthexceeded',
  'contextwindowexceeded',
  'contextexceeded',
  'contextoverflow',
  'requesttoolarge',
  'prompttoolong',
  'inputtoolong',
  'inputtokencountexceeded',
  'toomanyinputtokens',
  'toomanytokens',
]);
const overflowMessages = [
  /\b(?:max(?:imum)?|model(?:'s)?)\s+(?:allowed\s+)?context (?:length|window|size|limit)\b/i,
  /\bcontext (?:length|window|size|limit)\b.{0,48}\b(?:exceeded|overflow|too (?:long|large))\b/i,
  /\b(?:input|prompt|conversation|request messages?) (?:is |are )?too (?:long|large)\b/i,
  /\btoo many (?:input |prompt )?tokens\b/i,
  /\b(?:input|prompt|conversation|messages|(?:total|request) tokens)\b[^.!?]{0,100}\b(?:exceeds?|exceeding|longer than|greater than|over) (?:the )?(?:(?:model(?:'s)? )?(?:maximum|max|allowed)\b|(?:model(?:'s)? )?context\b|\d+\s*tokens\b)/i,
  /\b(?:exceed(?:s|ed|ing)?|over)\s+(?:the )?(?:(?:model(?:'s)? )?(?:maximum|max|allowed)\s+)?(?:context (?:length|window|size|limit)|(?:prompt |input )token (?:limit|count))\b/i,
];

function errorCode(diagnostic: ReturnType<typeof readDiagnostic>, status?: number): ModelErrorCode {
  if (status === 408 || status === 499) return 'timeout';
  const codes = [diagnostic.code, diagnostic.type, diagnostic.status].map(
    (code) => code?.toLowerCase() ?? '',
  );
  const has = (...values: string[]) => codes.some((code) => values.includes(code));
  if (codes.some((code) => overflowCodes.has(code.replace(/[^a-z\d]/g, '')))) return 'context_overflow';
  if (
    status === 401 ||
    status === 403 ||
    has(
      'invalid_api_key',
      'authentication_error',
      'permission_denied',
      'insufficient_permissions',
      'unauthenticated',
    )
  )
    return 'auth';
  if (
    status === 429 ||
    has('rate_limit_exceeded', 'rate_limit_error', 'insufficient_quota', 'resource_exhausted')
  )
    return 'rate_limit';
  const message = diagnostic.message?.slice(0, 4096).replace(/\s+/gu, ' ') ?? '';
  if (overflowMessages.some((pattern) => pattern.test(message))) return 'context_overflow';
  if (
    (status !== undefined && status >= 500) ||
    has('server_error', 'internal_server_error', 'internal_error', 'overloaded_error', 'unavailable')
  )
    return 'provider_internal';
  return status !== undefined || has('invalid_request_error', 'invalid_request', 'invalid_argument')
    ? 'invalid_request'
    : 'provider_internal';
}

function rejectsTools({ message, code, param }: ReturnType<typeof readDiagnostic>): boolean {
  if (
    code === 'tools_not_supported' ||
    (param === 'tools' &&
      ['unsupported_parameter', 'unknown_parameter', 'unrecognized_parameter'].includes(code ?? ''))
  )
    return true;
  return /\b(?:does not support|doesn't support|do not support|unknown (?:parameter|field)|unrecognized (?:parameter|field)|unsupported (?:parameter|field))\W+(?:the\s+)?(?:tools\b|tool calling\b|function calling\b)|\b(?:tools|tool calling|function calling)\W+(?:(?:parameter|field|is|are)\W+)*(?:not supported|unsupported|not allowed)\b/i.test(
    message?.slice(0, 4096) ?? '',
  );
}

interface FailureOptions {
  status?: number | undefined;
  retry?: string | null | undefined;
  secrets?: readonly string[];
  hasTools?: boolean;
}

export function providerFailure(
  value: unknown,
  { status, retry, secrets = [], hasTools }: FailureOptions = {},
): GatewayError {
  const diagnostic = readDiagnostic(value);
  const code = errorCode(diagnostic, status);
  // Keep pool-only signals separate from the single-credential retry policy.
  const reason = [
    diagnostic.code,
    diagnostic.type,
    diagnostic.status,
    diagnostic.message?.slice(0, 512),
  ].join(' ');
  const poolFailure =
    status === 402 ||
    /\b(?:insufficient[_ ](?:quota|balance)|quota[_ ]exhausted|plan[_ ]expired|billing[_ ]hard[_ ]limit|expired[_ ](?:plan|api[_ ]key))\b/i.test(
      reason,
    )
      ? 'quarantine'
      : code === 'rate_limit' &&
          diagnostic.code === 'rate_limit_exceeded' &&
          /\btokens per min(?:ute)?\b|\bTPM\b/i.test(reason)
        ? 'token_throttle'
        : /\b(?:concurrency[_ ]limit(?:[_ ]exceeded)?|too[_ ]many[_ ]requests|rate[_ ]limit[_ ]exceeded)\b/i.test(
              reason,
            )
          ? 'throttle'
          : undefined;
  const is4xx = status !== undefined && status >= 400 && status < 500;
  let message: string | undefined;
  if (is4xx && (!diagnostic.plainText || code === 'context_overflow')) {
    const providerCode = providerDiagnostic(diagnostic.code ?? diagnostic.status, secrets, 64);
    const parameter = providerDiagnostic(diagnostic.param, secrets, 64);
    const reason = providerDiagnostic(diagnostic.message, secrets, 400);
    const fields = [providerCode, parameter && `param=${parameter}`, reason].filter(Boolean);
    if (fields.length) message = `HTTP ${status} · ${fields.join(' · ')}`.slice(0, 400);
  }
  if (
    hasTools &&
    (status === undefined || is4xx) &&
    code !== 'context_overflow' &&
    code !== 'timeout' &&
    rejectsTools(diagnostic)
  )
    return new GatewayError(
      'unsupported_capability',
      false,
      false,
      undefined,
      ['The configured model or endpoint does not support tool calling.', message]
        .filter(Boolean)
        .join(' ')
        .slice(0, 400),
    );
  // Responses can report a token limit inside HTTP 200 SSE without Retry-After.
  const hint =
    code === 'rate_limit' && diagnostic.code === 'rate_limit_exceeded'
      ? /\bplease try again in (\d{1,6}(?:\.\d{1,3})?)(ms|s)\b/i.exec(diagnostic.message ?? '')
      : undefined;
  const hintMs = hint ? Number(hint[1]) * (hint[2]?.toLowerCase() === 'ms' ? 1 : 1000) : undefined;
  const delay =
    retry === undefined || retry === null
      ? hintMs && hintMs <= 60_000
        ? hintMs
        : undefined
      : /^\d+(\.\d+)?$/.test(retry)
        ? Number(retry) * 1000
        : Math.max(0, Date.parse(retry) - Date.now());
  return new GatewayError(
    code,
    code === 'rate_limit' ||
      code === 'provider_internal' ||
      code === 'context_overflow' ||
      code === 'timeout',
    code === 'timeout',
    delay !== undefined && Number.isSafeInteger(Math.ceil(delay)) ? Math.ceil(delay) : undefined,
    message,
    undefined,
    poolFailure,
  );
}

/** Provider errors embedded in an otherwise successful SDK stream. */
export function sdkProviderFailure(
  error: unknown,
  secrets: readonly string[],
  hasTools: boolean,
  retry?: string,
): unknown {
  if (StreamProviderError.isInstance(error))
    return providerFailure(error.data ?? error, { status: error.statusCode, secrets, hasTools, retry });
  if (APICallError.isInstance(error)) {
    let value = error.data;
    if (value === undefined && error.responseBody) {
      try {
        value = JSON.parse(error.responseBody) as unknown;
      } catch {
        value = error.responseBody;
      }
    }
    return providerFailure(value ?? error.message, {
      status: error.statusCode,
      retry: error.responseHeaders?.['retry-after'],
      secrets,
      hasTools,
    });
  }
  if (error && typeof error === 'object' && !(error instanceof Error)) {
    const diagnostic = readDiagnostic(error);
    if (diagnostic.code || diagnostic.type || diagnostic.status || diagnostic.message) {
      const status = z.object({ statusCode: z.number().int().min(400).max(599).optional() }).safeParse(error)
        .data?.statusCode;
      return providerFailure(error, { status, secrets, hasTools, retry });
    }
  }
  return error;
}
