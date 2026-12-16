import { isLoopback } from './remote-policy.js';
import type { HostStatusSnapshot, ModeSummary } from '@saturn-universe/protocol';
import { sendHostCommand } from './host-command.js';
import { ensureHost, recoverHost, restartHost, restartProviderHost } from './host-launcher.js';
import type { HostLaunchOptions, ManagedHost } from './host-launcher.js';

export interface ReplHostState {
  workdir: string;
  host?: ManagedHost | undefined;
  activeMode?: ModeSummary | undefined;
  modeRef?: string | undefined;
  sessionModeRef?: string | undefined;
}

export function applyReplMode(state: ReplHostState, activeMode: ModeSummary | undefined, modeRef?: string) {
  state.activeMode = activeMode;
  state.modeRef = activeMode?.ref ?? modeRef;
}

export function applyReplSessionMode(state: ReplHostState, modeRef: string | undefined) {
  state.sessionModeRef = modeRef;
  const status = state.host?.status;
  if (modeRef)
    applyReplMode(
      state,
      status?.availableModes.find(({ ref }) => ref === modeRef),
      modeRef,
    );
  else applyReplMode(state, status?.activeMode);
}

export function createReplHostConnection(
  state: ReplHostState,
  initialOptions: HostLaunchOptions,
  onConnected?: (status: HostStatusSnapshot) => void,
) {
  let launchOptions = { ...initialOptions };
  let latestStatusRequest = 0;
  let recovering: { signal: AbortSignal; host: Promise<ManagedHost> } | undefined;

  function accept(host: ManagedHost): ManagedHost {
    state.host = host;
    onConnected?.(host.status);
    applyReplSessionMode(state, state.sessionModeRef);
    return host;
  }

  async function refreshStatus({ signal, merge = false }: { signal?: AbortSignal; merge?: boolean } = {}) {
    const previous = state.host;
    if (!previous || signal?.aborted) return undefined;
    const request = ++latestStatusRequest;
    const isCurrent = () => state.host === previous && request === latestStatusRequest && !signal?.aborted;
    let status: HostStatusSnapshot;
    try {
      status = await sendHostCommand(state.workdir, { type: 'host.status' }, signal ? { signal } : undefined);
    } catch (error) {
      if (!isCurrent()) return undefined;
      throw error;
    }
    if (!isCurrent() || !status) return undefined;
    const current = accept(
      previous.status.epoch === status.epoch
        ? {
            ...previous,
            status: merge && !status.providerReload ? { ...previous.status, ...status } : status,
          }
        : { owned: false, status },
    );
    return { previous, current };
  }

  return {
    launch: (signal?: AbortSignal, onStartupPreview?: HostLaunchOptions['onStartupPreview']) =>
      signal
        ? ensureHost(
            state.workdir,
            onStartupPreview ? { ...launchOptions, onStartupPreview } : launchOptions,
            signal,
          )
        : ensureHost(state.workdir, launchOptions),
    accept,
    async recover(code: string, signal: AbortSignal): Promise<void> {
      signal.throwIfAborted();
      if (!recovering || recovering.signal.aborted) {
        recovering = { signal, host: recoverHost(state.workdir, state.host, launchOptions, code, signal) };
      }
      const attempt = recovering;
      try {
        const host = await attempt.host;
        if (recovering === attempt) accept(host);
      } finally {
        if (recovering === attempt) recovering = undefined;
      }
    },
    refreshStatus,
    async refreshSnapshot(signal?: AbortSignal): Promise<HostStatusSnapshot | undefined> {
      await refreshStatus({ merge: true, ...(signal ? { signal } : {}) });
      return state.host?.status;
    },
    async restart(targetMode?: string): Promise<ManagedHost> {
      const nextOptions = targetMode === undefined ? launchOptions : { ...launchOptions, mode: targetMode };
      latestStatusRequest++;
      const host = await restartHost(state.workdir, state.host, nextOptions);
      launchOptions = nextOptions;
      return accept(host);
    },
    async reloadProvider(profile: string): Promise<ManagedHost> {
      const { taskProfile: _taskProfile, ...previousOptions } = launchOptions;
      const nextOptions = { ...previousOptions, profile };
      latestStatusRequest++;
      const host = state.host?.status.providerReload
        ? (await refreshStatus())?.current
        : accept(await restartProviderHost(state.workdir, state.host, nextOptions));
      if (!host || host.status.providerReload?.state === 'failed')
        throw new Error('已保存，Host 未能加载新的模型配置。');
      // The Host was launched with this profile. Its status may name another profile with the same model binding.
      if (!host.status.profiles?.some((entry) => entry.name === profile && entry.ready === true)) {
        throw new Error('新模型在当前 Host 中尚未就绪。');
      }
      launchOptions = nextOptions;
      return host;
    },
  };
}

// Remote connections own neither the Host process nor its repository.
export async function connectRemoteHost(transport: import('./remote-http.js').RemoteHostTransport) {
  const info = await transport.info();
  const status = await sendHostCommand(transport, { type: 'host.status' });
  let boardUrl: string | undefined;
  if (status.boardUrl) {
    try {
      const url = new URL(status.boardUrl);
      if (
        ['https:', 'http:'].includes(url.protocol) &&
        !isLoopback(url.hostname) &&
        !url.username &&
        !url.password
      )
        boardUrl = url.href;
    } catch {
      /* A Mode may publish a local path instead of a URL. */
    }
  }
  return { info, status, boardUrl };
}
