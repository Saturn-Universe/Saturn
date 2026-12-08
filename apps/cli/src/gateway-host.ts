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
import { CliError, CommandError } from './cli-diagnostics.js';

export function gatewayHostTransport(
  root: string,
  expectedIdentity?: string,
  onDiagnostic?: (error: CommandError) => void,
): HostTransport {
  const local = localHostTransport(root, true);
  const { endpoint, key } = resolveHostEndpoint(root, { gateway: true });
  if (!expectedIdentity) return local;
  if (process.platform === 'win32')
    return windowsTransport(key, validateWindowsSid(expectedIdentity), onDiagnostic);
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

const maxWindowsStderrBytes = 4096;

export function windowsGatewayDiagnostic(stderr: string, code?: string) {
  // Match known error families and emit fixed text. PowerShell may print input excerpts or local paths.
  if (/Separate Host identity required/.test(stderr)) return '网关与 Host 需要使用不同的 Windows 账户。';
  if (/Unexpected Host identity/.test(stderr)) return '命名管道所有者与 --host-identity 指定的 SID 不一致。';
  if (/UnauthorizedAccessException|Access is denied|拒绝访问|PermissionDenied|\bEACCES\b/i.test(stderr))
    return '无法访问 Host 命名管道。请检查两个 Windows 账户及命名管道 ACL。';
  if (/TimeoutException|timed out|超时/i.test(stderr))
    return '连接 Host 命名管道超时。请检查 Host 是否正在运行。';
  if (/Large reply/.test(stderr)) return 'Host 命名管道返回了超出限制的回复。';
  if (code === 'ENOENT') return '无法启动 Windows PowerShell。请检查系统 PowerShell 安装。';
  return 'Windows PowerShell 无法访问 Host 命名管道。请检查 Host 是否运行，以及服务账户和 ACL。';
}

// Open with identification-only impersonation and verify the owner on the *connected* handle.
// Only framed commands enter the helper. The device credential stays in the gateway process.
function windowsTransport(
  key: string,
  sid: string,
  onDiagnostic?: (error: CommandError) => void,
): HostTransport {
  const script = `
$ErrorActionPreference='Stop'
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
  let lastDiagnostic: { text: string; at: number } | undefined;
  function failure(detail: string) {
    const error = new CommandError('HOST_UNAVAILABLE', detail);
    if (lastDiagnostic?.text !== detail || Date.now() - lastDiagnostic.at >= 30000) {
      lastDiagnostic = { text: detail, at: Date.now() };
      onDiagnostic?.(error);
    }
    return error;
  }
  return {
    async exchange(request, timeout, signal) {
      if (active >= 8) throw new CliError('HOST_BUSY', undefined, true);
      signal?.throwIfAborted();
      active++;
      try {
        return await new Promise<string>((resolve, reject) => {
          const child = spawn(windowsPowerShell(), pipeScriptArgs(script), {
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
            signal,
            timeout: timeout || 30000,
          });
          const chunks: Buffer[] = [];
          const errorChunks: Buffer[] = [];
          let errorBytes = 0;
          child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
          child.stderr.on('data', (chunk: Buffer) => {
            const bytes = Math.min(chunk.length, maxWindowsStderrBytes - errorBytes);
            if (!bytes) return;
            errorChunks.push(Buffer.from(chunk.subarray(0, bytes)));
            errorBytes += bytes;
          });
          child.stdin.on('error', () => {});
          let spawnFailed = false;
          child.once('error', (error: NodeJS.ErrnoException) => {
            spawnFailed = true;
            reject(signal?.aborted ? signal.reason : failure(windowsGatewayDiagnostic('', error.code)));
          });
          child.once('close', (code) => {
            if (spawnFailed) return;
            if (signal?.aborted) reject(signal.reason);
            else if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
            else reject(failure(windowsGatewayDiagnostic(Buffer.concat(errorChunks).toString('utf8'))));
          });
          child.stdin.end(encodeIpcFrame(request), 'utf8');
        });
      } finally {
        active--;
      }
    },
  };
}
