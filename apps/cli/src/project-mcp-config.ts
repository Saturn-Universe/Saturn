import { readFile, stat } from 'node:fs/promises';
import {
  MAX_PROJECT_MCP_SERVERS,
  parseProjectMcpJson,
  projectMcpConfigPath,
} from '@saturn-universe/protocol';
import type { NormalizedMcpServerConfig } from '@saturn-universe/protocol';
import { CommandError } from './cli-diagnostics.js';
import { atomicWriteText } from './config-file.js';
import { withProjectMcpConfigLock } from './config-lock.js';

async function readOptionalText(filename: string): Promise<string | undefined> {
  try {
    return await readFile(filename, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function inspectProjectMcpConfig(workdir: string): Promise<{
  readonly path: string;
  readonly servers: Readonly<Record<string, NormalizedMcpServerConfig>>;
  readonly parseError?: string;
}> {
  const filename = projectMcpConfigPath(workdir);
  const text = await readOptionalText(filename);
  if (text === undefined) return { path: filename, servers: {} };
  try {
    return { path: filename, servers: parseProjectMcpJson(text) };
  } catch (error) {
    return {
      path: filename,
      servers: {},
      parseError: error instanceof Error ? error.message : 'Invalid .mcp.json',
    };
  }
}

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

async function editProjectMcpDocument(
  workdir: string,
  filename: string,
  update: (current: unknown) => Record<string, unknown> | undefined,
): Promise<boolean> {
  return withProjectMcpConfigLock(workdir, async () => {
    const text = await readOptionalText(filename);
    let parsed: unknown;
    try {
      parsed = text === undefined ? undefined : JSON.parse(text);
    } catch {
      throw new CommandError('INVALID_CONFIG', 'Invalid .mcp.json: malformed JSON.');
    }
    const next = update(parsed);
    if (next === undefined) return false;
    await atomicWriteText(filename, JSON.stringify(next, null, 2) + '\n', 0o600);
    return true;
  });
}

export async function writeProjectMcpServer(
  workdir: string,
  name: string,
  entry: Record<string, unknown>,
): Promise<string> {
  const filename = projectMcpConfigPath(workdir);
  await editProjectMcpDocument(workdir, filename, (current) => {
    const root = current === undefined ? {} : jsonObject(current);
    if (!root) throw new CommandError('INVALID_CONFIG', 'Invalid .mcp.json: expected a JSON object.');
    const mcpServers = { ...jsonObject(root.mcpServers), [name]: entry };
    if (Object.keys(mcpServers).length > MAX_PROJECT_MCP_SERVERS) {
      throw new CommandError(
        'INVALID_CONFIG',
        `Project .mcp.json supports at most ${MAX_PROJECT_MCP_SERVERS} MCP servers.`,
      );
    }
    return { ...root, mcpServers };
  });
  return filename;
}

export async function updateProjectMcpServer(
  workdir: string,
  name: string,
  update: (current: unknown) => Record<string, unknown>,
): Promise<void> {
  await editProjectMcpDocument(workdir, projectMcpConfigPath(workdir), (current) => {
    const root = jsonObject(current);
    const servers = jsonObject(root?.mcpServers);
    const entry = update(servers && Object.hasOwn(servers, name) ? servers[name] : undefined);
    return { ...root, mcpServers: { ...servers, [name]: entry } };
  });
}

export async function removeProjectMcpServer(workdir: string, name: string): Promise<string | undefined> {
  const filename = projectMcpConfigPath(workdir);
  try {
    await stat(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const changed = await editProjectMcpDocument(workdir, filename, (current) => {
    const root = jsonObject(current);
    const mcpServers = jsonObject(root?.mcpServers);
    if (!mcpServers || !Object.hasOwn(mcpServers, name)) return undefined;
    delete mcpServers[name];
    return { ...root, mcpServers };
  });
  return changed ? filename : undefined;
}
