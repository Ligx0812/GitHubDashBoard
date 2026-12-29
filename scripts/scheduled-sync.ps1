param(
    [datetime]$ScheduledTime,
    [switch]$PlanOnly,
    [switch]$VerifyConnection,
    [string]$ScheduleRevision = '',
    [switch]$RecoveryWatch
)

$ErrorActionPreference = 'Stop'
function Get-BeijingTime {
    return ([datetimeoffset](Get-Date)).ToOffset([timespan]::FromHours(8))
}
# 显式传入的轮次已是北京时间。默认按实际启动时刻选择批次，包括错过后的补跑。
if (-not $PSBoundParameters.ContainsKey('ScheduledTime')) {
    $ScheduledTime = (Get-BeijingTime).DateTime
}
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot
$config = Import-PowerShellDataFile (Join-Path $PSScriptRoot 'sync-task-config.psd1')
if (-not $PlanOnly -and -not $VerifyConnection -and $ScheduleRevision -ne $config.Revision) {
    $directory = Join-Path $projectRoot '.scratch/scheduled-sync'
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    $entry = [PSCustomObject]@{at=(Get-Date).ToUniversalTime().ToString('o');stage='skipped';reason='retired-task-definition';requests=0} | ConvertTo-Json -Compress
    Add-Content -LiteralPath (Join-Path $directory 'retired-entry.jsonl') -Value $entry -Encoding UTF8
    Write-Output $entry
    exit 0
}
# 计划任务进程可能继承旧环境，显式读取用户当前凭据；不写入参数或日志。
if (-not $env:GITHUB_TOKEN) {
    $env:GITHUB_TOKEN = [Environment]::GetEnvironmentVariable('GITHUB_TOKEN', 'User')
}
$nodePath = (Get-Command node -ErrorAction Stop).Source
$fullBatch = $ScheduledTime.Hour -lt 6
$collectorArgs = @((Join-Path $PSScriptRoot 'sync-scheduled.mjs'))
if ($RecoveryWatch) {
    $fullBatch = $false
    $collectorArgs += @('--watch')
} elseif ($fullBatch) {
    $collectorArgs += @('--profile', 'full')
    if ($ScheduledTime.DayOfWeek -eq [DayOfWeek]::Monday -and $ScheduledTime.Hour -eq 2) {
        $collectorArgs += @('--harvest')
    }
} else {
    $collectorArgs += @('--profile', 'hot')
}
$translationLimit = if ($RecoveryWatch) { '0' } else { '250' }
$collectorArgs += @('--budget', '4600', '--translate-limit', $translationLimit)
$collectorArgs += @('--regular-times', ($config.Times -join ','))
$historyTimes = @($config.Times | Where-Object { [int]$_.Split(':')[0] -ge 8 })
if ($historyTimes.Count) { $collectorArgs += @('--history-times', ($historyTimes -join ',')) }
if ($null -ne $config.MaxNewPerRound) { $collectorArgs += @('--max-new-per-round', [string]$config.MaxNewPerRound) }
if ($PlanOnly) {
    [PSCustomObject]@{Time=$ScheduledTime.ToString('HH:mm'); FullBatch=$fullBatch; HistoryBackfill=$true; Node=$nodePath; Arguments=$collectorArgs; TokenAvailable=[bool]$env:GITHUB_TOKEN} | ConvertTo-Json -Compress
    exit 0
}
if ($VerifyConnection) {
    # 只检查计划任务身份下的网络与凭据，不触发采集或修改数据。
    'const r=await fetch("https://api.github.com/rate_limit",{headers:{Accept:"application/vnd.github+json",...(process.env.GITHUB_TOKEN?{Authorization:"Bearer "+process.env.GITHUB_TOKEN}:{})},signal:AbortSignal.timeout(20000)});const p=await r.json();console.log(JSON.stringify({status:r.status,tokenAvailable:!!process.env.GITHUB_TOKEN,coreLimit:p.resources?.core?.limit}));if(!r.ok||!process.env.GITHUB_TOKEN)process.exitCode=1;' | & $nodePath --input-type=module
    exit $LASTEXITCODE
}
$logDirectory = Join-Path $projectRoot '.scratch/scheduled-sync'
New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
# 运行日志保留：每轮开始前清理超量/过期日志与过大的覆盖备份，失败不影响本轮采集。
$pruneScript = Join-Path $PSScriptRoot 'prune-run-logs.mjs'
if (Test-Path -LiteralPath $pruneScript) {
    try {
        $keepRuns = if ($null -ne $config.PruneKeepRuns) { [int]$config.PruneKeepRuns } else { 200 }
        $maxAgeDays = if ($null -ne $config.PruneMaxAgeDays) { [int]$config.PruneMaxAgeDays } else { 14 }
        $backupMaxMb = if ($null -ne $config.CoverageBackupMaxMb) { [int]$config.CoverageBackupMaxMb } else { 64 }
        $pruneSummary = & $nodePath $pruneScript --dir $logDirectory --keep-runs $keepRuns --max-age-days $maxAgeDays --coverage-backup-max-mb $backupMaxMb
        if ($pruneSummary) { Add-Content -LiteralPath (Join-Path $logDirectory 'prune-log.jsonl') -Value $pruneSummary -Encoding UTF8 }
    } catch {
        Add-Content -LiteralPath (Join-Path $logDirectory 'prune-error.log') -Value ('{0} prune failed: {1}' -f (Get-BeijingTime).ToString('o'), $_.Exception.Message) -Encoding UTF8
    }
}
# collection-status.mjs 以 +08:00 解析文件名，按采集器实际启动时刻匹配本轮日志。
$stamp = (Get-BeijingTime).ToString('yyyy-MM-dd-HHmmss', [cultureinfo]::InvariantCulture)
$prefix = if ($RecoveryWatch) { "$stamp-watch" } else { $stamp }
$outputLog = Join-Path $logDirectory "$prefix.log"
$errorLog = Join-Path $logDirectory "$prefix-error.log"
function Update-TaskRegistration {
    param([string]$Directory)
    $checkScript = Join-Path $PSScriptRoot 'check-sync-task.ps1'
    if (-not (Test-Path -LiteralPath $checkScript)) { return }
    try {
        $null = & $checkScript -WriteRegistration
    } catch {
        $message = '{0} task-registration refresh failed: {1}' -f (Get-BeijingTime).ToString('o'), $_.Exception.Message
        Add-Content -LiteralPath (Join-Path $Directory 'task-registration-error.log') -Value $message -Encoding UTF8
    }
}
function Test-WatchPublicationNeeded {
    # 守护可能与固定轮次同时启动，其他采集器还在写检查点时由持锁的那一轮负责发布。
    $data = Join-Path $projectRoot 'src/data'
    if (Test-Path -LiteralPath (Join-Path $data '.sync.lock')) { return $false }
    try {
        # generatedAt 是装配开始时间。只检查小索引、主文件头和时间戳，不加载整份目录和采集数据。
        $index = Get-Content -LiteralPath (Join-Path $data 'directory/index.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($index.schemaVersion -ne 1 -or -not $index.generatedAt -or $index.chunks -isnot [array]) { return $true }
        $published = ([datetimeoffset]$index.generatedAt).UtcDateTime
        if ((Get-BeijingTime).UtcDateTime -gt $published.AddHours(6)) { return $true }
        foreach ($name in @('github-snapshot.json', 'star-history.json', 'star-activity.json')) {
            $source = Get-Item -LiteralPath (Join-Path $data $name)
            if ($source.LastWriteTimeUtc -ge $published.AddMilliseconds(1)) { return $true }
        }
        # 上次可能在替换部分文件后失败，不能只看本轮请求数或单个文件的修改时间。
        $failure = Get-Item -LiteralPath (Join-Path $logDirectory 'precompute-error.log') -ErrorAction SilentlyContinue
        if ($failure -and $failure.LastWriteTimeUtc -gt $published) { return $true }
        foreach ($name in @('precomputed.json', 'directory.json')) {
            $header = (Get-Content -LiteralPath (Join-Path $data $name) -TotalCount 4 -Encoding UTF8) -join ' '
            if ($header -notmatch '"schemaVersion"\s*:\s*1\s*[,}]' -or $header -notmatch '"generatedAt"\s*:\s*"([^"]+)"' -or
                ([datetimeoffset]$Matches[1]).UtcDateTime -ne $published) { return $true }
        }
        foreach ($chunk in $index.chunks) {
            if ($chunk.path -notmatch '^chunk-\d+\.json$') { return $true }
            $file = Get-Item -LiteralPath (Join-Path $data "directory/$($chunk.path)")
            if (-not $file.Length -or $file.LastWriteTimeUtc -lt $published.AddMilliseconds(-1)) { return $true }
        }
        return $false
    } catch {
        # 文件缺失或版本无法确认，交给原有预计算流程修复并记录失败。
        return $true
    }
}
function Invoke-ReadmeCategoryBackfill {
    param([int]$CollectorExitCode)
    if ($CollectorExitCode -notin @(0, 2)) { return }
    $categoryScript = Join-Path $PSScriptRoot 'backfill-readme-categories.mjs'
    $categoryOutput = Join-Path $logDirectory "$prefix-readme-categories.log"
    $categoryError = Join-Path $logDirectory "$prefix-readme-categories-error.log"
    try {
        if (-not (Test-Path -LiteralPath $categoryScript -PathType Leaf)) { return }
        # 只认本轮采集器的末条完成事件。守护轮询、忙锁、间隔保护和额度阻塞都可能以 0 退出。
        $line = Get-Content -LiteralPath $outputLog -Encoding UTF8 -Tail 1
        if (-not $line -or -not $line.StartsWith('{')) { return }
        $completion = ConvertFrom-Json -InputObject $line
        if ($completion.stage -ne 'complete' -or $completion.status -notin @('complete', 'partial') -or [long]$completion.requests -le 0) { return }
        # 末轮有进度但覆盖未齐也会退出 2，须区分同样返回 2 的限流和执行失败。
        if ($CollectorExitCode -eq 2 -and ($completion.status -ne 'partial' -or $completion.exitCode -ne 2 -or $completion.rateLimited -ne $false)) { return }

        $worker = Start-Process -FilePath $nodePath -ArgumentList ('"{0}"' -f $categoryScript) -WorkingDirectory $projectRoot -WindowStyle Hidden -RedirectStandardOutput $categoryOutput -RedirectStandardError $categoryError -PassThru
        $null = $worker.Handle
        $worker.WaitForExit()
        $worker.Refresh()
        if ($null -eq $worker.ExitCode -or $worker.ExitCode -ne 0) {
            Add-Content -LiteralPath $categoryError -Value ('{0} category backfill exited with code {1}' -f (Get-BeijingTime).ToString('o'), $worker.ExitCode) -Encoding UTF8 -ErrorAction SilentlyContinue
        }
    } catch {
        # 解析日志或补齐失败不改变采集退出码，也不阻断本轮发布。
        Add-Content -LiteralPath $categoryError -Value ('{0} category backfill failed: {1}' -f (Get-BeijingTime).ToString('o'), $_.Exception.GetType().Name) -Encoding UTF8 -ErrorAction SilentlyContinue
    }
}
$quotedArgs = @('"' + $collectorArgs[0] + '"') + $collectorArgs[1..($collectorArgs.Length - 1)]
$child = Start-Process -FilePath $nodePath -ArgumentList $quotedArgs -WorkingDirectory $projectRoot -WindowStyle Hidden -RedirectStandardOutput $outputLog -RedirectStandardError $errorLog -PassThru
try {
    $null = $child.Handle
    $child.WaitForExit()
    $child.Refresh()
    if ($null -eq $child.ExitCode) { throw '无法读取采集器退出状态' }
    $exitCode = $child.ExitCode
    Update-TaskRegistration -Directory $logDirectory
    Invoke-ReadmeCategoryBackfill -CollectorExitCode $exitCode
    # 采集结束后重建首屏预计算；失败只记日志，不影响采集结果。
    $precomputeScript = Join-Path $PSScriptRoot 'precompute.mjs'
    if ((Test-Path -LiteralPath $precomputeScript) -and (-not $RecoveryWatch -or (Test-WatchPublicationNeeded))) {
        try {
            # 常规采集和历史补齐都会发布 JSON。只读取本轮产物，避免旧的 SQLite 工作副本覆盖榜单。
            & $nodePath $precomputeScript --source json | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "precompute exited with code $LASTEXITCODE" }
        } catch {
            Add-Content -LiteralPath (Join-Path $logDirectory 'precompute-error.log') -Value ('{0} precompute failed: {1}' -f (Get-BeijingTime).ToString('o'), $_.Exception.Message) -Encoding UTF8
        }
    }
    # 采集结束后刷新运行状态（供页面/运维读取）；失败只记日志。
    $statusScript = Join-Path $PSScriptRoot 'status.mjs'
    if (Test-Path -LiteralPath $statusScript) {
        try { & $nodePath $statusScript --root $projectRoot --write | Out-Null }
        catch { Add-Content -LiteralPath (Join-Path $logDirectory 'status-error.log') -Value ('{0} status failed: {1}' -f (Get-BeijingTime).ToString('o'), $_.Exception.Message) -Encoding UTF8 }
    }
    exit $exitCode
} finally {
    if (-not $child.HasExited) { Stop-Process -Id $child.Id }
}
