import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { REGULAR_TIMES } from '../scripts/recovery-policy.mjs';

const expected = ['00:05', '01:10', '02:15', '03:20', '05:30', '08:05', '09:10', '10:15', '11:20', '12:25', '13:30', '14:35', '15:40'];
const files = ['sync-task-config.psd1', 'install-sync-task.ps1', 'check-sync-task.ps1'];

test('北京时间固定五轮采集和八轮历史维护，Windows PowerShell 中文脚本保留 UTF-8 BOM', () => {
  assert.deepEqual(REGULAR_TIMES, expected);
  for (const file of files) {
    const text = readFileSync(new URL('../scripts/' + file, import.meta.url), 'utf8');
    assert.equal(text[0], '\uFEFF', file);
    if (file.endsWith('.psd1')) assert.deepEqual(text.match(/\d\d:\d\d/g), expected);
  }
});

test('用模拟任务 XML 校验实际时刻、注册快照和守护，不访问本机计划任务', { skip: process.platform !== 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-task-check-'));
  t.after(() => { assert.equal(dirname(resolve(root)), resolve(tmpdir())); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(root, 'scripts'));
  for (const file of files) copyFileSync(new URL('../scripts/' + file, import.meta.url), join(root, 'scripts', file));
  const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  const fixture = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$scriptRoot = Join-Path $PSScriptRoot 'scripts'
$null = [scriptblock]::Create((Get-Content -Raw (Join-Path $scriptRoot 'install-sync-task.ps1')))
$config = Import-PowerShellDataFile (Join-Path $scriptRoot 'sync-task-config.psd1')
$check = Join-Path $scriptRoot 'check-sync-task.ps1'
function Get-ScheduledTask($TaskName, $TaskPath) {
  [pscustomobject]@{ TaskName=$TaskName; TaskPath=$TaskPath; State='Ready'; Principal=@{LogonType='S4U'} }
}
function Get-ScheduledTaskInfo($InputObject) {
  [pscustomobject]@{LastRunTime=(Get-Date); NextRunTime=(Get-Date); LastTaskResult=0}
}
function Export-ScheduledTask($InputObject) {
  $watch = $InputObject.TaskName -eq $config.RecoveryName
  $argsText = '-File &quot;' + (Join-Path $scriptRoot 'scheduled-sync.ps1') + '&quot; -ScheduleRevision v2'
  if ($watch) { $argsText += ' -RecoveryWatch' }
  $times = if ($watch) { '00:00' } else { $mainTimes }
  $repeat = if ($watch) { '<Repetition><Interval>PT' + $interval + 'M</Interval><Duration>P1D</Duration></Repetition>' }
  $xml = foreach ($time in $times) {
    "<CalendarTrigger><StartBoundary>2026-12-10T$($time):00+08:00</StartBoundary><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>$repeat</CalendarTrigger>"
  }
  @"
<Task>
  <Triggers>$($xml -join '')</Triggers>
  <Settings>
    <Enabled>true</Enabled><StartWhenAvailable>true</StartWhenAvailable>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><ExecutionTimeLimit>PT55M</ExecutionTimeLimit>
  </Settings>
  <Actions><Exec><Arguments>$argsText</Arguments><WorkingDirectory>$PSScriptRoot</WorkingDirectory></Exec></Actions>
</Task>
"@
}
function Assert-Rejected { try { $null = & $check } catch { return }; throw "unexpected acceptance" }
$interval = 15
$mainTimes = $config.Times[0..7]
Assert-Rejected
$mainTimes = $config.Times.Clone()
$mainTimes[-1] = '15:41'
Assert-Rejected
$mainTimes = $config.Times
$interval = 30
Assert-Rejected
$interval = 15
$null = & $check -WriteRegistration
`;
  writeFileSync(join(root, 'fixture.ps1'), fixture);
  const result = spawnSync(join(ps, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'fixture.ps1')], {
    cwd: root, windowsHide: true, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, PSModulePath: join(ps, 'Modules') },
  });
  assert.equal(result.status, 0, result.stderr);
  const registration = JSON.parse(readFileSync(join(root, '.scratch/scheduled-sync/task-registration.json'), 'utf8'));
  assert.deepEqual(registration.Times, expected);
  assert.equal(registration.MinimumGapMinutes, 65);
  assert.equal(registration.Watchdog.IntervalMinutes, 15);
});
