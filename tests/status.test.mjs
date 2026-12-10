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
