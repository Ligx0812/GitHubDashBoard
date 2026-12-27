import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REAL_DATASET_MIN_BYTES, SNAPSHOT_FILE, writeCiFixtures } from '../scripts/ci-fixtures.mjs';

const CLI = fileURLToPath(new URL('../scripts/ci-fixtures.mjs', import.meta.url));
const DAY = 86400000;
const NOW = Date.parse('2026-10-11T12:00:00Z');
const DATA_FILES = ['github-snapshot.json', 'star-history.json', 'star-activity.json', 'precomputed.json', 'directory.json', 'directory/index.json', 'directory/chunk-000.json'];
const dataPath = (root, name) => join(root, 'src/data', name);
const readJson = (root, name) => JSON.parse(readFileSync(dataPath(root, name), 'utf8'));

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'pulse-ci-fixtures-'));
  mkdirSync(join(root, 'src/data'), { recursive: true });
  t.after(() => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('CI fixture 生成确定性数据集并构建非空的预计算与目录', async t => {
  const root = tempRoot(t);
  const summary = await writeCiFixtures({ root, now: NOW });
  assert.equal(summary.ok, true);
  assert.equal(summary.fixtureProjects, 8);
  assert.equal(summary.projects, 8);
  assert.equal(summary.directoryChunks, 1);
  assert.deepEqual(summary.files, DATA_FILES);
  assert.equal(summary.source, 'json');
  assert.equal(summary.overwritten, false);
  for (const name of DATA_FILES) {
    assert.ok(existsSync(dataPath(root, name)), name);
    assert.ok(statSync(dataPath(root, name)).size > 0, name);
    assert.ok(summary.paths.includes(dataPath(root, name)), name);
  }

  const snapshot = readJson(root, 'github-snapshot.json');
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.projects.length, 8);
  for (const project of snapshot.projects) {
    assert.equal(project.provenance, 'ci-fixture');
    assert.equal(project.contributors, null);
  }
  assert.ok(snapshot.projects.every(project => project.availability === 'available'));
  assert.ok(snapshot.projects.every(project => project.createdAt && project.pushedAt && project.fetchedAt));
  const history = readJson(root, 'star-history.json');
  assert.equal(Object.keys(history).length, 8);
  const activity = readJson(root, 'star-activity.json');
  assert.equal(activity.schemaVersion, 1);
  assert.equal(Object.keys(activity.repositories).length, 8);
  for (const record of Object.values(activity.repositories)) {
    assert.equal(record.source, 'github-star-history');
    assert.equal(record.weeks.length, 5);
    for (const week of record.weeks) assert.equal(week.total, week.days.reduce((total, value) => total + value, 0));
  }

  const expectedWindowEnd = new Date(Math.floor(NOW / DAY) * DAY - DAY).toISOString();
  const precomputed = readJson(root, 'precomputed.json');
  assert.equal(precomputed.schemaVersion, 1);
  assert.equal(precomputed.windowEnd, expectedWindowEnd);
  assert.equal(precomputed.metrics.tracked, 8);
  assert.equal(precomputed.metrics.weekKnown, 8);
  assert.ok(precomputed.boards.surge.some(board => board.projects.length > 0), '飙升榜非空');
  assert.ok(precomputed.boards.newGrowth.some(board => board.projects.length > 0), '新建榜非空');
  assert.ok(precomputed.boards.yearly.some(group => group.projects.length > 0), '年度榜非空');
  assert.ok(precomputed.boards.opportunity.length > 0, '商机榜非空');
  assert.ok(precomputed.business.some(panel => panel.id === 'ecommerce' && panel.count > 0), '电商面板非空');
  assert.ok(precomputed.business.some(panel => panel.id === 'livecommerce' && panel.count > 0), '直播电商面板非空');

  const directory = readJson(root, 'directory.json');
  assert.equal(directory.schemaVersion, 1);
  assert.equal(directory.windowEnd, expectedWindowEnd);
  assert.equal(directory.projects.length, 8);
  assert.ok(directory.projects.every(project => project.weekAdded !== null && project.activityWindowEnd === expectedWindowEnd));

  // 静态分块精简模式：索引描述一块 8 个工程，块内容就是目录页顺序（周新增优先，其次 Stars）。
  const index = readJson(root, 'directory/index.json');
  assert.equal(index.schemaVersion, 1);
  assert.equal(index.windowEnd, expectedWindowEnd);
  assert.equal(index.total, 8);
  assert.equal(index.chunkSize, 800);
  assert.equal(index.chunks.length, 1);
  assert.equal(index.chunks[0].path, 'chunk-000.json');
  assert.equal(index.chunks[0].count, 8);
  const chunk = JSON.parse(readFileSync(dataPath(root, 'directory/chunk-000.json'), 'utf8'));
  assert.equal(chunk.length, 8);
  const growth = project => project.activityWindowEnd === expectedWindowEnd && Number.isFinite(project.weekAdded) ? project.weekAdded : -1;
  const stars = project => Number.isFinite(project.stars) ? project.stars : -1;
  const pageOrder = directory.projects.slice().sort((a, b) => growth(b) - growth(a) || stars(b) - stars(a) || a.fullName.localeCompare(b.fullName)).map(project => project.fullName);
  assert.deepEqual(chunk.map(project => project.fullName), pageOrder);
  assert.equal(index.chunks[0].first, pageOrder[0]);
  assert.equal(index.chunks[0].last, pageOrder.at(-1));
});

test('同一 now 的重复运行逐字节一致（幂等地覆盖 fixture）', async t => {
  const root = tempRoot(t);
  await writeCiFixtures({ root, now: NOW });
  const first = Object.fromEntries(DATA_FILES.map(name => [name, readFileSync(dataPath(root, name))]));
  const second = await writeCiFixtures({ root, now: NOW });
  assert.equal(second.overwritten, true);
  assert.equal(second.projects, 8);
  for (const name of DATA_FILES) assert.deepEqual(readFileSync(dataPath(root, name)), first[name], name);
});

test('既有真实数据集（超过 1 MB）没有 --force 时拒绝覆盖', async t => {
  const root = tempRoot(t);
  const snapshot = dataPath(root, SNAPSHOT_FILE);
  writeFileSync(snapshot, 'x'.repeat(REAL_DATASET_MIN_BYTES + 1));
  await assert.rejects(() => writeCiFixtures({ root, now: NOW }), /--force/);
  assert.equal(statSync(snapshot).size, REAL_DATASET_MIN_BYTES + 1, '拒绝时不得改动真实快照');
  const summary = await writeCiFixtures({ root, now: NOW, force: true });
  assert.equal(summary.overwritten, true);
  assert.equal(readJson(root, SNAPSHOT_FILE).projects.length, 8);
});

test('CLI 支持 --root 与 --force 并输出 JSON 摘要', t => {
  const root = tempRoot(t);
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
  const written = run('--root', root);
  assert.equal(written.status, 0, written.stderr);
  const summary = JSON.parse(written.stdout);
  assert.equal(summary.stage, 'ci-fixtures');
  assert.equal(summary.projects, 8);
  assert.deepEqual(summary.files, DATA_FILES);
  assert.ok(existsSync(dataPath(root, 'precomputed.json')));
  writeFileSync(dataPath(root, SNAPSHOT_FILE), 'x'.repeat(REAL_DATASET_MIN_BYTES + 1));
  const refused = run('--root', root);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--force/);
  const forced = run('--root', root, '--force');
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(JSON.parse(forced.stdout).projects, 8);
});
