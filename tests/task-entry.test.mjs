import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function taskFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pulse-task-entry-'));
  t.after(() => { assert.equal(dirname(resolve(root)), resolve(tmpdir())); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, 'scripts/scheduled-sync.ps1'), readFileSync(new URL('../scripts/scheduled-sync.ps1', import.meta.url)));
  writeFileSync(join(root, 'scripts/sync-task-config.psd1'), readFileSync(new URL('../scripts/sync-task-config.psd1', import.meta.url)));
  writeFileSync(join(root, 'scripts/sync-scheduled.mjs'), "import fs from 'node:fs'; fs.writeFileSync('invoked','yes');");
  writeFileSync(join(root, 'scripts/precompute.mjs'), "import fs from 'node:fs'; fs.writeFileSync('precompute-args',JSON.stringify(process.argv.slice(2)));");
  writeFileSync(join(root, 'scripts/check-sync-task.ps1'), "param([switch]$WriteRegistration)\nif ($WriteRegistration) { Set-Content -LiteralPath (Join-Path (Split-Path -Parent $PSScriptRoot) 'registration-refreshed') -Value 'yes' }");
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // 凭据验证入口也只使用本地模拟响应，绝不连接 GitHub。
  const mockFetch = join(root, 'mock-fetch.mjs');
  writeFileSync(mockFetch, 'globalThis.fetch = async () => Response.json({ resources: { core: { limit: 1234 } } });');
  const run = (args, fixture = {}) => spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, fixture.utc ? 'clock.ps1' : 'scripts/scheduled-sync.ps1'), ...args],
    { cwd: root, encoding: 'utf8', windowsHide: true, env: {
      ...process.env, GITHUB_TOKEN: 'test-only-token',
      NODE_OPTIONS: '--import=' + pathToFileURL(mockFetch).href, TASK_FIXTURE: JSON.stringify(fixture),
      // 从 PowerShell 7 终端运行测试时，继承的 PSModulePath 会让 Windows PowerShell 5.1 找不到内置模块。
      PSModulePath: [join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
        join(process.env.ProgramFiles || 'C:\\Program Files', 'WindowsPowerShell', 'Modules')].join(';'),
    } });
  return { root, run };
}

test('主机为 UTC 时按北京时间选择周一打捞和维护轮，日志同样按北京时间命名', { skip: process.platform !== 'win32' }, t => {
  const { root, run } = taskFixture(t);
  // 用 UTC 时钟模拟跨日，保留被测脚本的默认参数绑定，不改变宿主机时区。
  writeFileSync(join(root, 'clock.ps1'), `
    param([switch]$PlanOnly, [string]$ScheduleRevision, [string]$ScheduledTime, [switch]$RecoveryWatch)
    function Get-Date { ([datetimeoffset]::Parse(($env:TASK_FIXTURE | ConvertFrom-Json).utc)).UtcDateTime }
    & (Join-Path $PSScriptRoot 'scripts/scheduled-sync.ps1') @PSBoundParameters
    exit $LASTEXITCODE
  `);
  const sunday = { utc: '2026-11-08T18:15:07Z' };
  const plan = (clock, ...args) => {
    const result = run(['-PlanOnly', ...args], clock);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const monday = plan(sunday);
  assert.equal(monday.Time, '02:15');
  assert.equal(monday.FullBatch, true);
  assert.ok(monday.Arguments.includes('--harvest'));
  const morning = plan({ utc: '2026-11-09T00:05:00Z' });
  assert.equal(morning.Time, '08:05');
  assert.ok(morning.Arguments.includes('hot'));
  assert.ok(!morning.Arguments.includes('--harvest'));
  const explicit = plan(sunday, '-ScheduledTime', '2026-11-10T02:15:00');
  assert.equal(explicit.Time, '02:15');
  assert.ok(!explicit.Arguments.includes('--harvest'));
  const result = run(['-ScheduleRevision', 'v2', '-RecoveryWatch'], sunday);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(existsSync(join(root, '.scratch/scheduled-sync/2026-11-09-021507-watch.log')));
});

test('旧任务定义不能发起采集，新版标识可正常进入采集器', { skip: process.platform !== 'win32' }, t => {
  const { root, run } = taskFixture(t);
  const old = run([]);
  assert.equal(old.status, 0, old.stdout + old.stderr);
  assert.equal(existsSync(join(root, 'invoked')), false, '旧缓存XML不能绕过新版任务发起采集');
  assert.match(old.stdout, /retired-task-definition/);
  const current = run(['-ScheduleRevision', 'v2']);
  assert.equal(current.status, 0, current.stdout + current.stderr);
  assert.equal(existsSync(join(root, 'invoked')), true);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'precompute-args'), 'utf8')), ['--source', 'json']);
  assert.equal(readFileSync(join(root, 'registration-refreshed'), 'utf8').trim(), 'yes');
});

