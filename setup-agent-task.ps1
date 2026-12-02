# Registers the scraper agent as a Windows Scheduled Task that:
#   - starts automatically at logon
#   - restarts automatically if it fails
#   - never times out
#   - refuses to run a second copy
#
# Why a Scheduled Task and not a Windows Service:
# click.ahk clicks real screen coordinates to solve Cloudflare, which needs an
# interactive desktop session. A SYSTEM service runs in session 0 with no
# visible desktop, so AHK clicking would silently fail. LogonType Interactive
# keeps the agent (and the Electron window it spawns) in the real desktop.
#
# Run from an ELEVATED PowerShell:
#   cd C:\Users\Administrator\Desktop\mr-upwork-bot-scrapper
#   powershell -ExecutionPolicy Bypass -File .\setup-agent-task.ps1

$ErrorActionPreference = 'Stop'

$TaskName  = 'MRUpworkBotAgent'
$ScriptDir = $PSScriptRoot
$BatPath   = Join-Path $ScriptDir 'run-agent-forever.bat'

if (-not (Test-Path $BatPath)) {
    throw "run-agent-forever.bat not found at $BatPath"
}

Write-Host "Script dir : $ScriptDir"
Write-Host "Wrapper    : $BatPath"
Write-Host "Running as : $env:USERDOMAIN\$env:USERNAME"

# Remove any previous registration so this is idempotent
$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "Removing existing task '$TaskName'..."
    Stop-ScheduledTask    -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

$action = New-ScheduledTaskAction `
    -Execute 'cmd.exe' `
    -Argument "/c `"$BatPath`"" `
    -WorkingDirectory $ScriptDir

$trigger = New-ScheduledTaskTrigger -AtLogOn

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable

# Interactive so the Electron window lands on the real desktop (AHK needs it)
$principal = New-ScheduledTaskPrincipal `
    -UserId "$env:USERDOMAIN\$env:USERNAME" `
    -LogonType Interactive `
    -RunLevel Highest

Register-ScheduledTask `
    -TaskName  $TaskName `
    -Action    $action `
    -Trigger   $trigger `
    -Settings  $settings `
    -Principal $principal `
    -Description 'MRUpworkBot scraper agent (self-healing supervisor)' `
    -Force | Out-Null

Write-Host ""
Write-Host "Task '$TaskName' registered." -ForegroundColor Green
Write-Host "Starting it now..."
Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 6

Get-ScheduledTask -TaskName $TaskName |
    Select-Object TaskName, State |
    Format-Table -AutoSize

Write-Host "Checking agent health endpoint..."
try {
    $h = Invoke-RestMethod -Uri 'http://localhost:4001/health' -TimeoutSec 10
    $h.data | Format-List
} catch {
    Write-Host "Health endpoint not responding yet: $($_.Exception.Message)" -ForegroundColor Yellow
    Write-Host "Give it a few more seconds, then run: curl http://localhost:4001/health"
}
