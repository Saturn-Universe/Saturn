import { z } from 'zod';
import { createHash } from 'node:crypto';
import { canonicalJson, RuntimeError, toolAbortGraceIssue } from '@saturn-universe/core';
import type {
  Hash,
  ToolRegistry,
  ToolBinding,
  ToolDefinition,
  ToolHandler,
  ToolRegistrationOptions,
  RunConfig,
  RunToolBinding,
  ToolSpec,
  JsonValue,
} from '@saturn-universe/core';

type RegisteredTool = ToolBinding & {
  active: boolean;
  registration: symbol;
  input: z.ZodType;
  output?: z.ZodType;
  versions: readonly string[];
  order?: ToolRegistrationOptions['order'];
};

const toolTiers = { shared: 0, 'team-variant': 1, tail: 2 } as const;
type ToolRef = Pick<ToolDefinition, 'version' | 'scopeKey'>;
const keyOf = (name: string, version: string, scopeKey?: string) => JSON.stringify([name, version, scopeKey]);

export class Registry implements ToolRegistry {
  private readonly bindings = new Map<string, RegisteredTool>();
  constructor(
    readonly version = '1',
    private readonly versions: readonly string[] = [version],
    private readonly hash: Hash = (value) => createHash('sha256').update(canonicalJson(value)).digest('hex'),
    private readonly visibleByDefault: (toolSetVersion: string, definition: ToolDefinition) => boolean = () =>
      true,
  ) {}
  register(
    definition: ToolDefinition,
    handler: ToolHandler,
    versions: readonly string[] = this.versions,
    { order }: ToolRegistrationOptions = {},
  ): () => void {
    const key = keyOf(definition.name, definition.version, definition.scopeKey);
    if (
      this.bindings.has(key) ||
      !definition.name.match(/^[a-zA-Z0-9_-]{1,64}$/) ||
      definition.timeoutMs < 1 ||
      toolAbortGraceIssue(definition.abortGraceMs) !== undefined ||
      (order && (!Object.hasOwn(toolTiers, order.tier) || !Number.isFinite(order.priority ?? 0))) ||
      (definition.effects === 'non_idempotent_write' && definition.concurrency !== 'serial_per_run')
    )
      throw new RuntimeError('TOOL_CONFIG', 'Invalid tool registration');
    const input = z.fromJSONSchema(definition.inputSchema);
    const output = definition.outputSchema ? z.fromJSONSchema(definition.outputSchema) : undefined;
    const registration = Symbol();
    this.bindings.set(key, {
      definition: structuredClone(definition),
      handler,
      active: true,
      registration,
      versions: [...versions],
      input,
      ...(output ? { output } : {}),
      ...(order ? { order: { tier: order.tier, priority: order.priority ?? 0 } } : {}),
    });
    return () => {
      const binding = this.bindings.get(key);
      if (binding?.registration === registration) binding.active = false;
    };
  }
  deactivate(name: string, version: string, scopeKey?: string): void {
    const binding = this.bindings.get(keyOf(name, version, scopeKey));
    if (binding) binding.active = false;
  }
  activate(name: string, version: string, scopeKey?: string): void {
    const binding = this.requireBinding(name, version, scopeKey);
    binding.active = true;
  }
  isActive(name: string, version: string, scopeKey?: string): boolean {
    return this.bindings.get(keyOf(name, version, scopeKey))?.active ?? false;
  }
  release(name: string, version: string, scopeKey?: string): boolean {
    return this.bindings.delete(keyOf(name, version, scopeKey));
  }
  async snapshot(config: RunConfig) {
    if (config.toolSnapshot) {
      if (config.toolSnapshot.version !== config.toolSetVersion)
        throw new RuntimeError('TOOL_CONFIG', 'Frozen tool set version mismatch');
      if (config.toolSnapshot.definitions.some(({ abortGraceMs }) => toolAbortGraceIssue(abortGraceMs)))
        throw new RuntimeError('TOOL_CONFIG', 'Invalid frozen tool abort grace');
      return structuredClone(config.toolSnapshot);
    }
    if (config.pluginBindings)
      return {
        version: config.toolSetVersion,
        definitions: await Promise.all(
          config.pluginBindings.tools.map((binding) => this.resolvePinned(binding)),
        ),
      };
    return this.select(config, false);
  }
  snapshotForAdmission(
    config: RunConfig,
    overrides?: ReadonlyMap<string, ToolRef>,
    omitInactive: (definition: ToolDefinition) => boolean = () => false,
  ) {
    return this.select(config, true, overrides, omitInactive);
  }
  private select(
    config: RunConfig,
    admission: boolean,
    overrides?: ReadonlyMap<string, ToolRef>,
    omitInactive?: (definition: ToolDefinition) => boolean,
  ) {
    if (!this.versions.includes(config.toolSetVersion))
      throw new RuntimeError('TOOL_CONFIG', 'Tool set version unavailable');
    const allowed = config.contextExtensions?.mode?.allowedTools;
    const denied = config.contextExtensions?.mode?.deniedTools;
    const selected = [...this.bindings.values()].filter(({ definition, versions }) => {
      const { name, version, scopeKey } = definition;
      const override = overrides?.get(name);
      return (
        (allowed
          ? allowed.includes(name)
          : override || this.visibleByDefault(config.toolSetVersion, definition)) &&
        (!denied || !denied.includes(name)) &&
        (override
          ? override.version === version && override.scopeKey === scopeKey
          : versions.includes(config.toolSetVersion))
      );
    });
    const active = selected.filter((binding) => binding.active);
    if (admission) {
      const names = new Set(active.map(({ definition }) => definition.name));
      const inactive = selected.find(
        ({ definition }) => !names.has(definition.name) && !omitInactive?.(definition),
      );
      if (inactive) throw new RuntimeError('PLUGIN_INACTIVE', `Tool ${inactive.definition.name} is inactive`);
      if (names.size !== active.length)
        throw new RuntimeError('TOOL_CONFIG', 'Multiple active versions of a selected tool');
    }
    return {
      version: config.toolSetVersion,
      definitions: active.sort(compareTools).map((value) => structuredClone(value.definition)),
    };
  }
  pin(definition: ToolDefinition): RunToolBinding {
    const { name, version, source, scopeKey } = definition;
    return {
      name,
      version,
      source,
      ...(scopeKey === undefined ? {} : { scopeKey }),
      definitionDigest: this.hash(definition),
    };
  }
  async verifyBound(config: RunConfig, options?: { deferToolAvailability?: boolean }): Promise<void> {
    const definitions = config.toolSnapshot ? (await this.snapshot(config)).definitions : undefined;
    if (config.pluginBindings) {
      if (options?.deferToolAvailability && definitions) {
        const bindings = config.pluginBindings.tools;
        if (
          definitions.length !== bindings.length ||
          definitions.some((definition, index) => {
            const { definitionDigest, ...pinned } = bindings[index]!;
            const { definitionDigest: digest, ...actual } = this.pin(definition);
            return (
              canonicalJson(actual) !== canonicalJson(pinned) ||
              (definitionDigest !== undefined && digest !== definitionDigest)
            );
          })
        )
          throw new RuntimeError('PLUGIN_VERSION_UNAVAILABLE', 'Frozen tools disagree with Run bindings');
        return;
      }
      const pinned = await Promise.all(
        config.pluginBindings.tools.map((binding) => this.resolvePinned(binding)),
      );
      if (definitions && canonicalJson(definitions) !== canonicalJson(pinned))
        throw new RuntimeError('PLUGIN_VERSION_UNAVAILABLE', 'Frozen tools disagree with Run bindings');
    } else if (definitions && !options?.deferToolAvailability) {
      for (const definition of definitions) await this.resolveFrozen(definition);
    }
  }
  frozenFailure(definition: ToolDefinition) {
    const { name, version, scopeKey } = definition;
    const binding = this.bindings.get(keyOf(name, version, scopeKey));
    if (binding)
      return canonicalJson(binding.definition.source) !== canonicalJson(definition.source)
        ? 'source_mismatch'
        : 'definition_mismatch';
    const named = [...this.bindings.values()].filter((t) => t.definition.name === name);
    if (!named.length) return 'missing_binding';
    return named.some((t) => t.definition.version === version) ? 'scope_mismatch' : 'version_unavailable';
  }
  async resolveFrozen(definition: ToolDefinition): Promise<ToolBinding> {
    const binding = await this.resolveAvailable(definition.name, definition.version, definition.scopeKey);
    if (canonicalJson(binding.definition) !== canonicalJson(definition))
      throw this.unavailable(definition.name, definition.version);
    return binding;
  }
  private async resolvePinned(binding: RunToolBinding): Promise<ToolDefinition> {
    const { name, version, source, definitionDigest, scopeKey } = binding;
    const { definition } = await this.resolveAvailable(name, version, scopeKey);
    if (
      canonicalJson(definition.source) !== canonicalJson(source) ||
      (definitionDigest !== undefined && this.hash(definition) !== definitionDigest)
    )
      throw this.unavailable(name, version);
    return definition;
  }
  private async resolveAvailable(name: string, version: string, scopeKey?: string): Promise<ToolBinding> {
    try {
      return await this.resolve(name, version, scopeKey);
    } catch (error) {
      if (error instanceof RuntimeError && error.code === 'TOOL_UNAVAILABLE')
        throw this.unavailable(name, version);
      throw error;
    }
  }
  private unavailable(name: string, version: string): RuntimeError {
    return new RuntimeError(
      'PLUGIN_VERSION_UNAVAILABLE',
      `Tool ${name}@${version} is unavailable or changed`,
    );
  }
  async resolve(name: string, version: string, scopeKey?: string): Promise<ToolBinding> {
    const binding = this.requireBinding(name, version, scopeKey);
    return { definition: structuredClone(binding.definition), handler: binding.handler };
  }
  validateInput(name: string, version: string, value: JsonValue, scopeKey?: string): boolean {
    return this.requireBinding(name, version, scopeKey).input.safeParse(value).success;
  }
  describeInvalidInput(
    name: string,
    version: string,
    value: JsonValue,
    scopeKey?: string,
  ): string | undefined {
    const parsed = this.requireBinding(name, version, scopeKey).input.safeParse(value);
    if (parsed.success) return;
    const issue = parsed.error.issues[0];
    if (!issue) return;
    if (issue.code === 'unrecognized_keys') return 'Unexpected argument field';
    const field = issue.path.map(String).join('.');
    if (!field) return;
    if (issue.code === 'too_small' && issue.origin === 'string' && issue.minimum === 1)
      return `${field} must not be empty`;
    if (issue.code === 'too_big' && issue.origin === 'string')
      return `${field} must contain at most ${issue.maximum} characters`;
    if (issue.code === 'too_big' && issue.origin === 'array')
      return `${field} must contain at most ${issue.maximum} items`;
    if ((issue.code === 'too_big' || issue.code === 'too_small') && issue.origin === 'number')
      return field + ': ' + issue.message;
    if (issue.code === 'invalid_type') {
      if (
        name === 'edit_file' &&
        field === 'new_text' &&
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        !Object.hasOwn(value, 'new_text') &&
        ['3', '4'].includes(version)
      )
        return 'Missing required field new_text; pass an empty string to delete the selected text';
      return `Expected ${issue.expected} for ${field}`;
    }
    return `Invalid value for ${field}`;
  }
  validateOutput(name: string, version: string, value: JsonValue): boolean {
    const output = this.requireBinding(name, version).output;
    return !output || output.safeParse(value).success;
  }
  async specs(config: RunConfig): Promise<readonly ToolSpec[]> {
    return (await this.snapshot(config)).definitions.map((definition) => ({
      canonicalName: definition.name,
      wireName: definition.name,
      version: definition.version,
      description: definition.description,
      inputSchema: definition.inputSchema,
    }));
  }
  private requireBinding(name: string, version: string, scopeKey?: string): RegisteredTool {
    const binding = this.bindings.get(keyOf(name, version, scopeKey));
    if (!binding) throw new RuntimeError('TOOL_UNAVAILABLE', 'Tool version unavailable');
    return binding;
  }
}

function compareTools(a: RegisteredTool, b: RegisteredTool): number {
  if (!a.order) return b.order ? -1 : 0;
  if (!b.order) return 1;
  return (
    toolTiers[a.order.tier] - toolTiers[b.order.tier] ||
    (a.order.priority ?? 0) - (b.order.priority ?? 0) ||
    compareStrings(a.definition.name, b.definition.name) ||
    compareStrings(a.definition.version, b.definition.version)
  );
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}