test('巡检保留当前目录版本，源数据变更、失败、缺块、版本不一致或过期时自动补发', { skip: process.platform !== 'win32' }, t => {
  const { root, run } = taskFixture(t);
  const data = join(root, 'src/data');
  const trace = join(root, 'trace');
  const logs = join(root, '.scratch/scheduled-sync');
  const write = (name, value) => writeFileSync(join(data, name), JSON.stringify(value));
  mkdirSync(join(data, 'directory'), { recursive: true });
  const old = new Date(Date.now() - 8 * 3600000);
  for (const file of ['github-snapshot.json', 'star-history.json', 'star-activity.json']) {
    write(file, {});
    utimesSync(join(data, file), old, old);
  }
  const publish = (age = 60000) => {
    const version = { schemaVersion: 1, generatedAt: new Date(Date.now() - age).toISOString(), windowEnd: null };
    write('precomputed.json', version);
    write('directory.json', version);
    write('directory/index.json', { ...version, total: 1, chunks: [{ path: 'chunk-000.json', count: 1 }] });
    write('directory/chunk-000.json', [{}]);
  };
  publish();
  writeFileSync(join(root, 'scripts/sync-scheduled.mjs'), `
    import { writeFileSync } from 'node:fs';
    const { change, message } = JSON.parse(process.env.TASK_FIXTURE);
    if (change) writeFileSync('src/data/star-activity.json', '{"updated":true}');
    console.log(message ?? JSON.stringify(change ? { stage: 'complete', status: 'partial', requests: 1 } : { stage: 'coverage-watch' }));
  `);
  writeFileSync(join(root, 'scripts/precompute.mjs'), `
    import { appendFileSync } from 'node:fs';
    appendFileSync('trace', 'publish ');
    if (JSON.parse(process.env.TASK_FIXTURE).fail) process.exitCode = 3;
  `);
  writeFileSync(join(root, 'scripts/status.mjs'), "import { appendFileSync } from 'node:fs'; appendFileSync('trace', 'status');");
  const check = (shouldPublish, fixture = {}) => {
    writeFileSync(trace, '');
    const result = run(['-ScheduleRevision', 'v2', '-RecoveryWatch'], fixture);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readFileSync(trace, 'utf8'), shouldPublish ? 'publish status' : 'status', JSON.stringify(fixture));
    assert.ok(existsSync(join(root, 'registration-refreshed')));
  };
  check(false);
  check(false, { message: JSON.stringify({ stage: 'complete', status: 'skipped', skipped: 'minimum-interval', requests: 0 }) });
  write('.sync.lock', { pid: process.pid });
  rmSync(join(data, 'directory/chunk-000.json'));
  check(false, { message: '已有采集器运行，本次自动同步跳过。' });
  rmSync(join(data, '.sync.lock'));
  check(true);
  publish();
  write('directory.json', { schemaVersion: 1, generatedAt: old.toISOString() });
  check(true);
  publish(7 * 3600000);
  check(true);
  publish();
  check(true, { change: true, fail: true });
  assert.match(readFileSync(join(logs, 'precompute-error.log'), 'utf8'), /exited with code 3/);
  // 即使失败前已覆盖主文件、源文件也没有再变，下一次空轮仍会补发。
  utimesSync(join(data, 'star-activity.json'), old, old);
  check(true);
  publish(500);
  check(false);
});

