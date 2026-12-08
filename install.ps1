param(
  [string]$Version = $(if ($env:SATURN_VERSION) { $env:SATURN_VERSION } else { 'latest' }),
  [string]$NpmPackage = $(if ($env:SATURN_NPM_PACKAGE) { $env:SATURN_NPM_PACKAGE } else { '@saturn-universe/cli' }),
  [string]$Registry,
  [string]$DockerRegistry = $(if ($env:SATURN_DOCKER_REGISTRY) { $env:SATURN_DOCKER_REGISTRY } else { 'ghcr.io/saturn-universe/saturn' }),
  [string]$DockerTag = $(if ($env:SATURN_DOCKER_TAG) { $env:SATURN_DOCKER_TAG } else { 'latest' }),
  [switch]$DockerBuild,
  [switch]$NoCli,
  [switch]$NoDocker,
  [switch]$Help
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

if ($Help) {
  Write-Output 'Usage: ./install.ps1 [-Version VERSION] [-NpmPackage NAME] [-Registry URL] [-DockerRegistry NAME] [-DockerTag TAG] [-DockerBuild] [-NoCli] [-NoDocker] [-Help]'
  return
}

function Require-Command([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "$Name is required."
  }
}

if (-not $NoCli) {
  Require-Command 'node'
  Require-Command 'npm'
  $nodeMajor = [int](& node -p 'process.versions.node.split(".")[0]')
  if ($nodeMajor -lt 26) { throw 'Node.js 26 or newer is required.' }
  $npmSpec = $NpmPackage
  if ($NpmPackage -notmatch '^(?:\.{0,2}[\\/]|[A-Za-z]:[\\/]|/|https?://|file:)') {
    $npmSpec = "$NpmPackage@$Version"
  }
  Write-Host "Installing $npmSpec ..."
  $npmArguments = @('install', '--global')
  if ($Registry) { $npmArguments += @('--registry', $Registry) }
  & npm @npmArguments $npmSpec
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

function Write-DockerUnavailable([string]$Message) {
  Write-Warning "$Message. Start Docker to install the sandbox later, or pass -NoDocker to skip it."
  if ($NoCli -or $DockerBuild) { exit 1 }
}

if (-not $NoDocker) {
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Write-DockerUnavailable 'Docker is unavailable'
  } elseif ($DockerBuild) {
    if (-not (Test-Path 'docker/sandboxes/Dockerfile')) { throw 'Run -DockerBuild from the Saturn repository root.' }
    & docker build -t "saturn-sandbox:$DockerTag" 'docker/sandboxes'
    if ($LASTEXITCODE -ne 0) { Write-DockerUnavailable 'Could not build the sandbox image' }
  } else {
    $prefix = if ($DockerRegistry.Trim()) { "$($DockerRegistry.TrimEnd('/'))/saturn-sandbox" } else { 'saturn-sandbox' }
    $image = "${prefix}:$DockerTag"
    Write-Host "Pulling $image ..."
    & docker pull $image
    if ($LASTEXITCODE -ne 0) { Write-DockerUnavailable 'Could not pull the sandbox image' }
  }
}

Write-Host "Saturn installation complete. Run 'saturn provider add' and then 'saturn'."
