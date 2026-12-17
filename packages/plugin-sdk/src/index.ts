import semver from 'semver';
import type {
  AgentExecutionRole,
  AgentSessionId,
  ArtifactRef,
  ContextProvider,
  ContextProviderInput,
  JsonValue,
  LoggerPort,
  ProviderProfile,
  RunId,
  RuntimeHooks,
  SandboxLaunchConfig,
  SessionId,
  SettledToolExecutionPage,
  ToolContext,
  ToolDefinition,
  ToolExecutionQuery,
  ToolHandler,
  ToolRegistrationOptions,
  WorkerSandboxProfile,
} from '@saturn-universe/core';

export type { ContextProviderInput, ToolContext };
export type {
  BackgroundSection,
  SandboxLaunchConfig,
  SettledToolExecution,
  SettledToolExecutionPage,
  ToolExecutionQuery,
  ToolPermissionRequest,
} from '@saturn-universe/core';

export const SATURN_PLUGIN_API_VERSION = 1;
export const SATURN_PLUGIN_SDK_VERSION = '0.1.5-dev.10';
export const SUPPORTED_CORDIS_VERSION = '4.1.0';

const { major, minor } = new semver.SemVer(SATURN_PLUGIN_SDK_VERSION);

interface PluginV1 {
  readonly apiVersion: typeof SATURN_PLUGIN_API_VERSION;
  readonly sdkVersion?: string;
  readonly id: string;
  readonly version: string;
}

export type SaturnAgentRoleV1 = AgentExecutionRole;
export type SaturnPluginScopeV1 =
  | { readonly kind: 'global' }
  | { readonly kind: 'role'; readonly roles: readonly SaturnAgentRoleV1[] }
  | { readonly kind: 'agentSession'; readonly agentSessionId: AgentSessionId };

export interface SaturnPluginScopeOptionsV1 {
  readonly scope?: SaturnPluginScopeV1;
}

export interface SaturnPluginHookV1 extends RuntimeHooks {
  /** Local to this plugin. The Host derives the persisted hook ID and version. */
  readonly id: string;
}

export interface WorkerLifecycleEvent {
  readonly phase: 'started' | 'completed';
  readonly runId: string;
  readonly sessionId?: string;
  readonly memberId: string;
  readonly parentMemberId?: string;
  readonly workSubpath?: string;
  readonly status?: 'completed' | 'failed' | 'interrupted';
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
}

export interface PluginSessionPaths {
  readonly sessionDir: string;
  readonly assetsDir: string;
  readonly pluginDataDir: string;
}

/** An image-owned offline program. Paths in outputs are relative to its private working directory. */
export interface SandboxJobDefinition {
  readonly id: string;
  readonly program: string;
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
  readonly outputs: readonly { readonly path: string; readonly maxBytes: number }[];
}

type SandboxProviderResult = SandboxLaunchConfig | undefined | Promise<SandboxLaunchConfig | undefined>;

export type SandboxConfigProvider = { readonly id: string } & (
  | {
      readonly scope: 'run';
      resolve(input: {
        readonly runId: RunId;
        readonly sessionId?: SessionId;
        readonly signal: AbortSignal;
      }): SandboxProviderResult;
    }
  | {
      readonly scope: 'session';
      resolve(input: { readonly sessionId: SessionId; readonly signal: AbortSignal }): SandboxProviderResult;
    }
);

export interface RunResourceContext {
  readonly runId: RunId;
  readonly sessionId?: SessionId;
  readonly signal: AbortSignal;
}

export type RunResourceConsumer = RunResourceContext & {
  readonly agentSessionId: AgentSessionId;
} & ({ readonly role: 'main' } | { readonly role: 'worker'; readonly sandboxProfile: WorkerSandboxProfile });

/** A trusted Mode can grant a pre-existing directory to individual container sandboxes. */
export interface RunDatasetProvider {
  readonly id: string;
  readonly kind: 'readonly-dataset';
  readonly containerPath: string;
  /** Called for each consumer. Only an explicit true grants access. */
  authorize(consumer: RunResourceConsumer): boolean | Promise<boolean>;
  /** Resolve an approved absolute directory once per Run. Must be safe to repeat after restart. */
  resolve(input: RunResourceContext): string | Promise<string>;
}

