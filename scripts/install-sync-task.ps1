param([switch]$InteractiveOnly)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$config = Import-PowerShellDataFile (Join-Path $PSScriptRoot 'sync-task-config.psd1')
$runner = Join-Path $PSScriptRoot 'scheduled-sync.ps1'
$userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$logonType = if ($InteractiveOnly) { 'Interactive' } else { 'S4U' }
$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType $logonType -RunLevel Limited
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$runner`" -ScheduleRevision $($config.Revision)" -WorkingDirectory $projectRoot
$times = $config.Times
# 明确使用北京时间，避免 At 解析为安装进程所在时区的同名时刻。
$today = [datetimeoffset]::Now.ToOffset([timespan]::FromHours(8)).ToString('yyyy-MM-dd')
function New-PulseDailyTrigger([string]$Time) {
    $boundary = $today + 'T' + $Time + ':00+08:00'
    $trigger = New-ScheduledTaskTrigger -Daily -At ([datetimeoffset]::Parse($boundary).LocalDateTime)
    $trigger.StartBoundary = $boundary
    return $trigger
}
$triggers = @($times | ForEach-Object { New-PulseDailyTrigger $_ })
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 55) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$service = New-Object -ComObject 'Schedule.Service'
$service.Connect()
try { $null = $service.GetFolder($config.Path.TrimEnd('\')) }
catch { $null = $service.GetFolder('\').CreateFolder($config.Path.Trim('\')) }
$watchAction = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$runner`" -ScheduleRevision $($config.Revision) -RecoveryWatch" -WorkingDirectory $projectRoot
$watchTrigger = New-PulseDailyTrigger '00:00'
$repetition = New-ScheduledTaskTrigger -Once -At '00:00' -RepetitionInterval (New-TimeSpan -Minutes $config.RecoveryIntervalMinutes) -RepetitionDuration (New-TimeSpan -Days 1)
$watchTrigger.Repetition = $repetition.Repetition
$logDirectory = Join-Path $projectRoot '.scratch/scheduled-sync'
New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
# 原位更新同名任务。事先备份两份定义，保留相同登录方式的原运行账号。
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$files = @{ $config.Name = 'task-definition.xml'; $config.RecoveryName = 'watchdog-definition.xml' }
$previous = @{}
$principals = @{}
foreach ($name in $files.Keys) {
    $principals[$name] = $principal
    $existing = Get-ScheduledTask -TaskName $name -TaskPath $config.Path -ErrorAction SilentlyContinue
    if ($existing) {
        $previous[$name] = Export-ScheduledTask -InputObject $existing
        # Export-ScheduledTask 返回的 XML 声明为 UTF-16。
        $previous[$name] | Set-Content -LiteralPath (Join-Path $logDirectory "before-$stamp-$($files[$name])") -Encoding Unicode
        if ([string]$existing.Principal.LogonType -eq $logonType) { $principals[$name] = $existing.Principal }
    }
}
$changed = @()
try {
    $historyTimes = @($times | Where-Object { [int]$_.Split(':')[0] -ge 8 })
    $description = "每日 $($times.Count) 轮，间隔至少 65 分钟。北京时间 $($historyTimes -join '、') 补齐全量增星历史，末轮核验覆盖。"
    $task = Register-ScheduledTask -TaskName $config.Name -TaskPath $config.Path -Action $action -Trigger $triggers -Principal $principals[$config.Name] -Settings $settings -Description $description -Force
    $changed += $config.Name
    $watchTask = Register-ScheduledTask -TaskName $config.RecoveryName -TaskPath $config.Path -Action $watchAction -Trigger $watchTrigger -Principal $principals[$config.RecoveryName] -Settings $settings -Description "每 $($config.RecoveryIntervalMinutes) 分钟检查当期覆盖，未齐时按冷却、额度和间隔自动补偿，避让固定轮次。" -Force
    $changed += $config.RecoveryName
    $health = & (Join-Path $PSScriptRoot 'check-sync-task.ps1') -AllowInteractive:$InteractiveOnly -WriteRegistration
} catch {
    foreach ($name in $changed) {
        if ($previous.ContainsKey($name)) {
            Register-ScheduledTask -TaskName $name -TaskPath $config.Path -Xml $previous[$name] -Force | Out-Null
        }
    }
    throw
}
Export-ScheduledTask -InputObject $task | Set-Content -LiteralPath (Join-Path $logDirectory $files[$config.Name]) -Encoding Unicode
Export-ScheduledTask -InputObject $watchTask | Set-Content -LiteralPath (Join-Path $logDirectory $files[$config.RecoveryName]) -Encoding Unicode
$legacy = Get-ScheduledTask -TaskName $config.LegacyName -TaskPath '\' -ErrorAction SilentlyContinue
if ($legacy) {
    $backup = Join-Path $logDirectory 'task-definition-legacy-before-migration.xml'
    if (-not (Test-Path -LiteralPath $backup)) { Export-ScheduledTask -InputObject $legacy | Set-Content -LiteralPath $backup -Encoding Unicode }
    $legacy | Disable-ScheduledTask | Out-Null
}
$info = Get-ScheduledTaskInfo -InputObject $task
[PSCustomObject]@{Name=$task.TaskName;Path=$task.TaskPath;State=[string]$task.State;LogonType=$logonType;Times=$times;NextRun=$info.NextRunTime} | ConvertTo-Json -Compress
