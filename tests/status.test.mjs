import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buildStatus, writeStatus } from '../scripts/status.mjs';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'pulse-status-'));
  mkdirSync(join(root, 'src/data'), { recursive: true });
  t.after(() => { assert.equal(dirname(resolve(root)), resolve(tmpdir())); rmSync(root, { recursive: true, force: true }); });
  return root;
}

function seed(root, { stale = false } = {}) {
  const at = stale ? NOW - 7 * 3_600_000 : NOW - 60_000;
  writeFileSync(join(root, 'src/data/github-snapshot.json'), JSON.stringify({ fetchedAt: iso(at), coverage: { available: 2 }, projects: [
    { fullName: 'a/b', availability: 'available' }, { fullName: 'c/d', availability: 'unavailable' }] }));
  for (const file of ['precomputed.json', 'directory.json']) {
    writeFileSync(join(root, 'src/data', file), JSON.stringify({ schemaVersion: 1, generatedAt: iso(at), windowEnd: iso(NOW - 3_600_000), projects: [] }));
  }
}

function recordCoverage(root, completion) {
  const path = join(root, '.scratch/scheduled-sync');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'latest-status.json'), JSON.stringify({ status: 'partial', completion }));
}

function setWindow(root, file, windowEnd) {
  writeFileSync(join(root, 'src/data', file + '.json'), JSON.stringify({ generatedAt: iso(NOW - 60_000), windowEnd }));
}

test('协调器已取得当期飙升榜数据，刚生成的预计算与目录仍缺少日界时不应健康', async t => {
  const root = workspace(t);
  seed(root);
  const cutoff = '2026-12-10T00:00:00Z';
  recordCoverage(root, { cutoff, boards: [{ id: 'surgeWeek', eligible: 4065, windowEnd: cutoff }] });
  setWindow(root, 'precomputed', null);
  setWindow(root, 'directory', null);
  const status = await buildStatus({ root, now: NOW });
  assert.equal(status.healthy, false);
  assert.deepEqual(status.reasons, ['missing-precomputed-window', 'missing-directory-window']);
});

test('分别检测两个文件的日界滞后，等价时刻或更近的窗口通过', async t => {
  const root = workspace(t);
  seed(root);
  const cutoff = '2026-12-10T00:00:00Z';
  recordCoverage(root, { cutoff, boards: [
    { id: 'surgeWeek', eligible: 0, windowEnd: cutoff },
    { id: 'surgeMonth', eligible: 1, windowEnd: '2026-12-10T08:00:00+08:00' },
  ] });
  for (const file of ['directory', 'precomputed']) {
    setWindow(root, file, '2026-12-09T00:00:00Z');
    const status = await buildStatus({ root, now: NOW });
    assert.deepEqual(status.reasons, ['lagging-' + file + '-window']);
    setWindow(root, file, iso(Date.parse(cutoff)));
  }
  assert.equal((await buildStatus({ root, now: NOW })).healthy, true);
});

test('没有当期同一日界的有效飙升榜记录时允许空窗口', async t => {
  const root = workspace(t);
  seed(root);
  setWindow(root, 'precomputed', null);
  setWindow(root, 'directory', null);
  const cutoff = '2026-12-10T00:00:00Z';
  const board = { id: 'surgeWeek', eligible: 1, windowEnd: cutoff };
  for (const completion of [
    null,
    { cutoff, boards: [] },
    { cutoff, boards: [{ ...board, eligible: 0 }, { ...board, id: 'weekly' }] },
    { cutoff, boards: [{ ...board, windowEnd: '2026-12-09T00:00:00Z' }] },
    { cutoff, staleWindow: true, boards: [board] },
    ...[iso(NOW - 86400000), iso(NOW + 1), 'invalid'].map(end => ({ cutoff: end, boards: [{ ...board, windowEnd: end }] })),
  ]) {
    recordCoverage(root, completion);
    assert.deepEqual((await buildStatus({ root, now: NOW })).reasons, [], JSON.stringify(completion));
  }
});

test('健康状态：数据、预计算与目录都新鲜', async t => {
  const root = workspace(t);
  seed(root);
  const status = await buildStatus({ root, now: NOW });
  assert.equal(status.healthy, true);
  assert.deepEqual(status.reasons, []);
  assert.equal(status.data.projects, 2);
  assert.equal(status.data.available, 1);
  assert.ok(status.precomputed.bytes > 0);
  assert.ok(status.precomputed.directoryBytes > 0);
});

test('过期或缺失时给出原因', async t => {
  const root = workspace(t);
  seed(root, { stale: true });
  let status = await buildStatus({ root, now: NOW });
  assert.equal(status.healthy, false);
  assert.deepEqual(status.reasons, ['stale-precomputed', 'stale-directory']);
  rmSync(join(root, 'src/data/github-snapshot.json'));
  status = await buildStatus({ root, now: NOW });
  assert.ok(status.reasons.includes('missing-snapshot'));
});

test('writeStatus 写入 status.json 且内容可回读', async t => {
  const root = workspace(t);
  seed(root);
  const result = await writeStatus({ root, now: NOW });
  assert.equal(result.path, join(root, 'src/data/status.json'));
  const saved = JSON.parse(readFileSync(result.path, 'utf8'));
  assert.equal(saved.schemaVersion, 1);
  assert.equal(saved.healthy, true);
});