export interface RunConnectionContext extends RunResourceContext {
  /** Private Docker network created by the Host. Attach only the approved service endpoint. */
  readonly networkName: string;
}

export interface RunConnectionProvider {
  readonly kind: 'approved-connection';
  readonly id: string;
  authorize(consumer: RunResourceConsumer): boolean | Promise<boolean>;
  open(input: RunConnectionContext): Promise<void>;
  check(input: RunConnectionContext): Promise<boolean>;
  /** Idempotent, including after partial setup. */
  release(input: RunConnectionContext): Promise<void>;
}

export type RunResourceProvider = RunDatasetProvider | RunConnectionProvider;

export interface SandboxJobState {
  readonly status: 'starting' | 'running' | 'exited' | 'unknown';
  readonly exitCode: number | null;
  readonly terminationConfirmed: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly stdoutOffset: number;
  readonly stderrOffset: number;
  readonly stopReason?: string;
  readonly nextStdoutOffset: number;
  readonly nextStderrOffset: number;
  readonly startError?: string;
}

export interface SandboxJob {
  start(context: ToolContext): Promise<{ handle: string; state: SandboxJobState }>;
  read(
    context: ToolContext,
    handle: string,
    offsets?: { stdoutOffset?: number; stderrOffset?: number },
  ): Promise<SandboxJobState>;
  stop(context: ToolContext, handle: string): Promise<SandboxJobState>;
  publish(
    context: ToolContext,
    handle: string,
  ): Promise<{
    directory: string;
    manifest: ArtifactRef;
    files: readonly { path: string; byteLength: number; sha256: string }[];
  }>;
}

export type PluginToolDefinition = Omit<
  ToolDefinition,
  'source' | 'version' | 'supportsIdempotencyKey' | 'supportsReconcile'
> &
  Partial<Pick<ToolDefinition, 'source' | 'version' | 'supportsIdempotencyKey' | 'supportsReconcile'>>;

export type IsolatedToolContext = Pick<
  ToolContext,
  | 'workspaceId'
  | 'sessionId'
  | 'runId'
  | 'agentSessionId'
  | 'agentId'
  | 'executionKey'
  | 'workingDirectory'
  | 'turnId'
  | 'attemptId'
  | 'resources'
>;
export interface IsolatedToolModule {
  invoke(input: JsonValue, context: IsolatedToolContext): ReturnType<ToolHandler['invoke']>;
  reconcile?(
    key: string,
    context: IsolatedToolContext,
    input: JsonValue,
  ): ReturnType<NonNullable<ToolHandler['reconcile']>>;
}
export interface IsolatedToolOptions {
  /** Absolute file URL of a trusted ES module. The worker imports its default export. */
  readonly entry: string;
  readonly timeoutMs: number;
  readonly reconcile?: boolean;
}
export interface IsolatedTool extends ToolHandler {
  health(): { readonly active: number; readonly failures: number; readonly lastError?: string };
}

/** A handoff is visible to one named plugin under this user's Saturn home. */
export interface HandoffRef extends ArtifactRef {
  readonly id: string;
  readonly contract: string;
  readonly producer: string;
  readonly originRun: RunId;
  readonly consumer: string;
  readonly expiresAt: number;
}
export interface ArtifactExchange {
  publish(input: {
    readonly contract: string;
    readonly mediaType: string;
    readonly consumer: string;
    readonly bytes: Uint8Array;
  }): Promise<HandoffRef>;
  read(id: string): Promise<{ readonly ref: HandoffRef; readonly bytes: Uint8Array }>;
}

