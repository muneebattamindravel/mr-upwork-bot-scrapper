# One-shot cleanup for the stuck state you would normally fix by hand in VNC.
# Kills leftover agent processes, orphan cmd windows, and tagged Electron
# processes, so the new supervised agent starts from a clean slate.
#
# Run from an ELEVATED PowerShell:
#   cd C:\Users\Administrator\Desktop\mr-upwork-bot-scrapper
#   powershell -ExecutionPolicy Bypass -File .\cleanup-orphans.ps1

$BotTag = 'ec2-t2micro-scraper-bot'

Write-Host "=== BEFORE ===" -ForegroundColor Cyan
Get-Process node, electron, cmd -ErrorAction SilentlyContinue |
    Select-Object Id, ProcessName, StartTime |
    Sort-Object ProcessName, StartTime |
    Format-Table -AutoSize

# 1. Stop the scheduled task if it is already registered
if (Get-ScheduledTask -TaskName 'MRUpworkBotAgent' -ErrorAction SilentlyContinue) {
    Write-Host "Stopping existing MRUpworkBotAgent task..."
    Stop-ScheduledTask -TaskName 'MRUpworkBotAgent' -ErrorAction SilentlyContinue
}

# 2. Kill tagged Electron processes (the scraper itself)
Write-Host "Killing tagged Electron processes..."
Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*--bot-tag=$BotTag*" } |
    ForEach-Object {
        Write-Host "  stopping electron pid $($_.ProcessId)"
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }

# 3. Kill any remaining electron from this folder
Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*mr-upwork-bot-scrapper*" } |
    ForEach-Object {
        Write-Host "  stopping stray electron pid $($_.ProcessId)"
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }

# 4. Kill the orphan titled cmd windows left by the old v2 launcher
Write-Host "Killing orphan scraper terminal windows..."
cmd /c 'taskkill /F /T /FI "WINDOWTITLE eq UPWORK_SCRAPER_BOT_WINDOW"' 2>$null | Out-Null
cmd /c 'taskkill /F /T /FI "WINDOWTITLE eq MRUPWORKBOT_AGENT"'        2>$null | Out-Null

# 5. Kill any node running agent.js
Write-Host "Killing existing agent.js processes..."
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*agent.js*' } |
    ForEach-Object {
        Write-Host "  stopping node pid $($_.ProcessId)"
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }

Start-Sleep -Seconds 2

Write-Host ""
Write-Host "=== AFTER ===" -ForegroundColor Cyan
Get-Process node, electron -ErrorAction SilentlyContinue |
    Select-Object Id, ProcessName, StartTime |
    Format-Table -AutoSize

Write-Host ""
Write-Host "Cleanup complete." -ForegroundColor Green
Write-Host "Next: powershell -ExecutionPolicy Bypass -File .\setup-agent-task.ps1"