test('有效采集和末轮覆盖未齐的补采在预计算前补齐分类，补齐失败独立记录并保留采集退出码', { skip: process.platform !== 'win32' }, t => {
  const { root, run } = taskFixture(t);
  const entry = ['-ScheduleRevision', 'v2'];
  const trace = join(root, 'trace');
  const logs = join(root, '.scratch/scheduled-sync');
  const stub = (name, source) => writeFileSync(join(root, 'scripts', name), `
    import { appendFileSync } from 'node:fs';
    const fixture = JSON.parse(process.env.TASK_FIXTURE);
    const log = item => appendFileSync('trace', item + '\\n');
    ${source}
  `);
  stub('sync-scheduled.mjs', `
    const watch = process.argv.includes('--watch');
    log(watch ? 'recovery' : 'regular');
    console.log(JSON.stringify({ stage: 'capacity-preflight' }));
    console.log(fixture.message ?? JSON.stringify({
      stage: 'complete', status: 'complete', profile: watch ? 'recovery' : 'hot', requests: 2,
      exitCode: fixture.exitCode ?? 0, rateLimited: false, ...fixture.event,
    }));
    process.exitCode = fixture.exitCode ?? 0;
  `);
  stub('backfill-readme-categories.mjs', `
    log('categories ' + JSON.stringify(process.argv.slice(2)));
    console.log('category output');
    if (fixture.fail) { console.error('category failure'); process.exitCode = 9; }
  `);
  stub('precompute.mjs', "log('precomputed');");
  const check = (args, fixture, expected) => {
    writeFileSync(trace, '');
    const result = run(args, fixture);
    assert.equal(result.status, fixture.exitCode ?? 0, result.stdout + result.stderr);
    assert.deepEqual(readFileSync(trace, 'utf8').split('\n').filter(Boolean), expected, JSON.stringify({ args, fixture }));
    return result;
  };
  check([], {}, []);
  check([...entry, '-PlanOnly'], {}, []);
  assert.match(check([...entry, '-VerifyConnection'], {}, []).stdout, /1234/);
  check(entry, {}, ['regular', 'categories []', 'precomputed']);
  check([...entry, '-RecoveryWatch'], { event: { status: 'partial' }, fail: true }, ['recovery', 'categories []', 'precomputed']);
  const readLog = suffix => readFileSync(join(logs, readdirSync(logs).find(name => name.endsWith(suffix))), 'utf8');
  assert.match(readLog('-watch-readme-categories.log'), /category output/);
  assert.match(readLog('-watch-readme-categories-error.log'), /category failure/);
  assert.match(readLog('-watch-readme-categories-error.log'), /exited with code 9/);
  assert.doesNotMatch(readLog('-watch.log'), /category output/);
  assert.doesNotMatch(readLog('-watch-error.log'), /category failure/);
  check([...entry, '-RecoveryWatch'], {
    exitCode: 2, event: { status: 'partial', finalHistoryRound: true, coverageComplete: false, requests: 4600 },
  }, ['recovery', 'categories []', 'precomputed']);
  check([...entry, '-RecoveryWatch'], { event: { stage: 'coverage-watch' } }, ['recovery', 'precomputed']);
  for (const fixture of [
    { message: 'collector busy' }, { message: '{malformed' },
    { event: { status: 'skipped', requests: 0 } }, { event: { requests: 0 } },
    { event: { status: 'blocked' } }, { exitCode: 1, event: { status: 'failed' } },
    { exitCode: 2, event: { status: 'blocked', rateLimited: true } }, { exitCode: 2, event: { status: 'failed' } },
    { exitCode: 2, event: { status: 'partial', rateLimited: true } }, { exitCode: 2, event: { status: 'partial', exitCode: 0 } },
  ]) check(entry, fixture, ['regular', 'precomputed']);
});
