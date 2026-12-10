import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

test('旧任务定义不能发起采集，新版标识可正常进入采集器', { skip: process.platform !== 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-task-entry-'));
  t.after(() => { assert.equal(dirname(resolve(root)), resolve(tmpdir())); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, 'scripts/scheduled-sync.ps1'), readFileSync(new URL('../scripts/scheduled-sync.ps1', import.meta.url)));
  writeFileSync(join(root, 'scripts/sync-task-config.psd1'), readFileSync(new URL('../scripts/sync-task-config.psd1', import.meta.url)));
  writeFileSync(join(root, 'scripts/sync-scheduled.mjs'), "import fs from 'node:fs'; fs.writeFileSync('invoked','yes');");
  writeFileSync(join(root, 'scripts/check-sync-task.ps1'), "param([switch]$WriteRegistration)\nif ($WriteRegistration) { Set-Content -LiteralPath (Join-Path (Split-Path -Parent $PSScriptRoot) 'registration-refreshed') -Value 'yes' }");
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const run = args => spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts/scheduled-sync.ps1'), ...args],
    { cwd: root, encoding: 'utf8', windowsHide: true, env: {
      ...process.env, GITHUB_TOKEN: 'test-only-token',
      // 从 PowerShell 7 终端运行测试时，继承的 PSModulePath 会让 Windows PowerShell 5.1 找不到内置模块。
      PSModulePath: [join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
        join(process.env.ProgramFiles || 'C:\\Program Files', 'WindowsPowerShell', 'Modules')].join(';'),
    } });
  const old = run([]);
  assert.equal(old.status, 0, old.stdout + old.stderr);
  assert.equal(existsSync(join(root, 'invoked')), false, '旧缓存XML不能绕过新版任务发起采集');
  assert.match(old.stdout, /retired-task-definition/);
  const current = run(['-ScheduleRevision', 'v2']);
  assert.equal(current.status, 0, current.stdout + current.stderr);
  assert.equal(existsSync(join(root, 'invoked')), true);
  assert.equal(readFileSync(join(root, 'registration-refreshed'), 'utf8').trim(), 'yes');
});
