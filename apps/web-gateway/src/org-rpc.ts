import { pathToFileURL } from 'node:url';
import {
  decodeCommand,
  parseHostStatusResult,
  parseSessionListResult,
  parseSessionSummaryResult,
} from '@saturn-universe/protocol';
import type { HostCommandInput, ProtocolReply } from '@saturn-universe/protocol';
import { exchangeHostCommand } from './ipc.js';
import { OrgError } from './org-store.js';
import type { Member, OrgStore } from './org-store.js';

const sessionReads: ReadonlySet<string> = new Set([
  'session.query',
  'session.history',
  'session.history.message',
  'session.usage',
  'session.export',
]);
const runReads: ReadonlySet<string> = new Set([
  'run.model',
  'run.summary',
  'run.timeline',
  'run.query',
  'run.progress',
  'team.query',
  'team.inbox',
  'context.query',
]);

export function orgRpc(store: OrgStore) {
  async function execute(
    root: string,
    member: Member,
    raw: unknown,
    providerId: unknown,
    modeRef: unknown,
    signal: AbortSignal,
    dispatch: AbortSignal,
    requestId: string,
    authenticate: () => Member | undefined,
  ): Promise<ProtocolReply & { warnings?: string[] }> {
    let command;
    try {
      command = decodeCommand(
        JSON.stringify({ protocolVersion: 1, requestId, commandId: requestId, command: raw }),
      ).command;
    } catch {
      throw new OrgError(400, 'INVALID_COMMAND');
    }
    const call = (
      value: HostCommandInput | ReturnType<typeof decodeCommand>['command'],
      background = false,
    ) => exchangeHostCommand(root, value, background ? dispatch : signal, requestId);
    const current = () => {
      const identity = authenticate();
      if (!identity || identity.mustChangePassword || identity.id !== member.id)
        throw new OrgError(401, 'AUTH_REQUIRED');
      if (!identity.allowedWorkspaces.includes(root)) throw new OrgError(403, 'WORKSPACE_UNAVAILABLE');
      return identity;
    };
    const write = () => {
      if (current().role === 'viewer') throw new OrgError(403, 'FORBIDDEN');
    };
    const session = (id: string) => {
      if (!store.ownsSession(root, id, member.id)) throw new OrgError(403, 'SESSION_FORBIDDEN');
    };
    const run = (id: string) => {
      if (!store.run(root, id, member.id)) throw new OrgError(403, 'RUN_FORBIDDEN');
    };
    const allowedMode = (ref: string | undefined) => {
      if (!ref || !current().allowedModes.includes(ref)) throw new OrgError(403, 'MODE_FORBIDDEN');
      return ref;
    };
    const hostModes = async () => {
      const reply = await call({ type: 'host.status' });
      const status = reply.ok ? parseHostStatusResult(reply.result) : undefined;
      if (!status?.activeMode) throw new OrgError(409, 'HOST_UNAVAILABLE');
      return status;
    };

    current();
    if ('sessionId' in command && sessionReads.has(command.type)) {
      session(command.sessionId);
      return call(command);
    }
    if ('runId' in command && runReads.has(command.type)) {
      run(command.runId);
      return call(command);
    }
    switch (command.type) {
      case 'host.status': {
        const status = await hostModes();
        const { allowedModes } = current();
        const modeSummary = ({ ref, displayName, description, webWorkspace }: typeof status.activeMode) => ({
          ref,
          displayName,
          description,
          ...(webWorkspace ? { webWorkspace: { ...webWorkspace } } : {}),
        });
        const modes = status.availableModes
          .filter((mode) => allowedModes.includes(mode.ref))
          .map(modeSummary);
        return {
          requestId,
          ok: true,
          result: {
            epoch: status.epoch,
            cursor: status.cursor ?? '0',
            availableModes: modes,
            ...(status.modeTuning
              ? {
                  modeTuning: Object.fromEntries(
                    modes.map(({ ref }) => [
                      ref,
                      (status.modeTuning?.[ref] ?? []).filter((f) => f.key === 'maxTotalTokens'),
                    ]),
                  ),
                }
              : {}),
            ...(status.activeMode && allowedModes.includes(status.activeMode.ref)
              ? { activeMode: modeSummary(status.activeMode) }
              : {}),
          },
        };
      }
      case 'workspace.query':
        return call(command);
      case 'workspace.create':
        write();
        return call({ type: 'workspace.create', rootUri: pathToFileURL(root).href }, true);
      case 'session.queue':
        session(command.sessionId);
        if (command.replace) write();
        return call(command, !!command.replace);
      case 'session.update': {
        write();
        session(command.sessionId);
        const reply = await call(command, true);
        if (reply.ok)
          store.audit('session', member.id, 'session.update', command.sessionId, {
            renamed: command.title !== undefined,
            folder: command.folder,
          });
        return reply;
      }
      case 'session.list': {
        const owned = new Set(store.sessions(root, member.id));
        const selected = [];
        const limit = command.limit ?? 32;
        let skip = command.offset ?? 0;
        for (let offset = 0; owned.size; offset += 50) {
          const result = await call({ ...command, limit: 50, offset });
          if (!result.ok) return result;
          const sessions = parseSessionListResult(result.result, command.workspaceId, 50);
          if (!sessions) throw new OrgError(502, 'INVALID_REPLY');
          for (const item of sessions) {
            if (!owned.delete(item.id)) continue;
            if (skip > 0) skip--;
            else selected.push(item);
            if (selected.length === limit) break;
          }
          if (sessions.length < 50 || selected.length === limit) break;
        }
        return { requestId, ok: true, result: JSON.parse(JSON.stringify(selected)) };
      }
      case 'session.create': {
        write();
        const host = await hostModes();
        const selected = allowedMode(typeof modeRef === 'string' ? modeRef : host.activeMode?.ref);
        if (!host.availableModes?.some(({ ref }) => ref === selected) && host.activeMode?.ref !== selected)
          throw new OrgError(403, 'MODE_FORBIDDEN');
        write();
        const created = await call(command, true);
        if (!created.ok) return created;
        const sessionId = field(created.result, 'sessionId');
        if (typeof sessionId !== 'string') throw new OrgError(502, 'INVALID_REPLY');
        // Keep initial Mode assignment and ownership out of view until both succeed.
        if (selected !== host.activeMode?.ref) {
          const assigned = await exchangeHostCommand(
            root,
            { type: 'session.mode.select', modeRef: selected, sessionId },
            dispatch,
          );
          if (!assigned.ok) return assigned;
        }
        store.ownSession(root, sessionId, member.id, selected);
        return created;
      }
      case 'session.mode.select': {
        write();
        session(command.sessionId);
        const ref = allowedMode(command.modeRef);
        // The Host also accepts shorthand selectors. Organizations authorize
        // exact catalog refs, matching the choices exposed by host.status.
        const host = await hostModes();
        if (!host.availableModes.some((mode) => mode.ref === ref)) throw new OrgError(403, 'MODE_FORBIDDEN');
        write();
        allowedMode(ref);
        const reply = await call(command, true);
        if (reply.ok)
          store.audit('session', member.id, 'session.mode.select', command.sessionId, { modeRef: ref });
        return reply;
      }
      case 'run.submit': {
        write();
        const { sessionId, workspaceId, content, config } = command.input;
        session(sessionId);
        if (
          Object.keys(command.input).some(
            (key) => !['sessionId', 'workspaceId', 'content', 'config'].includes(key),
          ) ||
          content.some((part) => part.type !== 'text') ||
          (config &&
            (Object.keys(config).some((key) => !['modeRef', 'limits'].includes(key)) ||
              (config.limits && Object.keys(config.limits).some((key) => key !== 'maxTotalTokens'))))
        )
          throw new OrgError(403, 'PROVIDER_FORBIDDEN');
        const host = await hostModes();
        const queried = await call({ type: 'session.query', sessionId });
        if (!queried.ok) return queried;
        const details = parseSessionSummaryResult(queried.result, sessionId);
        if (!details || details.workspaceId !== workspaceId) throw new OrgError(403, 'SESSION_FORBIDDEN');
        const selected = allowedMode(details.modeRef ?? host.activeMode?.ref);
        if (config?.modeRef !== undefined && config.modeRef !== selected)
          throw new OrgError(403, 'MODE_FORBIDDEN');
        write();
        const identity = current();
        const provider = store.providers(identity).find((item) => item.id === providerId);
        if (!provider) throw new OrgError(403, 'PROVIDER_FORBIDDEN');
        const apiKey = store.credential(provider.id);
        const requested = config?.limits?.maxTotalTokens ?? 200_000;
        if (requested < 1 || requested > 10_000_000) throw new OrgError(400, 'INVALID_BUDGET');
        let reserved;
        try {
          reserved = store.reserve(identity, root, sessionId, selected, provider, requestId, requested);
        } catch (error) {
          if (error instanceof OrgError && error.code === 'BUDGET_EXCEEDED')
            store.audit('session', member.id, 'budget.block', sessionId, { providerId: provider.id });
          throw error;
        }
        const reply = await exchangeHostCommand(
          root,
          {
            type: 'run.submit',
            input: { sessionId, workspaceId, content },
          },
          dispatch,
          requestId,
          undefined,
          {
            id: provider.id,
            revision: provider.revision,
            modelId: provider.modelId,
            baseURL: provider.baseURL,
            protocol: provider.protocol,
            contextWindow: provider.contextWindow,
            maxOutputTokens: provider.maxOutputTokens,
            modeRef: selected,
            maxTotalTokens: reserved.tokens,
            apiKey,
          },
        );
        if (reply.ok) {
          const id = field(reply.result, 'runId');
          if (typeof id !== 'string') throw new OrgError(502, 'INVALID_REPLY');
          store.attachRun(requestId, id);
          return reserved.warnings.length ? { ...reply, warnings: reserved.warnings } : reply;
        }
        // A transport interruption can leave a committed Run. Keep its reservation for review.
        if (!['HOST_TIMEOUT', 'HOST_DISCONNECTED', 'INVALID_REPLY'].includes(reply.error.code))
          store.rejectRun(requestId);
        if (reply.error.code === 'MODE_FORBIDDEN') throw new OrgError(403, 'MODE_FORBIDDEN');
        return reply;
      }
      case 'run.cancel': {
        write();
        run(command.runId);
        const reply = await call(command, true);
        if (reply.ok) store.audit('session', member.id, 'run.cancel', command.runId);
        return reply;
      }
      default:
        throw new OrgError(403, 'COMMAND_FORBIDDEN');
    }
  }

  async function settle(signal: AbortSignal) {
    const pending = store.pendingRuns();
    for (let offset = 0; offset < pending.length && !signal.aborted; offset += 8) {
      await Promise.all(
        pending.slice(offset, offset + 8).map(async (entry) => {
          store.checkedRun(String(entry.dispatch_id));
          const runId = String(entry.run_id);
          const command = { type: 'run.summary', runId, usage: true } as const;
          const reply = await exchangeHostCommand(String(entry.workspace), command, signal, undefined, 2000);
          if (!reply.ok || field(reply.result, 'runId') !== runId) return;
          const status = field(reply.result, 'status');
          const usage = field(reply.result, 'usage');
          if (
            typeof status !== 'string' ||
            !['completed', 'failed', 'cancelled', 'interrupted'].includes(status)
          )
            return;
          const input = field(usage, 'inputTokens');
          const output = field(usage, 'outputTokens');
          if (
            typeof input === 'number' &&
            Number.isSafeInteger(input) &&
            input >= 0 &&
            typeof output === 'number' &&
            Number.isSafeInteger(output) &&
            output >= 0
          )
            store.settleRun(String(entry.dispatch_id), input, output, status);
        }),
      );
    }
  }
  return { execute, settle };
}
function field(value: unknown, name: string): unknown {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[name] : undefined;
}
