import { constants as fsConstants } from 'node:fs';
import { open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { ModeDefinition, ToolBinding, ToolContext, ToolObservation } from '@saturn-universe/core';
import {
  discoverAgentSkills,
  isInsideSkillDir,
  validateRelativeSkillResourcePath,
} from '@saturn-universe/protocol';
import type { DiscoveredSkill, DiscoveredSkillSummary, ModeSkillDirectory } from '@saturn-universe/protocol';
import { readFileWindow } from '@saturn-universe/tools';
import type { ProviderCatalog } from './provider-catalog.js';

export const skillToolName = 'skill';
const DEFAULT_RESOURCE_MAX_BYTES = 65536;
const HARD_RESOURCE_MAX_BYTES = 262144;

export interface SkillRegistryService {
  readonly skills: readonly DiscoveredSkill[];
  summaries(): readonly DiscoveredSkillSummary[];
  get(name: string): DiscoveredSkill | undefined;
  indexSkills(disabledSkills?: readonly string[]): readonly DiscoveredSkillSummary[];
}

function utf8SequenceLength(leadByte: number): number {
  if ((leadByte & 0x80) === 0x00) return 1;
  if ((leadByte & 0xe0) === 0xc0) return 2;
  if ((leadByte & 0xf0) === 0xe0) return 3;
  if ((leadByte & 0xf8) === 0xf0) return 4;
  return 1;
}

function findUtf8SafeEnd(buffer: Buffer, requestedEnd: number): number {
  const clampedEnd = Math.min(buffer.byteLength, requestedEnd);
  if (clampedEnd === 0 || clampedEnd === buffer.byteLength) return clampedEnd;
  const minScan = Math.max(0, clampedEnd - 3);
  for (let pos = clampedEnd - 1; pos >= minScan; pos -= 1) {
    const byte = buffer[pos]!;
    if ((byte & 0xc0) === 0x80) continue;
    const seqLen = utf8SequenceLength(byte);
    if (pos + seqLen > clampedEnd) {
      return pos > 0 ? pos : Math.min(buffer.byteLength, seqLen);
    }
    return clampedEnd;
  }
  return clampedEnd;
}

function errorObservation(code: string, message: string): ToolObservation {
  return {
    effect: 'none',
    outcome: {
      status: 'error',
      error: { code, message, retryable: false },
    },
  };
}

export function resolveModeSkillDirs(
  activeMode: ModeDefinition,
  packageRoot?: string,
): readonly ModeSkillDirectory[] {
  return packageRoot
    ? [{ dir: path.join(packageRoot, 'skills'), source: `mode:${activeMode.ref}`, packageRoot }]
    : [];
}

export async function createSkillRegistryService(
  workspaceRoot: string,
  activeMode: ModeDefinition,
  catalog?: ProviderCatalog,
  options: { readonly env?: NodeJS.ProcessEnv; readonly packageRoot?: string | undefined } = {},
): Promise<SkillRegistryService> {
  const modeSkillDirs = resolveModeSkillDirs(activeMode, options.packageRoot);
  const skills = await discoverAgentSkills(workspaceRoot, {
    env: options.env ?? process.env,
    modeSkillDirs,
    scopeModePackages: true,
    ...(catalog?.skills ? { explicitSkills: catalog.skills } : {}),
  });
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  const summaryOf = (skill: DiscoveredSkill): DiscoveredSkillSummary => ({
    name: skill.name,
    description: skill.description,
    scope: skill.scope,
    source: skill.source,
    resources: [...skill.resources],
    ...(skill.ref ? { ref: skill.ref } : {}),
    ...(skill.license ? { license: skill.license } : {}),
    ...(skill.compatibility ? { compatibility: skill.compatibility } : {}),
    ...(skill.allowedTools ? { allowedTools: skill.allowedTools } : {}),
    ...(skill.indexedBySecurityPlugin ? { indexedBySecurityPlugin: true } : {}),
  });
  const summariesList = skills.map(summaryOf);

  return {
    skills,
    summaries: () => summariesList,
    get: (name) => byName.get(name),
    indexSkills(disabledSkills) {
      const disabled = disabledSkills?.length ? new Set(disabledSkills) : undefined;
      return summariesList.filter(
        (item) => !item.indexedBySecurityPlugin && (!disabled || !disabled.has(item.name)),
      );
    },
  };
}

export function createNativeSkillTool(
  service: SkillRegistryService,
  disabledFor?: (ctx: ToolContext) => Promise<readonly string[] | undefined>,
): ToolBinding {
  return {
    definition: {
      name: skillToolName,
      version: '1',
      description:
        'Progressively discover, load, and read Agent Skills (`SKILL.md` instructions and sibling `references/` or `scripts/` files). Call `action="list"` to inspect available skills, `action="load"` with `skill` to load full `SKILL.md` instructions, or `action="read_resource"` with `skill` and `path` to read a specific resource file.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'load', 'read_resource', 'read_ref'],
          },
          skill: { type: 'string', minLength: 1, maxLength: 128 },
          path: { type: 'string', minLength: 1, maxLength: 512 },
          offset: { type: 'integer', minimum: 0 },
          max_bytes: { type: 'integer', minimum: 1, maximum: HARD_RESOURCE_MAX_BYTES },
        },
        required: ['action'],
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'parallel',
      timeoutMs: 10000,
    },
    handler: {
      async invoke(rawInput, ctx): Promise<ToolObservation> {
        if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
          return errorObservation('INVALID_INPUT', 'Expected an object payload for skill.');
        }
        const input = rawInput as Record<string, unknown>;
        const action = typeof input.action === 'string' ? input.action.trim() : '';

        const disabled = new Set(await disabledFor?.(ctx));
        if (action === 'list') {
          const items = service
            .summaries()
            .filter((item) => !disabled.has(item.name))
            .map((item) => ({
              name: item.name,
              description: item.description,
              scope: item.scope,
              source: item.source,
              resources: [...item.resources],
            }));
          const text = items.length
            ? items
                .map(
                  (item) =>
                    `- ${item.name} [${item.scope}]: ${item.description}${item.resources.length ? ` (${item.resources.length} resources)` : ''}`,
                )
                .join('\n')
            : 'No agent skills discovered.';
          return {
            effect: 'none',
            outcome: {
              status: 'success',
              content: [{ type: 'text', text }],
              data: { skills: items },
            },
          };
        }

        if (action !== 'load' && action !== 'read_resource' && action !== 'read_ref') {
          return errorObservation(
            'INVALID_INPUT',
            'action must be one of "list", "load", or "read_resource".',
          );
        }

        const skillName = typeof input.skill === 'string' ? input.skill.trim() : '';
        if (!skillName) {
          return errorObservation('INVALID_INPUT', 'skill is required for this action.');
        }
        const skill = disabled.has(skillName) ? undefined : service.get(skillName);
        if (!skill) {
          return errorObservation('SKILL_NOT_FOUND', `Unknown skill: ${skillName}`);
        }

        if (action === 'load') {
          let manifestReal: string;
          try {
            manifestReal = await realpath(skill.skillFilePath);
          } catch {
            return errorObservation('NOT_FOUND', `Skill manifest not found for ${skill.name}`);
          }
          if (!isInsideSkillDir(skill.rootDir, manifestReal) && manifestReal !== skill.skillFilePath) {
            return errorObservation(
              'PATH_TRAVERSAL_DENIED',
              'Skill entrypoint resolves outside the skill directory.',
            );
          }
          const content = await readFile(manifestReal, 'utf8');
          return {
            effect: 'none',
            outcome: {
              status: 'success',
              content: [{ type: 'text', text: content }],
              data: {
                skill: skill.name,
                scope: skill.scope,
                source: skill.source,
                description: skill.description,
                resources: [...skill.resources],
                content,
              },
            },
          };
        }

        const pathCheck = validateRelativeSkillResourcePath(input.path);
        if (!pathCheck.ok) {
          return errorObservation(pathCheck.code, pathCheck.message);
        }
        const offset = input.offset === undefined ? 0 : input.offset;
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
          return errorObservation('INVALID_INPUT', 'offset must be a non-negative safe integer.');
        }
        const maxBytesInput = input.max_bytes === undefined ? DEFAULT_RESOURCE_MAX_BYTES : input.max_bytes;
        if (typeof maxBytesInput !== 'number' || !Number.isSafeInteger(maxBytesInput) || maxBytesInput < 1) {
          return errorObservation('INVALID_INPUT', 'max_bytes must be a positive safe integer.');
        }
        const maxBytes = Math.min(maxBytesInput, HARD_RESOURCE_MAX_BYTES);

        const candidate = path.resolve(skill.rootDir, pathCheck.normalized);
        if (!isInsideSkillDir(skill.rootDir, candidate)) {
          return errorObservation(
            'PATH_TRAVERSAL_DENIED',
            'Requested path resolves outside the skill directory.',
          );
        }
        let targetReal: string;
        try {
          targetReal = await realpath(candidate);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return errorObservation('NOT_FOUND', `Resource file not found: ${pathCheck.normalized}`);
          }
          return errorObservation('READ_FAILED', `Could not resolve resource path: ${pathCheck.normalized}`);
        }
        if (!isInsideSkillDir(skill.rootDir, targetReal)) {
          return errorObservation(
            'PATH_TRAVERSAL_DENIED',
            'Resolved symlink or path escapes the skill directory.',
          );
        }
        const handle = await open(targetReal, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0)).catch(
          () => undefined,
        );
        try {
          const info = await handle?.stat().catch(() => undefined);
          if (!handle || !info) {
            return errorObservation(
              'READ_FAILED',
              `Could not inspect resource file: ${pathCheck.normalized}`,
            );
          }
          if (!info.isFile()) {
            return errorObservation(
              'INVALID_PATH',
              `Requested path is not a regular file: ${pathCheck.normalized}`,
            );
          }

          // Look ahead by at most three bytes to finish one UTF-8 character at the start of a page.
          const length = Math.max(0, Math.min(info.size - offset, maxBytes + 3));
          const buffer = await readFileWindow(handle, offset, length);
          const bytesRead = findUtf8SafeEnd(buffer, maxBytes);
          const content = buffer.toString('utf8', 0, bytesRead);
          return {
            effect: 'none',
            outcome: {
              status: 'success',
              content: [{ type: 'text', text: content }],
              data: {
                skill: skill.name,
                path: pathCheck.normalized,
                offset,
                totalBytes: info.size,
                bytesRead,
                truncated: offset + bytesRead < info.size,
                content,
              },
            },
          };
        } finally {
          await handle?.close();
        }
      },
    },
  };
}
