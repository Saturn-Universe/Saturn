import { chmod, chown } from 'node:fs/promises';
import { validateWindowsSid } from '@saturn-universe/protocol/host-bootstrap';

// Unix uses a dedicated group shared only by the Host and gateway accounts.
// Windows grants the gateway data access to the pipe without granting instance creation.
export async function grantGatewayAccess(
  endpoint: string,
  gatewayEndpoint: string,
  identity: string | undefined,
  applyWindowsGrant: (request: string) => Promise<void>,
) {
  if (process.platform !== 'win32') {
    await chmod(endpoint, 0o600);
    if (!identity) return chmod(gatewayEndpoint, 0o600);
    if (!/^\d+$/.test(identity)) throw new Error('Expected numeric gateway group ID');
    await chown(gatewayEndpoint, process.getuid!(), Number(identity));
    await chmod(gatewayEndpoint, 0o660);
    return;
  }
  const sid = identity && validateWindowsSid(identity);
  const names = [endpoint, gatewayEndpoint].map((address) => {
    const name = address.slice(address.lastIndexOf('\\') + 1);
    if (!/^saturn-[a-f0-9]{64}$/.test(name)) throw new Error('Invalid pipe name');
    return name;
  });
  await applyWindowsGrant([names[0], names[1], sid ?? ''].join('|'));
}

// Invoked only after both endpoints have been bound. Arguments are data on the
// ownership helper's private stdin and are never evaluated as PowerShell.
export const windowsGatewayGrant = `function Set-SaturnGatewayAccess($localName,$gatewayName,$sid) {
$owner=[Security.Principal.WindowsIdentity]::GetCurrent().User
$gateway=if ($sid) { [Security.Principal.SecurityIdentifier]::new($sid) }
if ($owner -eq $gateway) {throw 'Host and gateway require separate accounts'}
foreach ($name in @($localName,$gatewayName)) {
  $pipe=[IO.Pipes.NamedPipeClientStream]::new('.', $name, [IO.Pipes.PipeAccessRights]'ReadData,WriteData,ReadPermissions,ChangePermissions', [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification, [IO.HandleInheritability]::None)
  try {
    $pipe.Connect(5000)
    $acl=$pipe.GetAccessControl()
    $acl.SetAccessRuleProtection($true,$false)
    foreach ($rule in @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))) {$acl.RemoveAccessRuleSpecific($rule)}
    $network=[Security.Principal.SecurityIdentifier]::new('S-1-5-2')
    $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($network,[IO.Pipes.PipeAccessRights]::FullControl,'Deny'))
    $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($owner,[IO.Pipes.PipeAccessRights]::FullControl,'Allow'))
    if ($gateway -and $name -eq $gatewayName) { $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($gateway,[IO.Pipes.PipeAccessRights]'ReadData,WriteData,ReadPermissions,Synchronize','Allow')) }
    $pipe.SetAccessControl($acl)
  } finally {$pipe.Dispose()}
}
}`;