export interface SaturnPluginRegistrarV1 {
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly workspaceRoot: string;
  readonly logger: LoggerPort;
  /** Bind a fixed program during setup. The Host scopes its handles to this plugin and agent. */
  defineSandboxJob?(definition: SandboxJobDefinition): SandboxJob;
  defineIsolatedTool?(options: IsolatedToolOptions): IsolatedTool;
  defineArtifactExchange?(options: { readonly accept?: readonly string[] }): ArtifactExchange;
  /** Configure future sandbox launches within this Mode. Run values take precedence over Session values. */
  registerSandboxConfigProvider?(provider: SandboxConfigProvider): () => void;
  registerRunResource?(provider: RunResourceProvider): () => void;
  /** Host-scoped credential redaction for diagnostics and exports. */
  registerSecret?(value: string): void;
  redactValue?(value: JsonValue): JsonValue;
  /** Resolve workspace-contained per-session directories owned by this plugin. */
  resolveSessionPaths?(sessionId: string): PluginSessionPaths;
  /** The workspace assignment of the calling agent, as resolved by the Host. */
  resolveWorkspaceAssignment?(
    context: Pick<ToolContext, 'runId' | 'agentSessionId'>,
  ): Promise<{ readonly role: 'main' | 'worker'; readonly workSubpath?: string } | undefined>;
  /** Mirror newly created host workspace subpaths into the active main sandbox, if sandboxed. */
  syncWorkspaceSubpaths?(
    context: Pick<ToolContext, 'runId' | 'agentSessionId'> & { readonly sessionId?: string },
    subpaths: readonly string[],
  ): Promise<{
    readonly synced: readonly string[];
    readonly skipped: readonly string[];
    readonly partial: boolean;
  }>;
  /** Subscribe to worker sandbox lifecycle events emitted by the Host team scheduler. */
  onWorkerLifecycle?(listener: (event: WorkerLifecycleEvent) => void | Promise<void>): () => void;
  /** Read a redacted page of settled calls while handling a Host callback for the current Run. */
  queryToolExecutions?(
    query?: ToolExecutionQuery & { readonly runId?: RunId },
  ): Promise<SettledToolExecutionPage>;
  /** Report non-sensitive plugin runtime status fields (such as a local board URL) to the Host. */
  reportStatus?(status: Readonly<Record<string, JsonValue>> | undefined): void;
  /** Check whether this Mode can finish or needs more work. */
  registerCompletionGuard?(id: string, guard: NonNullable<RuntimeHooks['guardCompletion']>): () => void;
  /** From a Run callback, capture its Coordinator wake handle for later notifications. */
  bindCoordinatorWake?(runId?: RunId): () => Promise<boolean>;
  /** Delegate this Run's board actions to an authenticated Saturn gateway request. */
  createBoardActionGrant?(runId: RunId): Promise<{ readonly grant: string; readonly expiresAt: string }>;
  registerTool(
    definition: PluginToolDefinition,
    handler: ToolHandler,
    options?: ToolRegistrationOptions & SaturnPluginScopeOptionsV1,
  ): () => void;
  registerModelProfile(profile: ProviderProfile): () => void;
  registerContextProvider(provider: ContextProvider, options?: SaturnPluginScopeOptionsV1): () => void;
  registerHook(hook: SaturnPluginHookV1, options?: SaturnPluginScopeOptionsV1): () => void;
  onDispose(cleanup: () => void | Promise<void>): void;
}

/** Local user commands run separately from model tools and never receive Host capabilities. */
export interface PluginCommandOption {
  readonly id: string;
  readonly label: string;
  readonly meta?: string;
  readonly current?: boolean;
}
export interface PluginCommandUI {
  select(title: string, options: readonly PluginCommandOption[], subtitle?: string): Promise<string | null>;
  confirm(title: string, detail?: string): Promise<boolean>;
  input(label: string): Promise<string | null>;
  page(title: string, text: string): Promise<void>;
  table(title: string, rows: readonly (readonly string[])[]): Promise<void>;
  notify(text: string): Promise<void>;
}
export interface PluginCommandContext {
  readonly args: string;
  readonly workspaceRoot: string;
  readonly saturnHome: string;
  readonly modeRef: string;
  readonly ui: PluginCommandUI;
}
export interface PluginCommandRegistrar {
  registerCommand(name: string, execute: (context: PluginCommandContext) => Promise<void> | void): void;
}
export interface SaturnPluginV1<Config = unknown> extends PluginV1 {
  /** Called lazily in a local command process, without invoking setup(). */
  readonly setupCommands?: (api: PluginCommandRegistrar, config: Config) => void | Promise<void>;
  readonly kind: 'saturn-registrar';
  readonly setup: (api: SaturnPluginRegistrarV1, config: Config) => void | Promise<void>;
}

