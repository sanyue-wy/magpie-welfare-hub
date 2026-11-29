#requires -Version 5.1
<#
  Run one check-in pass through the Magpie-bundled Bun (or PATH bun).
  Registered tasks call this wrapper, never a versioned bun.exe path directly:
  Magpie upgrades add a new ~/.cache/magpie/bun/<version>/ directory.
#>
param(
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$dataDir = if ($env:MAGPIE_WELFARE_HUB_DATA_DIR) { $env:MAGPIE_WELFARE_HUB_DATA_DIR } else { Join-Path $env:APPDATA 'magpie-welfare-hub' }
$logFile = Join-Path $dataDir 'checkin-task.log'

function Write-TaskLog([string]$Level, [string]$Message) {
  try {
    if (-not (Test-Path -LiteralPath $dataDir)) {
      New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
    }
    $line = '{0} {1} {2}' -f (Get-Date).ToUniversalTime().ToString('o'), $Level, $Message
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
  } catch {
    # logging must never mask the real failure
  }
}

function Find-Bun {
  if ($env:MAGPIE_BUN -and (Test-Path -LiteralPath $env:MAGPIE_BUN)) {
    return (Resolve-Path -LiteralPath $env:MAGPIE_BUN).Path
  }

  $cacheRoot = Join-Path $env:USERPROFILE '.cache\magpie\bun'
  if (Test-Path -LiteralPath $cacheRoot) {
    $versionDirs = Get-ChildItem -LiteralPath $cacheRoot -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^\d+(\.\d+)*$' } |
      Sort-Object -Property @{ Expression = { try { [version]$_.Name } catch { [version]'0.0.0' } } } -Descending
    foreach ($dir in $versionDirs) {
      foreach ($name in @('magpie-bun.exe', 'bun.exe')) {
        $candidate = Join-Path $dir.FullName $name
        if (Test-Path -LiteralPath $candidate) { return $candidate }
      }
    }
  }

  $installed = Join-Path $env:LOCALAPPDATA 'Programs\magpie'
  if (Test-Path -LiteralPath $installed) {
    $hit = Get-ChildItem -LiteralPath $installed -Recurse -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -in @('magpie-bun.exe', 'bun.exe') } |
      Select-Object -First 1
    if ($hit) { return $hit.FullName }
  }

  $cmd = Get-Command bun -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

try {
  $bun = Find-Bun
  if (-not $bun) {
    $msg = '找不到 bun：已检查 MAGPIE_BUN、%USERPROFILE%\.cache\magpie\bun\<version>\magpie-bun.exe、%LOCALAPPDATA%\Programs\magpie 与 PATH。'
    Write-TaskLog 'ERROR' $msg
    Write-Error $msg
    exit 2
  }

  $repo = Split-Path -Parent $PSScriptRoot
  $cli = Join-Path $repo 'src\cli\checkin.ts'
  if (-not (Test-Path -LiteralPath $cli)) {
    $msg = "CLI 入口不存在：$cli"
    Write-TaskLog 'ERROR' $msg
    Write-Error $msg
    exit 3
  }

  $bunArgs = @($cli)
  if ($DryRun) { $bunArgs += '--dry-run' }

  Write-TaskLog 'INFO' "bun=$bun cli=$cli dryRun=$($DryRun.IsPresent)"
  Push-Location $repo
  try {
    $output = & $bun @bunArgs 2>&1 | ForEach-Object { $_.ToString() }
    $code = $LASTEXITCODE
  } finally {
    Pop-Location
  }
  foreach ($line in $output) { Write-TaskLog 'OUT' $line }
  if ($code -ne 0) {
    Write-TaskLog 'ERROR' "checkin exited with code $code"
  }
  exit $code
} catch {
  Write-TaskLog 'ERROR' ("未捕获异常: " + $_.Exception.Message)
  Write-Error $_
  exit 1
}
