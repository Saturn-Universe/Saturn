import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'smol-toml';
import { parseProjectMcpJson } from '@saturn-universe/protocol';
import {
  addMcpServerConfig,
  authenticateMcpServer,
  listMcpServersInfo,
  removeMcpServerConfig,
  runMcpCommand,
} from './mcp-cli.js';

import { readMcpJsonInput } from './settings-menu.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('saturn mcp CLI', () => {
  it('imports only the named service from a pasted multiline mcpServers object', async () => {
    const workdir = await makeTempDir('saturn-mcp-import-');
    const env = { SATURN_HOME: workdir };
    const json =
      '{\n  "mcpServers": {\n' +
      '    "fixture": {"type": "http", "url": "https://example.invalid/mcp"},\n\n' +
      '    "other": {"command": "other-command"}\n  }\n}\n';
    const output = new PassThrough();
    const pasted = await readMcpJsonInput(Readable.from([json]), output);
    await runMcpCommand(['add-json', 'fixture', pasted], workdir, env);
    const config = parse(await readFile(path.join(workdir, 'config.toml'), 'utf8'));
    expect(config.mcp_servers).toEqual({
      fixture: { transport: 'http', url: 'https://example.invalid/mcp' },
    });
  });

  it('reports malformed and mismatched MCP imports without writing configuration', async () => {
    const workdir = await makeTempDir('saturn-mcp-import-');
    const env = { SATURN_HOME: workdir };
    const output = new PassThrough();
    const incomplete = await readMcpJsonInput(Readable.from(['{\n.\n']), output);
    await expect(runMcpCommand(['add-json', 'fixture', incomplete], workdir, env)).rejects.toMatchObject({
      code: 'USAGE',
      detail: expect.stringContaining('JSON 格式'),
    });
    await expect(
      runMcpCommand(['add-json', 'fixture', '{"mcpServers":{"other":{"command":"test"}}}'], workdir, env),
    ).rejects.toMatchObject({
      code: 'USAGE',
      detail: expect.stringContaining('没有与输入名称匹配'),
    });
    await expect(readFile(path.join(workdir, 'config.toml'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('supports add, add-json, list, get (with redaction), remove, and trust/untrust across user & project scopes', async () => {
    const root = await makeTempDir('saturn-mcp-cli-');
    const workdir = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    const env = { ...process.env, SATURN_HOME: saturnHome };

    // 1. saturn mcp add stdio to user config.toml with --env and pass-through args (-y)
    await runMcpCommand(
      [
        'add',
        'fs',
        '--scope',
        'user',
        '--env',
        'API_KEY=literal-secret',
        '--env',
        'REF_KEY=${REF_VAR}',
        '--',
        'npx',
        '-y',
        '@modelcontextprotocol/server-filesystem',
        workdir,
      ],
      workdir,
      env,
    );

    const userToml = parse(await readFile(path.join(saturnHome, 'config.toml'), 'utf8')) as {
      mcp_servers: Record<string, unknown>;
    };
    expect(userToml.mcp_servers.fs).toEqual({
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', workdir],
      env: { API_KEY: 'literal-secret', REF_KEY: '${REF_VAR}' },
    });

    // 2. saturn mcp add-json with streamable-http into project .mcp.json
    await runMcpCommand(
      [
        'add-json',
        'remote_api',
        JSON.stringify({
          type: 'streamable-http',
          url: 'https://api.example.com/token/private-path/mcp?access_token=private-query',
          headers: { Authorization: 'Bearer raw-secret' },
        }),
        '--scope',
        'project',
      ],
      workdir,
      env,
    );

    const projectJson = JSON.parse(await readFile(path.join(workdir, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(projectJson.mcpServers.remote_api).toEqual({
      transport: 'http',
      url: 'https://api.example.com/token/private-path/mcp?access_token=private-query',
      headers: { Authorization: 'Bearer raw-secret' },
    });

    // 3. Before trust, project server is pending_trust; user server is configured
    const beforeTrust = await listMcpServersInfo(workdir, undefined, env);
    expect(beforeTrust.workspaceTrusted).toBe(false);
    expect(beforeTrust.servers.find((s) => s.id === 'remote_api')?.status).toBe('pending_trust');
    expect(beforeTrust.servers.find((s) => s.id === 'fs')?.status).toBe('configured');

    // 4. saturn mcp get redacts literal secrets and preserves ${VAR}
    let getOut = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
      getOut += String(chunk);
      return true;
    }) as typeof process.stdout.write);
    await runMcpCommand(['get', 'fs', '--json'], workdir, env);
    const getParsed = JSON.parse(getOut) as { server: { config: { env: Record<string, string> } } };
    expect(getParsed.server.config.env).toEqual({
      API_KEY: '[redacted]',
      REF_KEY: '${REF_VAR}',
    });

    getOut = '';
    await runMcpCommand(['get', 'remote_api', '--json'], workdir, env);
    expect(JSON.parse(getOut).server.config).toEqual({
      transport: 'http',
      url: 'https://api.example.com/token/[redacted]/mcp?[redacted]',
      headers: { Authorization: '[redacted]' },
    });
    expect(getOut).not.toMatch(/private-path|private-query|raw-secret/);

    // 5. saturn mcp trust / untrust updates trusted_mcp_workspaces in ~/.saturn/config.toml
    await runMcpCommand(['trust'], workdir, env);
    const trustedList = await listMcpServersInfo(workdir, undefined, env);
    expect(trustedList.workspaceTrusted).toBe(true);
    expect(trustedList.servers.find((s) => s.id === 'remote_api')?.status).toBe('configured');

    await runMcpCommand(['untrust'], workdir, env);
    const untrustedList = await listMcpServersInfo(workdir, undefined, env);
    expect(untrustedList.workspaceTrusted).toBe(false);

    // 6. Remove both servers cleanly
    await runMcpCommand(['remove', 'remote_api', '--scope', 'project'], workdir, env);
    await runMcpCommand(['remove', 'fs', '--scope', 'user'], workdir, env);
    const afterRemove = await listMcpServersInfo(workdir, undefined, env);
    expect(afterRemove.servers).toEqual([]);
  });

  it('enforces the project server limit while preserving the existing document', async () => {
    const workdir = await makeTempDir('saturn-mcp-limit-');
    const filename = path.join(workdir, '.mcp.json');
    const configured = { transport: 'stdio', command: 'original' } as const;
    const replacement = { transport: 'stdio', command: 'replacement' } as const;
    const servers = Object.fromEntries(
      Array.from({ length: 16 }, (_, index) => [`server_${index}`, configured]),
    );
    const text = JSON.stringify({ description: 'project metadata', mcpServers: servers });
    await writeFile(filename, text, 'utf8');

    await expect(addMcpServerConfig(workdir, 'overflow', replacement, 'project')).rejects.toThrow(
      'Project .mcp.json supports at most 16 MCP servers.',
    );
    expect(await readFile(filename, 'utf8')).toBe(text);
    await expect(addMcpServerConfig(workdir, 'server_0', replacement, 'project')).resolves.toMatchObject({
      path: filename,
    });
    const updated = await readFile(filename, 'utf8');
    expect(JSON.parse(updated)).toMatchObject({ description: 'project metadata' });
    expect(parseProjectMcpJson(updated)).toEqual({ ...servers, server_0: replacement });
  });

  it('preserves concurrent project additions and removal along with unrelated fields', async () => {
    const workdir = await makeTempDir('saturn-mcp-concurrent-');
    const filename = path.join(workdir, '.mcp.json');
    const configured = { transport: 'stdio', command: 'fixture' } as const;
    await writeFile(
      filename,
      JSON.stringify({ description: 'keep', mcpServers: { original: configured, obsolete: configured } }),
      'utf8',
    );

    const results = await Promise.allSettled([
      addMcpServerConfig(workdir, 'first', configured, 'project'),
      removeMcpServerConfig(workdir, 'obsolete', 'project'),
      addMcpServerConfig(workdir, 'second', configured, 'project'),
    ]);

    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    expect(JSON.parse(await readFile(filename, 'utf8'))).toEqual({
      description: 'keep',
      mcpServers: { original: configured, first: configured, second: configured },
    });
  });

  it('resumes an edit when a different process holding the project config lock is terminated', async () => {
    const workdir = await makeTempDir('saturn-mcp-lock-recovery-');
    const configured = { transport: 'stdio', command: 'fixture' } as const;
    await addMcpServerConfig(workdir, 'original', configured, 'project');
    const filename = path.join(workdir, '.mcp.json');
    const lockPath = path.join(workdir, '.saturn', 'mcp-config.lock');
    const holder = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { DatabaseSync } from 'node:sqlite';
const lock = new DatabaseSync(process.argv[1]);
lock.exec('BEGIN IMMEDIATE');
process.stdout.write('locked');
setInterval(() => {}, 1000);`,
        lockPath,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    const exited = once(holder, 'close');
    try {
      const ready = await Promise.race([once(holder.stdout, 'data'), exited.then(() => [])]);
      expect(String(ready[0])).toBe('locked');
      const editing = addMcpServerConfig(workdir, 'after_exit', configured, 'project');
      expect(await Promise.race([editing.then(() => 'finished'), delay(100, 'waiting')])).toBe('waiting');
      expect(parseProjectMcpJson(await readFile(filename, 'utf8'))).toEqual({ original: configured });

      expect(holder.kill('SIGKILL')).toBe(true);
      await exited;
      await editing;
      expect(parseProjectMcpJson(await readFile(filename, 'utf8'))).toEqual({
        original: configured,
        after_exit: configured,
      });
      expect((await readFile(lockPath)).length).toBe(0);
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
      await exited;
    }
  });

  it('routes shipped top-level saturn mcp list without --workspace', async () => {
    const root = await makeTempDir('saturn-mcp-routed-');
    const workdir = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    await mkdir(workdir, { recursive: true });
    const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
    const { stdout } = await execFileAsync(process.execPath, [entry, 'mcp', 'list', '--json'], {
      cwd: workdir,
      env: { ...process.env, SATURN_HOME: saturnHome },
    });
    const parsed = JSON.parse(stdout) as { ok: boolean; servers: unknown[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.servers).toEqual([]);
  });

  it('parses trailing flags on HTTP mcp add, supports --timeout-ms/--read-only-tools, and reports warnings', async () => {
    const root = await makeTempDir('saturn-mcp-ergonomics-');
    const workdir = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    const env = { ...process.env, SATURN_HOME: saturnHome };
    await mkdir(workdir, { recursive: true });

    await runMcpCommand(
      [
        'add',
        'docs',
        'https://docs.example.com/mcp',
        '--scope',
        'project',
        '--header',
        'Authorization: Bearer ${DOCS_TOKEN}',
        '--timeout-ms',
        '15000',
        '--read-only-tools',
        'search_docs,get_page',
      ],
      workdir,
      env,
    );

    const projectJson = JSON.parse(await readFile(path.join(workdir, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(projectJson.mcpServers.docs).toEqual({
      transport: 'http',
      url: 'https://docs.example.com/mcp',
      headers: { Authorization: 'Bearer ${DOCS_TOKEN}' },
      read_only_tools: ['search_docs', 'get_page'],
      timeout_ms: 15000,
    });

    // Duplicate server in user scope shadows project scope, plus invalid TOML entry triggers warnings
    await mkdir(saturnHome, { recursive: true });
    await writeFile(
      path.join(saturnHome, 'config.toml'),
      [
        'version = 1',
        '[mcp_servers.docs]',
        'transport = "http"',
        'url = "https://user-override.example.com/mcp"',
        '[mcp_servers.broken]',
        'transport = "http"',
        'url = "not-a-url"',
      ].join('\n'),
      'utf8',
    );
    const info = await listMcpServersInfo(workdir, undefined, env);
    expect(info.warnings?.some((w) => w.includes('broken'))).toBe(true);
    expect(info.warnings?.some((w) => w.includes('docs') && w.includes('覆盖'))).toBe(true);
  });

  it('supports --env-ref and --token-stdin in authenticateMcpServer and warns on plaintext project secrets', async () => {
    const root = await makeTempDir('saturn-mcp-auth-');
    const workdir = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    const env = { ...process.env, SATURN_HOME: saturnHome };
    await mkdir(workdir, { recursive: true });
    await addMcpServerConfig(
      workdir,
      'proj_api',
      { transport: 'http', url: 'https://api.example.com/mcp' },
      'project',
      env,
    );

    const prompt = vi.fn();
    const restart = vi.fn(async () => ({ epoch: 1, mcpServers: [] }) as never);
    const envRefRes = await authenticateMcpServer(workdir, ['proj_api', '--env-ref', 'PROJ_API_TOKEN'], {
      prompt,
      restart,
      env,
    });
    expect(prompt).not.toHaveBeenCalled();
    expect(envRefRes?.warning).toBeUndefined();
    const afterEnvRef = JSON.parse(await readFile(path.join(workdir, '.mcp.json'), 'utf8')) as {
      mcpServers: { proj_api: { headers: Record<string, string> } };
    };
    expect(afterEnvRef.mcpServers.proj_api.headers.Authorization).toBe('Bearer ${PROJ_API_TOKEN}');

    const stdinRes = await authenticateMcpServer(workdir, ['proj_api', '--token-stdin'], {
      prompt,
      readStdinToken: async () => 'literal-token-123',
      restart,
      env,
    });
    expect(stdinRes?.warning).toContain('--env-ref');
    const afterStdin = JSON.parse(await readFile(path.join(workdir, '.mcp.json'), 'utf8')) as {
      mcpServers: { proj_api: { headers: Record<string, string> } };
    };
    expect(afterStdin.mcpServers.proj_api.headers.Authorization).toBe('Bearer literal-token-123');
  });

  it('probes an HTTP MCP server via saturn mcp test and lists tools via saturn mcp tools', async () => {
    const root = await makeTempDir('saturn-mcp-probe-');
    const workdir = path.join(root, 'workspace');
    const saturnHome = path.join(root, 'home', '.saturn');
    const env = { ...process.env, SATURN_HOME: saturnHome };
    await mkdir(workdir, { recursive: true });

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: number | string;
          method: string;
        };
        if (body.method === 'notifications/initialized') {
          res.writeHead(202).end();
          return;
        }
        const reply = (result: unknown) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
        };
        if (body.method === 'server/discover') {
          res.writeHead(404).end();
          return;
        }
        if (body.method === 'initialize') {
          reply({
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-mcp', version: '1.0.0' },
          });
          return;
        }
        if (body.method === 'tools/list') {
          reply({
            tools: [
              {
                name: 'echo_status',
                description: 'Read server health',
                inputSchema: { type: 'object', properties: {} },
                annotations: { readOnlyHint: true },
              },
            ],
          });
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      await addMcpServerConfig(
        workdir,
        'mock_http',
        { transport: 'http', url: `http://127.0.0.1:${port}/mcp` },
        'user',
        env,
      );

      let out = '';
      vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
        out += String(chunk);
        return true;
      }) as typeof process.stdout.write);

      await runMcpCommand(['test', 'mock_http', '--json'], workdir, env);
      const testRes = JSON.parse(out) as { ok: boolean; toolCount: number; server: string };
      expect(testRes).toMatchObject({ ok: true, server: 'mock_http', toolCount: 1 });

      out = '';
      await runMcpCommand(['tools', 'mock_http', '--json'], workdir, env);
      const toolsRes = JSON.parse(out) as { ok: boolean; tools: { name: string; effects: string }[] };
      expect(toolsRes.ok).toBe(true);
      expect(toolsRes.tools).toEqual([
        expect.objectContaining({
          name: expect.stringContaining('echo_status'),
          description: 'Read server health',
          effects: 'read',
        }),
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
