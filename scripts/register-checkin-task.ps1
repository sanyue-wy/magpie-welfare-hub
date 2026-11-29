#requires -Version 5.1
<#
  Register (or remove) a daily Windows scheduled task that runs the dynamic
  wrapper scripts/run-checkin.ps1. The wrapper probes the newest
  ~/.cache/magpie/bun/<version>/magpie-bun.exe at run time, so Magpie upgrades
  do not break the task.

  Examples:
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register-checkin-task.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register-checkin-task.ps1 -Time 08:15
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\register-checkin-task.ps1 -Unregister
#>
param(
  [string]$TaskName = 'MagpieWelfareHubCheckin',
  [string]$Time = '08:05',
  [switch]$Unregister
)

$ErrorActionPreference = 'Stop'

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Warning '未以管理员身份运行：当前用户自己的计划任务通常仍可创建；若失败请用管理员 PowerShell 重试。'
}

if ($Unregister) {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $existing) {
    Write-Host "计划任务不存在：$TaskName"
    exit 0
  }
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "已删除计划任务：$TaskName"
  exit 0
}

if ($Time -notmatch '^([01]\d|2[0-3]):[0-5]\d$') {
  throw "时间格式必须是 HH:mm（24 小时制），当前：$Time"
}

$repo = Split-Path -Parent $PSScriptRoot
$wrapper = Join-Path $PSScriptRoot 'run-checkin.ps1'
if (-not (Test-Path -LiteralPath $wrapper)) { throw "包装脚本不存在：$wrapper" }

$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $powershell -Argument (
  '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}"' -f $wrapper
) -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -Daily -At $Time
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Write-Host "已注册计划任务：$TaskName"
Write-Host "  时间：每天 $Time"
Write-Host "  命令：$powershell -File `"$wrapper`""
Write-Host "  日志：$env:APPDATA\magpie-welfare-hub\checkin-task.log"
Write-Host "  卸载：powershell -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Unregister"
Write-Host '  提示：立即测试一次可运行  Start-ScheduledTask -TaskName ' + $TaskName
