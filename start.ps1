# Theme Studio start script for Windows (PowerShell 5.1 or later).
# Finds a UniconOS epkg SDK image in Docker, checks that epkg runs, and starts the studio on top of it.
# Without an SDK image the studio still starts, but it cannot build packages.
#   .\start.cmd          check and start
#   .\start.cmd -Check   only check
param([switch]$Check)
$ErrorActionPreference = 'Continue'
Set-Location $PSScriptRoot

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Write-Host 'Docker is not installed. Get it from https://docs.docker.com/get-docker/'; exit 1
}
docker info *> $null
if ($LASTEXITCODE -ne 0) { Write-Host 'Docker is installed but not running. Start Docker and try again.'; exit 1 }

# Returns the epkg version if epkg runs in the image, otherwise nothing.
function Get-EpkgVersion([string]$Image) {
  $out = docker run --rm --pull never --network none --platform linux/amd64 $Image epkg --epkgversion 2>$null
  if ($LASTEXITCODE -eq 0) { $out | Where-Object { $_ -match 'epkg' } | Select-Object -First 1 }
}

# Local images that may hold epkg: official SDK names first (newest tag first), then renamed or custom ones.
function Get-Candidates {
  $all = @(docker images --format '{{.Repository}}:{{.Tag}}')
  $label = @(docker images --filter 'label=org.opencontainers.image.title=epkg Build Environment' --format '{{.Repository}}:{{.Tag}}')
  $sortKey = { [regex]::Replace(($_ -split ':')[-1], '\d+', { param($m) $m.Value.PadLeft(8, '0') }) }
  $official = @($all | Where-Object { $_ -match 'sdk-epkg:' } | Sort-Object $sortKey -Descending)
  $named = @($all | Where-Object { $_ -match 'epkg' })
  ($official + $named + $label) | Where-Object { $_ -and $_ -notmatch '^(uniconos|elux)-theme-studio:' -and $_ -notmatch '<none>' } | Select-Object -Unique
}

$envLines = @()
if (Test-Path .env) { $envLines = @(Get-Content .env) }

# EPKG_IMAGE from the environment, then from .env, then whatever is found.
$wanted = $env:EPKG_IMAGE
if (-not $wanted) { $wanted = $envLines | Where-Object { $_ -match '^EPKG_IMAGE=' } | ForEach-Object { $_ -replace '^EPKG_IMAGE=', '' } | Select-Object -Last 1 }

$image = $null; $version = $null
if ($wanted) {
  $version = Get-EpkgVersion $wanted
  if ($version) { $image = $wanted } else { Write-Host "epkg does not run in $wanted, looking for another image." }
}
if (-not $image) {
  foreach ($c in @(Get-Candidates)) {
    $version = Get-EpkgVersion $c
    if ($version) { $image = $c; break }
  }
}

if (-not $image) {
  docker info *> $null
  if ($LASTEXITCODE -ne 0) { Write-Host 'Docker stopped answering. Restart it and try again. Nothing was changed.'; exit 1 }
}
if ($image) {
  Write-Host "epkg SDK:    $image ($version)"
} else {
  Write-Host 'epkg SDK:    not found. You can design and preview, but not build packages.'
  Write-Host '             See "Install the epkg SDK" in README.md, then run start.cmd again.'
}

# The epkg command is for using epkg by hand. The studio does not need it.
# start.cmd runs without your profile, so look in the profile files too.
$profiles = @($PROFILE.CurrentUserAllHosts, $PROFILE.CurrentUserCurrentHost)
$docs = [Environment]::GetFolderPath('MyDocuments')
if ($docs) { foreach ($d in 'PowerShell', 'WindowsPowerShell') { foreach ($f in 'profile.ps1', 'Microsoft.PowerShell_profile.ps1') { $profiles += [IO.Path]::Combine($docs, $d, $f) } } }
$hasCommand = [bool](Get-Command epkg -ErrorAction SilentlyContinue)
foreach ($p in $profiles) {
  if ($p -and (Test-Path $p) -and (Select-String -Path $p -Pattern '^\s*function\s+epkg\b' -Quiet)) { $hasCommand = $true }
}
if ($hasCommand) { Write-Host 'epkg alias:  found' } else { Write-Host 'epkg alias:  not found (optional, see README.md)' }

if ($Check) { if ($image) { exit 0 } else { exit 1 } }

# Remember the image, so that a plain "docker compose up -d --build" uses it too.
$envLines = @($envLines | Where-Object { $_ -notmatch '^EPKG_IMAGE=' })
if ($image) { $envLines += "EPKG_IMAGE=$image" }
Set-Content -Path .env -Value $envLines -Encoding ascii
Remove-Item Env:EPKG_IMAGE -ErrorAction SilentlyContinue

docker compose up -d --build
if ($LASTEXITCODE -ne 0) { exit 1 }
$port = $env:STUDIO_PORT
if (-not $port) { $port = $envLines | Where-Object { $_ -match '^STUDIO_PORT=' } | ForEach-Object { $_ -replace '^STUDIO_PORT=', '' } | Select-Object -Last 1 }
if (-not $port) { $port = '8484' }
$url = "http://localhost:$port"
# Reading the projects also proves that Docker can read the data folder.
$ok = $false
foreach ($i in 1..10) {
  try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "$url/api/projects" | Out-Null; $ok = $true; break } catch { Start-Sleep -Seconds 1 }
}
if (-not $ok) { Write-Host "The studio was started but can't read its data folder. Restart Docker and run start.cmd again."; exit 1 }
Write-Host "Theme Studio is running on $url"
