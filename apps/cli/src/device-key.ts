import { spawn } from 'node:child_process';
import { pipeScriptArgs, windowsPowerShell } from '@saturn-universe/protocol';
import { CliError } from './cli-diagnostics.js';

type SavedKey = { protectedToken: string } | { keyringId: string } | { token: string };
async function filter(file: string, args: string[], input: string) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 5000 });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
      if (out.length > 16384) child.kill();
    });
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve(out.trim()) : reject(new CliError('CREDENTIAL_UNAVAILABLE')),
    );
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
function dpapi(value: string, seal: boolean) {
  const method = seal
    ? '$bytes=[Text.Encoding]::UTF8.GetBytes($value); [Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($bytes,$null,$scope)))'
    : '$bytes=[Convert]::FromBase64String($value); [Console]::Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,$scope)))';
  const script = `[void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser
$value=[Console]::In.ReadToEnd()
${method}`;
  return filter(windowsPowerShell(), pipeScriptArgs(script), value);
}
export async function saveDeviceKey(token: string, id: string): Promise<SavedKey> {
  if (process.platform === 'win32') return { protectedToken: await dpapi(token, true) };
  if (process.platform === 'linux' && process.env.DBUS_SESSION_BUS_ADDRESS) {
    try {
      await filter(
        '/usr/bin/secret-tool',
        ['store', '--label=Saturn remote device', 'saturn-device', id],
        token,
      );
      return { keyringId: id };
    } catch {
      /* Minimal desktops and WSL may have no unlocked Secret Service. */
    }
  }
  return { token };
}
export async function readDeviceKey(key: SavedKey) {
  if ('protectedToken' in key) return dpapi(key.protectedToken, false);
  if ('keyringId' in key)
    return filter('/usr/bin/secret-tool', ['lookup', 'saturn-device', key.keyringId], '');
  return key.token;
}
export type { SavedKey };
