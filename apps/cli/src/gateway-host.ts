import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import {
  encodeIpcFrame,
  maxReplyBodyBytes,
  pipeScriptArgs,
  resolveHostEndpoint,
  validateWindowsSid,
  windowsPowerShell,
} from '@saturn-universe/protocol';
import { localHostTransport, type HostTransport } from './client.js';
import { CliError } from './cli-diagnostics.js';

export function gatewayHostTransport(root: string, expectedIdentity?: string): HostTransport {
  const local = localHostTransport(root, true);
  const { endpoint, key } = resolveHostEndpoint(root, { gateway: true });
  if (!expectedIdentity) return local;
  if (process.platform === 'win32') return windowsTransport(key, validateWindowsSid(expectedIdentity));
  const uid = Number(expectedIdentity);
  if (!/^\d+$/.test(expectedIdentity) || !Number.isSafeInteger(uid) || uid === 0 || uid === process.getuid!())
    throw new CliError('HOST_IDENTITY_REQUIRED');
  return {
    async exchange(request, timeout, signal) {
      const socket = await lstat(endpoint);
      if (
        !socket.isSocket() ||
        socket.uid !== uid ||
        socket.mode & 0o007 ||
        !(socket.mode & 0o020) ||
        !process.getgroups!().includes(socket.gid)
      )
        throw new CliError('UNSAFE_HOST_ENDPOINT');
      // Prevent substitution between the ownership check and connect.
      let directory = path.dirname(endpoint);
      for (;;) {
        const parent = await lstat(directory);
        if (!parent.isDirectory() || ![0, uid, process.getuid!()].includes(parent.uid) || parent.mode & 0o022)
          throw new CliError('UNSAFE_HOST_DIRECTORY');
        const next = path.dirname(directory);
        if (next === directory) break;
        directory = next;
      }
      return local.exchange(request, timeout, signal);
    },
  };
}

// Open with identification-only impersonation and verify the owner on the *connected* handle.
// Only framed commands enter the helper. The device credential stays in the gateway process.
function windowsTransport(key: string, sid: string): HostTransport {
  const script = `
$identity=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($identity -eq '${sid}') {throw 'Separate Host identity required'}
$p=[IO.Pipes.NamedPipeClientStream]::new('.','saturn-${key}',[IO.Pipes.PipeAccessRights]'ReadData,WriteData,ReadPermissions,Synchronize',[IO.Pipes.PipeOptions]::None,[Security.Principal.TokenImpersonationLevel]::Identification,[IO.HandleInheritability]::None)
try {
  $p.Connect(3000)
  if ($p.GetAccessControl().GetOwner([Security.Principal.SecurityIdentifier]).Value -ne '${sid}') {throw 'Unexpected Host identity'}
  $inputStream=[Console]::OpenStandardInput()
  $inputStream.CopyTo($p)
  $p.Flush()
  $outputStream=[Console]::OpenStandardOutput()
  $buf=[byte[]]::new(65536)
  $total=0
  while (($n=$p.Read($buf,0,$buf.Length)) -gt 0) {
    $total += $n
    if ($total -gt ${maxReplyBodyBytes + 1}) {throw 'Large reply'}
    $outputStream.Write($buf,0,$n)
    if ([Array]::IndexOf($buf,[byte]10,0,$n) -ge 0) {break}
  }
} finally {$p.Dispose()}`;
  let active = 0;
  return {
    async exchange(request, timeout, signal) {
      if (active >= 8) throw new CliError('HOST_BUSY', undefined, true);
      signal?.throwIfAborted();
      active++;
      try {
        return await new Promise<string>((resolve, reject) => {
          const child = spawn(windowsPowerShell(), pipeScriptArgs(script), {
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'ignore'],
            signal,
            timeout: timeout || 30000,
          });
          const chunks: Buffer[] = [];
          child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
          child.stdin.on('error', () => {});
          child.once('error', () => reject(new CliError('HOST_UNAVAILABLE', undefined, true)));
          child.once('close', (code) =>
            code === 0
              ? resolve(Buffer.concat(chunks).toString('utf8'))
              : reject(new CliError('HOST_UNAVAILABLE', undefined, true)),
          );
          child.stdin.end(encodeIpcFrame(request), 'utf8');
        });
      } finally {
        active--;
      }
    },
  };
}
