import { expect, it } from 'vitest';
import { providerFailure } from './provider-errors.js';

it.each([
  ['OpenAI', { error: { code: 'context_length_exceeded' } }],
  ['consolidated gateway', { error: { code: 'ContextLengthExceeded' } }],
  ['request size code', { error: { type: 'request_too_large' } }],
  [
    '火山方舟',
    { error: { code: 'InvalidParameter', message: "This model's maximum context length is 32768." } },
  ],
  ['DeepSeek', { error: { message: "This model's maximum context length is 128000 tokens." } }],
  ['Kimi', { error: { message: 'Input length exceeds the context length of this model.' } }],
  ['Ollama', { error: 'input is too long' }],
  ['vLLM', { message: 'You requested too many tokens.' }],
  ['Anthropic', { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long' } }],
  [
    'Gemini',
    {
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        message: 'The input token count (1234567) exceeds the maximum number of tokens allowed (1048576).',
      },
    },
  ],
])('classifies %s overflow as retryable', (_gateway, value) => {
  expect(providerFailure(value, { status: 400 }).error).toMatchObject({
    code: 'context_overflow',
    retryable: true,
    outcomeUnknown: false,
  });
});

it.each([
  'Temperature exceeds the maximum of 2.',
  'max_output_tokens exceeds the maximum supported value.',
  'Request entity too large.',
])('keeps unrelated limits as invalid requests: %s', (message) => {
  expect(providerFailure({ error: { message } }, { status: 400 }).error).toMatchObject({
    code: 'invalid_request',
    retryable: false,
  });
});

it('filters credentials, authorization, URLs and control characters before limiting the diagnostic', () => {
  const diagnostic = providerFailure(
    {
      error: {
        code: 'InvalidParameter',
        param: 'messages',
        message:
          'maximum context length exceeded\n\t\x1b[31m\x00\u200b ' +
          'gateway-credential Bearer bearer-credential https://private.example/tenant?q=private ' +
          'api_key=unconfigured-key sk-proj-randomkey ' +
          'x'.repeat(500),
      },
    },
    { status: 400, secrets: ['gateway-credential', 'credential'] },
  ).error;
  expect(diagnostic.message).toHaveLength(400);
  expect(diagnostic.message).toMatch(
    /^HTTP 400 · InvalidParameter · param=messages · maximum context length exceeded/,
  );
  expect(diagnostic.message).not.toMatch(/credential|private|unconfigured-key|sk-proj|[\p{Cc}\p{Cf}]/u);
});

it.each([
  ['750ms', undefined, 750],
  ['8.25s', undefined, 8250],
  ['8.25s', '13', 13000],
  ['600s', undefined, undefined],
  ['20 minutes', undefined, undefined],
] as const)('honors bounded rate limit hints (%s) after Retry-After (%s)', (hint, retry, expected) => {
  const failure = providerFailure(
    { type: 'tokens', code: 'rate_limit_exceeded', message: 'Please try again in ' + hint + '.' },
    retry ? { retry } : {},
  );
  expect(failure.error.code).toBe('rate_limit');
  expect(failure.error.retryAfterMs).toBe(expected);
});
