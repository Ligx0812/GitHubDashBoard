import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, utimesSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pruneRunLogs, RUN_LOG } from '../scripts/prune-run-logs.mjs';

test('分类补齐随采集日志清理，保留非采集文件', () => {
  assert.ok(RUN_LOG.test('2026-12-27-123456-watch-readme-categories-error.log'));
  assert.ok(RUN_LOG.test('2026-12-27-123456-readme-categories.log'));
  assert.ok(!RUN_LOG.test('readme-categories.log'));
});

const DAY_MS = 86_400_000;

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'pulse-prune-logs-'));
  t.after(() => { assert.equal(dirname(resolve(root)), resolve(tmpdir())); rmSync(root, { recursive: true, force: true }); });
  return root;
}

function runLogName(minutesAgo) {
  const stamp = new Date(Date.now() - minutesAgo * 60_000);
  const pad = value => String(value).padStart(2, '0');
  return `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}.log`;
}

function writeRunLog(directory, name, { ageDays = 0, bytes = 16, at = null } = {}) {
  const path = join(directory, name);
  writeFileSync(path, 'x'.repeat(bytes));
  const stamp = at || new Date(Date.now() - ageDays * DAY_MS);
  utimesSync(path, stamp, stamp);
  return path;
}

test('保留最近 N 轮运行日志，删除更早的，且不碰非日志文件', async t => {
  const root = workspace(t);
  const directory = join(root, 'logs');
  mkdirSync(directory);
  const names = [];
  for (let minutes = 0; minutes < 230; minutes += 1) {
    const name = runLogName(minutes);
    names.push(name);
    writeRunLog(directory, name, { at: new Date(Date.now() - minutes * 60_000) });
  }
  for (const extra of ['coverage.jsonl', 'latest-status.json', 'task-definition.xml', '2026-11-16-restoration.log']) writeFileSync(join(directory, extra), 'kept');

  const summary = await pruneRunLogs(directory, { keepRuns: 200, maxAgeDays: 0, coverageBackupMaxMb: 64 });
  assert.equal(summary.scanned, 230);
  assert.equal(summary.deleted, 30);
  assert.equal(summary.kept, 200);
  const left = new Set(readdirSync(directory));
  assert.equal([...left].filter(name => /^\d{4}-\d{2}-\d{2}-\d{6}\.log$/.test(name)).length, 200);
  for (const extra of ['coverage.jsonl', 'latest-status.json', 'task-definition.xml', '2026-11-16-restoration.log']) assert.ok(left.has(extra), extra);
  assert.ok(!left.has(names[229]), '最旧的一轮应被删除');
});

test('按天数删除过期运行日志，即使数量未超上限', async t => {
  const root = workspace(t);
  const directory = join(root, 'logs');
  mkdirSync(directory);
  writeRunLog(directory, '2026-12-10-080000.log', { ageDays: 0 });
  writeRunLog(directory, '2026-12-10-080000-error.log', { ageDays: 0 });
  writeRunLog(directory, '2026-11-01-080000.log', { ageDays: 20 });
  writeRunLog(directory, '2026-11-02-091000-watch.log', { ageDays: 20 });

  const summary = await pruneRunLogs(directory, { keepRuns: 200, maxAgeDays: 14, coverageBackupMaxMb: 64 });
  assert.equal(summary.deleted, 2);
  assert.deepEqual(readdirSync(directory).sort(), ['2026-12-10-080000-error.log', '2026-12-10-080000.log']);
});

test('覆盖日志备份超过上限时删除，未超过时保留', async t => {
  const root = workspace(t);
  const directory = join(root, 'logs');
  mkdirSync(directory);
  writeFileSync(join(directory, 'coverage.jsonl.prev'), 'y'.repeat(2 * 1024 * 1024));

  const kept = await pruneRunLogs(directory, { coverageBackupMaxMb: 4 });
  assert.equal(kept.coverageBackupDeleted, null);
  assert.ok(readdirSync(directory).includes('coverage.jsonl.prev'));

  const removed = await pruneRunLogs(directory, { coverageBackupMaxMb: 1 });
  assert.ok(removed.coverageBackupDeleted);
  assert.equal(removed.coverageBackupDeleted.bytes, 2 * 1024 * 1024);
  assert.ok(!readdirSync(directory).includes('coverage.jsonl.prev'));
});

test('dry-run 只统计不删除', async t => {
  const root = workspace(t);
  const directory = join(root, 'logs');
  mkdirSync(directory);
  for (let minutes = 0; minutes < 5; minutes += 1) writeRunLog(directory, runLogName(minutes), { at: new Date(Date.now() - minutes * 60_000) });
  const before = readdirSync(directory).sort();
  const summary = await pruneRunLogs(directory, { keepRuns: 2, maxAgeDays: 0, dryRun: true });
  assert.equal(summary.deleted, 3);
  assert.equal(summary.dryRun, true);
  assert.deepEqual(readdirSync(directory).sort(), before);
});

test('目录不存在时返回全零而不报错', async t => {
  const root = workspace(t);
  const summary = await pruneRunLogs(join(root, 'missing'), {});
  assert.equal(summary.scanned, 0);
  assert.equal(summary.deleted, 0);
  assert.equal(summary.freedBytes, 0);
});
