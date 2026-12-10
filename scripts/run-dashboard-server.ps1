param(
    [string]$ListenAddress = '0.0.0.0',
    [int]$Port = 80
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$nodePath = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path -LiteralPath $nodePath)) {
    $nodePath = (Get-Command node -ErrorAction Stop).Source
}
$logDirectory = Join-Path $projectRoot '.scratch'
New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
$logPath = Join-Path $logDirectory 'dashboard-service.log'
# 服务日志只追加，超过 5 MB 时滚动成一份 .1 备份，避免长期运行无限增长。
$maxLogBytes = 5MB
$env:HOST = $ListenAddress
$env:PORT = [string]$Port
Set-Location -LiteralPath $projectRoot

while ($true) {
    try {
        if ((Test-Path -LiteralPath $logPath) -and (Get-Item -LiteralPath $logPath -ErrorAction Stop).Length -gt $maxLogBytes) {
            Move-Item -LiteralPath $logPath -Destination "$logPath.1" -Force
        }
    } catch { }
    $stamp = (Get-Date).ToString('o')
    Add-Content -LiteralPath $logPath -Value "$stamp starting dashboard on ${ListenAddress}:$Port" -Encoding UTF8

    $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($listener) {
        Add-Content -LiteralPath $logPath -Value "$stamp port $Port is already in use; retrying in 10s" -Encoding UTF8
        Start-Sleep -Seconds 10
        continue
    }

    try {
        & $nodePath 'scripts/serve.mjs' 2>&1 | Tee-Object -FilePath $logPath -Append
        $exitCode = $LASTEXITCODE
    } catch {
        $exitCode = 1
        Add-Content -LiteralPath $logPath -Value "$stamp server error: $($_.Exception.Message)" -Encoding UTF8
    }
    $stamp = (Get-Date).ToString('o')
    Add-Content -LiteralPath $logPath -Value "$stamp dashboard exited with code $exitCode; restarting in 5s" -Encoding UTF8
    Start-Sleep -Seconds 5
}
