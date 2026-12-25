import type { ModelError, ModelErrorCode } from '@saturn-universe/core';

export class GatewayError extends Error {
  readonly error: ModelError;
  constructor(
    code: ModelErrorCode,
    retryable = false,
    outcomeUnknown = false,
    retryAfterMs?: number,
    message = `Model request failed: ${code}`,
    extra?: Pick<ModelError, 'details' | 'usage' | 'pool'> & ErrorOptions,
    readonly poolFailure?: 'throttle' | 'token_throttle' | 'quarantine',
  ) {
    super(message, extra?.cause === undefined ? undefined : { cause: extra.cause });
    this.name = 'ModelGatewayError';
    this.error = {
      code,
      message: this.message,
      retryable,
      outcomeUnknown,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(extra?.pool ? { pool: extra.pool } : {}),
      ...(extra?.details ? { details: extra.details } : {}),
      ...(extra?.usage ? { usage: extra.usage } : {}),
    };
  }

  withObservation(details: ModelError['details'], usage: ModelError['usage']): GatewayError {
    const error = this.error;
    const observedDetails = error.details ?? details;
    const observedUsage = error.usage ?? usage;
    return new GatewayError(
      error.code,
      error.retryable,
      observedDetails?.phase === 'queued' ? false : error.outcomeUnknown,
      error.retryAfterMs,
      error.message,
      {
        ...(error.pool ? { pool: error.pool } : {}),
        ...(observedDetails ? { details: observedDetails } : {}),
        ...(observedUsage ? { usage: observedUsage } : {}),
        cause: this.cause,
      },
      this.poolFailure,
    );
  }
}

export function unsupportedCapability(reason: string): GatewayError {
  return new GatewayError('unsupported_capability', false, false, undefined, reason);
}

export function classify(error: unknown, signal: AbortSignal): GatewayError {
  if (signal.aborted) {
    if (signal.reason instanceof GatewayError) return signal.reason;
    return new GatewayError(
      signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled',
      signal.reason?.name === 'TimeoutError',
      true,
    );
  }
  if (error instanceof GatewayError) return error;
  return new GatewayError('protocol');
}