/** Cordis accepts functions, classes and objects. The Host supplies the verified Context. */
export type SaturnCordisPluginEntrypoint<Config, Context = never> = (
  | ((ctx: Context, config: Config) => unknown)
  | (new (ctx: Context, config: Config) => object)
  | { apply(ctx: Context, config: Config): unknown }
) & {
  readonly name?: string;
  readonly inject?: unknown;
  readonly Config?: unknown;
  readonly provide?: unknown;
  readonly intercept?: unknown;
};

export interface SaturnCordisPluginV1<Config = unknown, Context = never> extends PluginV1 {
  readonly kind: 'cordis';
  readonly cordisVersion: string;
  /** The actual constructor from the plugin's Cordis module resolution. */
  readonly cordisContextClass?: abstract new (...args: never[]) => object;
  readonly plugin: SaturnCordisPluginEntrypoint<Config, Context>;
}

type PluginDeclaration<T extends PluginV1 & { kind: string }> = Omit<T, 'kind' | 'apiVersion'> &
  Partial<Pick<T, 'kind' | 'apiVersion'>>;

export function defineSaturnPlugin<Config>(
  declaration: PluginDeclaration<SaturnPluginV1<Config>>,
): SaturnPluginV1<Config> {
  return { ...declaration, kind: 'saturn-registrar', apiVersion: SATURN_PLUGIN_API_VERSION };
}

export function defineCordisPlugin<Config, Context = never>(
  declaration: PluginDeclaration<SaturnCordisPluginV1<Config, Context>>,
): SaturnCordisPluginV1<Config, Context> {
  return { ...declaration, kind: 'cordis', apiVersion: SATURN_PLUGIN_API_VERSION };
}

export type PluginCompatibilityInput = {
  readonly apiVersion: number;
  readonly sdkVersion?: string;
} & (
  | { readonly kind: 'saturn-registrar' }
  | {
      readonly kind: 'cordis';
      readonly cordisVersion: string;
      readonly cordisContextClass?: unknown;
      readonly hostCordisContextClass?: unknown;
    }
);

export type PluginCompatibilityResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: {
        readonly code:
          | 'PLUGIN_API_INCOMPATIBLE'
          | 'PLUGIN_SDK_INCOMPATIBLE'
          | 'PLUGIN_CORDIS_INCOMPATIBLE'
          | 'PLUGIN_CORDIS_INSTANCE_MISMATCH';
        readonly message: string;
      };
    };

export function validatePluginCompatibility(input: PluginCompatibilityInput): PluginCompatibilityResult {
  if (input.apiVersion !== SATURN_PLUGIN_API_VERSION)
    return {
      ok: false,
      error: {
        code: 'PLUGIN_API_INCOMPATIBLE',
        message: `Expected Saturn plugin API ${SATURN_PLUGIN_API_VERSION}, received ${input.apiVersion}`,
      },
    };
  if (input.sdkVersion !== undefined) {
    const version = semver.parse(input.sdkVersion);
    if (!version || version.major !== major || version.minor !== minor)
      return {
        ok: false,
        error: {
          code: 'PLUGIN_SDK_INCOMPATIBLE',
          message: `Expected Saturn plugin SDK ${major}.${minor}.x, received ${input.sdkVersion}`,
        },
      };
  }
  if (input.kind === 'cordis') {
    if (input.cordisVersion !== SUPPORTED_CORDIS_VERSION)
      return {
        ok: false,
        error: {
          code: 'PLUGIN_CORDIS_INCOMPATIBLE',
          message: `Expected Cordis ${SUPPORTED_CORDIS_VERSION}, received ${input.cordisVersion}`,
        },
      };
    if (
      typeof input.hostCordisContextClass !== 'function' ||
      input.cordisContextClass !== input.hostCordisContextClass
    )
      return {
        ok: false,
        error: {
          code: 'PLUGIN_CORDIS_INSTANCE_MISMATCH',
          message: 'The plugin must resolve the same Cordis Context constructor as the Host',
        },
      };
  }
  return { ok: true };
}
