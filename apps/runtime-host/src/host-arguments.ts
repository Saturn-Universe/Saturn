import { RuntimeError } from '@saturn-universe/core';

export function parseHostArguments(args: readonly string[]) {
  let root: string | undefined;
  let configFile: string | undefined;
  let profile: string | undefined;
  let taskProfile: string | undefined;
  let mode: string | undefined;
  let gatewayIdentity: string | undefined;
  let inspectModes = false;
  let inspectPermission = false;
  let allowUnsafeSandboxFallback = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--allow-unsafe-sandbox-fallback') {
      allowUnsafeSandboxFallback = true;
    } else if (arg === '--inspect-modes') {
      inspectModes = true;
    } else if (arg === '--inspect-permission') {
      inspectPermission = true;
    } else if (['--config', '--profile', '--task-profile', '--mode', '--gateway-identity'].includes(arg)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw invalid();
      if (arg === '--gateway-identity') {
        if (gatewayIdentity) throw invalid();
        gatewayIdentity = value;
      }
      if (arg === '--config') {
        if (configFile) throw invalid();
        configFile = value;
      }
      if (arg === '--profile') {
        if (profile) throw invalid();
        profile = value;
      }
      if (arg === '--task-profile') {
        if (taskProfile) throw invalid();
        taskProfile = value;
      }
      if (arg === '--mode') {
        if (mode) throw invalid();
        mode = value;
      }
    } else if (arg.startsWith('--')) throw invalid();
    else if (!root) root = arg;
    else throw invalid();
  }
  if (!root) root = process.cwd();
  if (inspectModes && inspectPermission) throw invalid();
  return {
    root,
    ...(configFile ? { configFile } : {}),
    ...(profile ? { profile } : {}),
    ...(taskProfile ? { taskProfile } : {}),
    ...(mode ? { mode } : {}),
    ...(gatewayIdentity ? { gatewayIdentity } : {}),
    ...(inspectModes ? { inspectModes: true } : {}),
    ...(inspectPermission ? { inspectPermission: true } : {}),
    ...(allowUnsafeSandboxFallback ? { allowUnsafeSandboxFallback: true } : {}),
  };
}

function invalid() {
  return new RuntimeError('INVALID_CONFIG', 'Invalid Host configuration');
}
