# Manage a per-user local Web gateway. The CLI and gateway share the normal user profile.
[CmdletBinding()]
param(
    [ValidateSet('Install','Status','Remove','Run')]
    [string]$Action = 'Status',
    [ValidateRange(1,65535)]
    [int]$Port = 11437,
    [string]$NodePath
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$daemon = Join-Path $root 'apps/web/dist/web-daemon.js'
if ($Action -eq 'Run') {
    Set-Location -LiteralPath $root
    for ($attempt = 0; $attempt -le 3; $attempt++) {
        $started = Get-Date
        & $NodePath $daemon --host 127.0.0.1 --port $Port -- $root
        # Explicit shutdown, an existing owner, or a port conflict must not cause a restart loop.
        if ($LASTEXITCODE -in 0,73,74) { exit $LASTEXITCODE }
        if (((Get-Date) - $started).TotalMinutes -gt 5) { $attempt = 0 }
        Start-Sleep -Seconds 3
    }
    exit 1
}
$link = Join-Path ([Environment]::GetFolderPath('Startup')) 'Saturn Web.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($link)
$description = "Saturn local Web gateway ($root)"
if ((Test-Path -LiteralPath $link) -and $shortcut.Description -ne $description) {
    throw 'A different Saturn Web startup shortcut already exists.'
}
if ($Action -eq 'Remove' -and (Test-Path -LiteralPath $link)) {
    Remove-Item -LiteralPath $link
}
if ($Action -eq 'Install') {
    if (!(Test-Path -LiteralPath $daemon -PathType Leaf)) { throw 'Run pnpm build first.' }
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $shortcut.TargetPath = (Get-Command powershell.exe -CommandType Application | Select-Object -First 1).Source
    $shortcut.Arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -Action Run -Port {1} -NodePath "{2}"' -f $PSCommandPath, $Port, $node
    $shortcut.WorkingDirectory = $root
    $shortcut.Description = $description
    $shortcut.WindowStyle = 7
    $shortcut.Save()
}
[pscustomobject]@{ Installed = Test-Path -LiteralPath $link; Path = $link }
