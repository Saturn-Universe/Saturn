import { describe, expect, it } from 'vitest';
import {
  renderConversationEvent,
  renderProgressEvent,
  renderRunDetails,
  renderUnifiedToolBlock,
} from './renderer.js';
import { stripAnsi } from './terminal-text.js';

it('uses the same diagnostic code and reference in progress and run details', () => {
  for (const [code, display] of [
    ['STORAGE_UNAVAILABLE', 'STORAGE_UNAVAILABLE'],
    ['provider unavailable', 'RUN_FAILED'],
  ] as const) {
    const error = { code, diagnosticId: 'reference-1' };
    const progress = renderProgressEvent({ type: 'run.failed', position: '1', error }) ?? '';
    expect(stripAnsi(progress)).toBe(`[Error] ${display} diagnosticId=reference-1`);
    expect(stripAnsi(renderRunDetails({ error }))).toContain(`Error: ${display} diagnosticId=reference-1`);
  }
});

it('shows the sanitized provider rejection in the conversation', () => {
  const message = 'HTTP 400 · bad_parameter · param=max_output_tokens · Invalid maximum';
  expect(
    renderConversationEvent({
      type: 'model.failed',
      position: '1',
      error: { code: 'invalid_request', diagnosticId: 'reference-1', message },
    }),
  ).toMatchObject({
    text: message,
    detail: expect.stringContaining('diagnosticId=reference-1'),
  });
});

it('shows the worker and the completed response count when a worker reaches its round limit', () => {
  const event = {
    type: 'turn.interrupted',
    position: '1',
    reason: 'limit',
    memberId: 'writer',
    limit: { resource: 'modelAttempts', scope: 'worker', used: 100, max: 100 },
  } as const;
  expect(renderConversationEvent(event)).toEqual({
    text: '[Worker:writer] 已达到子代理模型轮数上限 · 100/100',
    tone: 'warn',
  });
});

it('shows when a Worker lacks enough tokens to reserve the next model request', () => {
  const event = {
    type: 'turn.interrupted',
    position: '1',
    reason: 'limit',
    memberId: 'limited',
    limit: { resource: 'tokens', scope: 'worker', used: 400, max: 500, required: 551 },
  } as const;
  const text = '[Worker:limited] 模型请求未发送 · 至少需预留 151 token · 剩余 100 token';
  expect(stripAnsi(renderProgressEvent(event) ?? '')).toBe(text);
  expect(renderConversationEvent(event)).toEqual({ text, tone: 'warn' });
  expect(renderConversationEvent({ ...event, limit: { ...event.limit, required: 500 } })).toBeUndefined();
});

describe('unified tool block rendering', () => {
  it('renders ledger, skill, web_search, and web_fetch uniformly across live events and history metadata', () => {
    const factLive = renderConversationEvent({
      type: 'tool.call.settled',
      position: '1',
      toolName: 'security_record_fact',
      toolStatus: 'success',
      toolBlock: { kind: 'fact', id: 'F-1', category: 'endpoint' },
      toolOutput: '{"id":"F-1","category":"endpoint"}',
    });
    const factReplay = renderUnifiedToolBlock({
      toolName: 'security_record_fact',
      toolStatus: 'success',
      toolData: { id: 'F-1', category: 'endpoint' },
      detail: 'fact detail',
    });
    expect(factLive).toMatchObject({ block: 'ledger', text: '◆ LEDGER · 事实已写入 (F-1 · endpoint)' });
    expect(factReplay).toEqual({
      block: 'ledger',
      text: '◆ LEDGER · 事实已写入 (F-1 · endpoint)',
      detail: 'fact detail',
    });

    const skillReplay = renderUnifiedToolBlock({
      toolName: 'skill',
      toolStatus: 'success',
      toolArguments: JSON.stringify({ action: 'load', skill: 'web-recon' }),
      toolOutput: '# Web Recon',
      detail: 'skill detail',
    });
    expect(skillReplay).toEqual({
      block: 'skill',
      text: '◈ SKILL · 已加载 web-recon',
      detail: 'skill detail',
    });

    const searchLive = renderConversationEvent({
      type: 'tool.call.settled',
      position: '2',
      toolName: 'web_search',
      toolStatus: 'success',
      toolBlock: { kind: 'web_search', query: 'node undici proxy', count: 5 },
      toolOutput: '[{"title":"A"}]',
    });
    const searchReplay = renderUnifiedToolBlock({
      toolName: 'web_search',
      toolStatus: 'success',
      toolArguments: JSON.stringify({ query: 'node undici proxy' }),
      toolData: { count: 5 },
      detail: 'search detail',
    });
    expect(searchLive).toMatchObject({
      block: 'web',
      text: '⊕ SEARCH · node undici proxy (5 条结果)',
    });
    expect(searchLive?.activity).toBeUndefined();
    expect(searchReplay).toEqual({
      block: 'web',
      text: '⊕ SEARCH · node undici proxy (5 条结果)',
      detail: 'search detail',
    });

    const fetchLive = renderConversationEvent({
      type: 'tool.call.settled',
      position: '3',
      toolName: 'web_fetch',
      toolStatus: 'success',
      toolBlock: { kind: 'web_fetch', url: 'https://docs.example.com/guide/proxy?lang=en' },
      toolOutput: '<untrusted_web_content>hello</untrusted_web_content>',
    });
    expect(fetchLive).toMatchObject({
      block: 'web',
      text: '⊕ FETCH · docs.example.com/guide/proxy?lang=en',
      detail: expect.stringContaining('<untrusted_web_content>hello</untrusted_web_content>'),
    });

    const fetchError = renderConversationEvent({
      type: 'tool.call.settled',
      position: '4',
      toolName: 'web_fetch',
      toolStatus: 'error',
      toolBlock: { kind: 'web_fetch', url: 'https://blocked.example.com/secret' },
      error: {
        code: 'WEB_FETCH_FAILED',
        diagnosticId: 'diag-1',
        message: 'HTTP 403',
      },
    });
    expect(fetchError).toMatchObject({
      block: 'web',
      tone: 'error',
      text: '✕ FETCH · blocked.example.com · HTTP 403',
    });
  });

  it('classifies MCP, process, team control, command, and custom plugin tools with explicit labels', () => {
    const mcp = renderConversationEvent({
      type: 'tool.call.settled',
      position: '1',
      toolName: 'mcp_github_get_issue',
      toolStatus: 'success',
    });
    expect(mcp).toMatchObject({ activity: 'mcp', activityLabel: 'github: get_issue' });

    const cmd = renderConversationEvent({
      type: 'tool.call.settled',
      position: '2',
      toolName: 'shell',
      toolTarget: 'pnpm test',
      toolStatus: 'success',
      exitCode: 0,
    });
    expect(cmd).toMatchObject({ activity: 'command', activityLabel: 'pnpm test' });

    const proc = renderConversationEvent({
      type: 'tool.call.settled',
      position: '3',
      toolName: 'start_process',
      toolTarget: 'dev-server',
      toolStatus: 'success',
    });
    expect(proc).toMatchObject({ activity: 'process', activityLabel: '启动 dev-server' });

    const custom = renderConversationEvent({
      type: 'tool.call.settled',
      position: '4',
      toolName: 'security_scan',
      toolTarget: 'auth.ts',
      toolStatus: 'success',
    });
    expect(custom).toMatchObject({ activity: 'tool_other', activityLabel: 'security_scan (auth.ts)' });
  });
});
