import type { BudgetUsage, JsonValue, LoggerPort } from './contracts.js';

export class RuntimeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RuntimeError';
  }
}

export class BudgetError extends RuntimeError {
  constructor(
    code: string,
    readonly budget: BudgetUsage,
  ) {
    super(code, `Budget ${budget.resource}: ${budget.required ?? budget.used}/${budget.max}`);
  }
}

/** Preserve the actual tool policy even when no assembly fits the window. */
export class ContextWindowError extends BudgetError {
  constructor(
    code: 'CONTEXT_BUDGET_EXCEEDED' | 'CONTINUATION_BUDGET_EXCEEDED',
    readonly requiredTokens: number,
    readonly allowedTokens: number,
    readonly canReadToolResults: boolean,
  ) {
    super(code, { resource: 'context', used: 0, max: allowedTokens, required: requiredTokens });
  }
}

export function reportDiagnostic(
  logger: LoggerPort,
  error: unknown,
  diagnosticId: string,
  code: string,
  fields: Readonly<Record<string, JsonValue>> = {},
  message = 'Runtime diagnostic',
): void {
  logger.error(
    {
      ...fields,
      diagnosticId,
      code,
      errorName: error instanceof Error ? error.name : 'UnknownError',
      errorMessage:
        error instanceof Error ? error.message : typeof error === 'string' ? error : 'Non-error exception',
      stack: error instanceof Error ? (error.stack ?? '') : '',
      causeMessage: error instanceof Error && error.cause instanceof Error ? error.cause.message : '',
      causeStack: error instanceof Error && error.cause instanceof Error ? (error.cause.stack ?? '') : '',
    },
    message,
  );
}
