import { isLoopback } from './remote-policy.js';
import type { HostStatusSnapshot, ModeSummary } from '@saturn-universe/protocol';
import { sendHostCommand } from './host-command.js';
import { ensureHost, restartHost } from './host-launcher.js';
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

export function createReplHostConnection(state: ReplHostState, initialOptions: HostLaunchOptions) {
  let launchOptions = { ...initialOptions };
  let latestStatusRequest = 0;

  function accept(host: ManagedHost): ManagedHost {
    state.host = host;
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
    const current = accept({ ...previous, status: merge ? { ...previous.status, ...status } : status });
    return { previous, current };
  }

  return {
    launch: () => ensureHost(state.workdir, launchOptions),
    accept,
    async recover(code: string, signal: AbortSignal): Promise<void> {
      const previous = state.host;
      const host =
        code === 'STORAGE_UNAVAILABLE' || code === 'HOST_UNAVAILABLE'
          ? await restartHost(state.workdir, previous, launchOptions, signal)
          : await ensureHost(state.workdir, launchOptions, signal);
      if (previous?.owned && previous.status.epoch === host.status.epoch && !host.owned) {
        accept({ ...previous, status: host.status });
      } else {
        accept(host);
      }
    },
    refreshStatus,
    async refreshSnapshot(): Promise<HostStatusSnapshot | undefined> {
      await refreshStatus({ merge: true });
      return state.host?.status;
    },
    async restart(targetMode?: string): Promise<ManagedHost> {
      const nextOptions = targetMode === undefined ? launchOptions : { ...launchOptions, mode: targetMode };
      latestStatusRequest++;
      const host = await restartHost(state.workdir, state.host, nextOptions);
      launchOptions = nextOptions;
      return accept(host);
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
