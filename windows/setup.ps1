#Requires -Version 5.1
<#
  First-time Windows setup for Immich (Native, Zero Docker)
  Invoked only via: Immich.bat setup
#>
$ErrorActionPreference = "Stop"
$AppDir = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $AppDir

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Start-Process powershell -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`"" -Verb RunAs
    exit
}

Write-Host "=== Immich Native Windows Setup ===" -ForegroundColor Cyan

# 1. Check prerequisites
$env:PATH = "$env:USERPROFILE\.bun\bin;C:\Program Files\Git\cmd;$env:PATH"
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    winget install --id Git.Git -e --source winget --silent --accept-source-agreements --accept-package-agreements
}
if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
    irm bun.sh/install.ps1 | iex
}

# 2. Ensure directories exist
$StackDir = Join-Path $AppDir "stack"
$BuildDir = Join-Path $StackDir "build"
$GeodataDir = Join-Path $BuildDir "geodata"
$WwwDir = Join-Path $BuildDir "www"
New-Item -ItemType Directory -Path $GeodataDir, $WwwDir -Force | Out-Null
if (-not (Test-Path (Join-Path $GeodataDir "geodata-date.txt"))) {
    Set-Content -Path (Join-Path $GeodataDir "geodata-date.txt") -Value "2026-11-14" -Encoding UTF8
}

# 3. Create server/.env ONLY if missing (never overwrite existing DB/SSO credentials!)
$EnvPath = Join-Path $AppDir "server\.env"
if (-not (Test-Path $EnvPath)) {
    $UploadDir = if (Test-Path "G:\immich\Photos") { "G:\immich\Photos" } else { Join-Path $AppDir "photos" }
    @"
NODE_ENV=production
IMMICH_PORT=2283
IMMICH_HOST=0.0.0.0
DB_HOSTNAME=127.0.0.1
DB_PORT=5432
DB_USERNAME=postgres
DB_PASSWORD=postgres
DB_DATABASE_NAME=immich
REDIS_HOSTNAME=127.0.0.1
REDIS_PORT=6379
UPLOAD_LOCATION=$UploadDir
IMMICH_MACHINE_LEARNING_URL=http://127.0.0.1:3003
IMMICH_CHUNK_SIZE_MB=50
IMMICH_ALLOW_REVERSE_PROXY=true
IMMICH_BUILD_DATA=$BuildDir
"@ | Set-Content -Path $EnvPath -Encoding UTF8
    Write-Host "[OK] Created default server\.env (edit DB/SSO credentials as needed)." -ForegroundColor Green
} else {
    Write-Host "[OK] Existing server\.env preserved." -ForegroundColor Green
}

# 4. Firewall isolation
netsh advfirewall firewall delete rule name="Immich Server (Port 2283)" 2>$null | Out-Null
netsh advfirewall firewall add rule name="Immich Server (Port 2283)" dir=in action=allow protocol=TCP localport=2283 profile=any | Out-Null
netsh advfirewall firewall delete rule name="PostgreSQL-Block-External" 2>$null | Out-Null
netsh advfirewall firewall add rule name="PostgreSQL-Block-External" dir=in action=block protocol=TCP localport=5432 remoteip=192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,100.64.0.0/10,Internet profile=any | Out-Null

# 5. Install deps and build
Write-Host "[*] Installing dependencies with Bun..." -ForegroundColor Yellow
bun install
Write-Host "[*] Building server..." -ForegroundColor Yellow
bun run --cwd (Join-Path $AppDir "server") build

$WebBuild = Join-Path $AppDir "web\build"
if (Test-Path (Join-Path $WebBuild "index.html")) {
    Copy-Item "$WebBuild\*" $WwwDir -Recurse -Force
}

Write-Host "[OK] Setup complete. Run Immich.bat start to launch." -ForegroundColor Green
