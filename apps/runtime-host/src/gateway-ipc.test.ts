import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { pipeScriptArgs, resolveHostEndpoint, windowsPowerShell } from '@saturn-universe/protocol';
import { expect, it } from 'vitest';
import { acquireOwnership } from './ownership.js';
import { grantGatewayAccess } from './gateway-ipc.js';

it.runIf(process.platform === 'win32')('restricts the gateway grant to the gateway pipe', async () => {
  const root = path.resolve('.tmp', randomUUID());
  const endpoints = [
    resolveHostEndpoint(root).endpoint,
    resolveHostEndpoint(root, { gateway: true }).endpoint,
  ];
  const servers = endpoints.map(() => createServer((socket) => socket.resume()));
  const gatewaySid = 'S-1-5-21-1000-2000-3000-1001';
  const owner = await acquireOwnership(resolveHostEndpoint(root).key, root);
  try {
    await Promise.all(servers.map((server, i) => once(server.listen(endpoints[i]!), 'listening')));
    await grantGatewayAccess(endpoints[0]!, endpoints[1]!, gatewaySid, owner.applyWindowsGrant);
    const pipeNames = endpoints.map((endpoint) => endpoint.slice(endpoint.lastIndexOf('\\') + 1));
    const script = `
foreach ($name in @('${pipeNames[0]}','${pipeNames[1]}')) {
  $pipe=[IO.Pipes.NamedPipeClientStream]::new('.', $name, [IO.Pipes.PipeAccessRights]'ReadData,ReadPermissions', [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification, [IO.HandleInheritability]::None)
  try {
    $pipe.Connect(5000)
    $acl=$pipe.GetAccessControl()
    $grants=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -eq '${gatewaySid}' })
    $allowed=[IO.Pipes.PipeAccessRights]'ReadData,WriteData,ReadPermissions,Synchronize'
    [int]$acl.AreAccessRulesProtected
    $grants.Count
    foreach ($grant in $grants) { [int]($grant.PipeAccessRights -eq $allowed -and $grant.AccessControlType -eq 'Allow') }
  } finally { $pipe.Dispose() }
}`;
    const { stdout } = await promisify(execFile)(windowsPowerShell(), pipeScriptArgs(script), {
      windowsHide: true,
    });
    expect(stdout.trim().split(/\s+/)).toEqual(['1', '0', '1', '1', '1']);
  } finally {
    await owner.release();
    for (const server of servers) if (server.listening) server.close();
  }
});
