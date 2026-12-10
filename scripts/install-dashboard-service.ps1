param(
    [string]$ListenAddress = '0.0.0.0',
    [int]$Port = 80
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$taskName = 'GitHub Pulse Dashboard'
$taskPath = '\GitHubPulse\'
$runner = Join-Path $PSScriptRoot 'run-dashboard-server.ps1'
$nodePath = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path -LiteralPath $nodePath)) { $nodePath = (Get-Command node -ErrorAction Stop).Source }
$userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { throw 'Run this script from an elevated PowerShell.' }

$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType S4U -RunLevel Limited
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$argument = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$runner`" -ListenAddress $ListenAddress -Port $Port"
$action = New-ScheduledTaskAction -Execute $powershell -Argument $argument -WorkingDirectory $projectRoot
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)

$existing = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction SilentlyContinue
if ($existing) { Stop-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction SilentlyContinue }
$null = Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Action $action -Trigger $trigger `
    -Principal $principal -Settings $settings -Force `
    -Description 'Always-on GitHub Pulse dashboard. Binds to the LAN and restarts the Node server if it exits.'

$ruleName = 'GitHub Pulse Dashboard'
$existingRule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($existingRule) { Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue }
New-NetFirewallRule -DisplayName $ruleName -Group 'GitHub Pulse' -Description 'Allow LAN access to the GitHub Pulse dashboard.' `
    -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -Profile Private | Out-Null

Start-ScheduledTask -TaskName $taskName -TaskPath $taskPath
$ready = $false
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    try {
        $response = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 2
        if ($response.StatusCode -eq 200 -and $response.Content.Contains('<title>GitHub Pulse')) { $ready = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 250
}
if (-not $ready) {
    throw "Dashboard service did not become ready. Check $projectRoot\.scratch\dashboard-service.log."
}

$addresses = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
    Select-Object -ExpandProperty IPAddress
$urls = @($addresses | ForEach-Object { if ($Port -eq 80) { "http://$_" } else { "http://${_}:$Port" } })
if (-not $urls) { $urls = @("http://127.0.0.1" + $(if ($Port -eq 80) { '' } else { ":$Port" })) }

Write-Output "Dashboard service installed: $($taskPath.TrimEnd('\'))\$taskName"
Write-Output "Local status: http://127.0.0.1$(if ($Port -eq 80) { '' } else { ":$Port" })"
$urls | ForEach-Object { Write-Output "LAN URL: $_" }
