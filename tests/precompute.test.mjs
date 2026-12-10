import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assembleSnapshot, growthWindowEnd, CATEGORY_VERSION } from '../src/data/github-data.js';
import { selectBusinessProjects, BUSINESS_VERTICALS } from '../src/data/business-verticals.js';
import { PROJECT_FIELDS, isPrecomputedFresh, loadDatasets, precomputeDashboard, writePrecomputed } from '../src/data/precompute.mjs';
import { openPulseStore } from '../src/data/pulse-store.mjs';

const require = createRequire(import.meta.url);
let sqliteAvailable = true;
try { require('node:sqlite'); } catch { sqliteAvailable = false; }
const skipSqlite = sqliteAvailable ? false : 'node:sqlite 需要 Node 22.13+';
const CLI = fileURLToPath(new URL('../scripts/precompute.mjs', import.meta.url));
const DAY = 86400000;
const NOW = Date.parse('2026-10-11T12:00:00Z');
const END = Date.parse('2026-10-11T00:00:00Z');
const iso = value => new Date(value).toISOString();

function project(name, age = 2, extra = {}) {
  return { fullName: `test/${name}`, stars: 100, forks: 10, category: 'web', categoryVersion: CATEGORY_VERSION,
    createdAt: iso(END - age * DAY), pushedAt: iso(NOW - DAY), fetchedAt: iso(NOW), availability: 'available',
    description: `${name} 描述`, language: 'JavaScript', topics: ['tools'], ...extra };
}

function activity(repository, amount = 1) {
  const weeks = Array.from({ length: 6 }, (_, index) => {
    const start = END - index * 7 * DAY;
    const days = Array.from({ length: 7 }, (_, day) => start + (day + 1) * DAY <= Date.parse(repository.createdAt) ? 0 : amount);
    return { week: start / 1000, total: days.reduce((sum, value) => sum + value, 0), days };
  });
  return { source: 'github-star-history', fetchedAt: iso(NOW), weeks };
}

function fixture() {
  const rows = Array.from({ length: 12 }, (_, index) => project(`new-${index}`, 2, { stars: 500 - index * 10 }));
  rows.push(project('old-fast', 200, { stars: 100000 }));
  rows.push(project('ai-new', 1, { category: 'ai', stars: 300 }));
  rows.push(project('shop-new', 1, { stars: 200, businessTags: ['ecommerce'], businessLabels: ['电商'], topics: ['e-commerce'] }));
  const repositories = Object.fromEntries(rows.map((row, index) => [row.fullName, activity(row, index + 1)]));
  return { snapshot: { schemaVersion: 1, source: 'cached', fetchedAt: iso(NOW), coverage: {}, projects: rows }, history: {}, starActivity: { schemaVersion: 1, repositories, status: {} } };
}

function reference(datasets) {
  return assembleSnapshot(datasets.snapshot.projects, {
    now: NOW, history: datasets.history, starActivity: datasets.starActivity,
    source: datasets.snapshot.source, fetchedAt: datasets.snapshot.fetchedAt,
  });
}

function writeFixture(dir, data) {
  for (const [file, value] of [['github-snapshot.json', data.snapshot], ['star-history.json', data.history], ['star-activity.json', data.starActivity]]) {
    writeFileSync(join(dir, file), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  }
}

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'pulse-precompute-'));
  mkdirSync(join(root, 'src/data'), { recursive: true });
  t.after(() => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('预计算榜单、指标与分类和浏览器装配结果一致', () => {
  const datasets = fixture();
  const expected = reference(datasets);
  const data = precomputeDashboard(datasets, { now: NOW });
  assert.equal(data.schemaVersion, 1);
  assert.equal(data.windowEnd, growthWindowEnd(expected));
  assert.deepEqual(data.stats, expected.stats);
  assert.deepEqual(data.categories, expected.categories);
  for (const key of ['surge', 'newGrowth']) {
    assert.deepEqual(data.boards[key].map(board => board.projects.map(p => p.fullName)),
      expected[key === 'surge' ? 'surgeBoards' : 'newGrowthBoards'].map(board => board.projects.map(p => p.fullName)));
    assert.deepEqual(data.boards[key].map(board => board.coverage),
      expected[key === 'surge' ? 'surgeBoards' : 'newGrowthBoards'].map(board => board.coverage));
  }
  assert.deepEqual(data.boards.yearly.map(board => board.projects.map(p => p.fullName)),
    expected.yearlyTop30.map(board => board.projects.map(p => p.fullName)));
  assert.deepEqual(data.boards.opportunity.map(p => p.fullName), expected.opportunityTop10.map(p => p.fullName));
  assert.ok(data.boards.newGrowth.some(board => board.projects.length > 0), '样例应能产生非空新建榜');
});

test('预计算项目只保留页面读取的字段，且值与装配结果一致', () => {
  const datasets = fixture();
  const expected = reference(datasets);
  const data = precomputeDashboard(datasets, { now: NOW });
  const allowed = new Set(PROJECT_FIELDS);
  const byName = new Map(expected.projects.map(project => [project.fullName, project]));
  const seen = [...data.boards.surge, ...data.boards.newGrowth, ...data.boards.yearly].flatMap(board => board.projects)
    .concat(data.boards.opportunity);
  assert.ok(seen.length > 0);
  for (const trimmed of seen) {
    for (const key of Object.keys(trimmed)) assert.ok(allowed.has(key), `字段 ${key} 不在允许列表`);
    const full = byName.get(trimmed.fullName);
    assert.ok(full, `缺少装配结果 ${trimmed.fullName}`);
    for (const key of Object.keys(trimmed)) assert.deepEqual(trimmed[key], full[key], `${trimmed.fullName}.${key}`);
  }
  assert.deepEqual(data.projectFields, [...PROJECT_FIELDS]);
});

test('业务观察计数与选择函数一致', () => {
  const datasets = fixture();
  const expected = reference(datasets);
  const data = precomputeDashboard(datasets, { now: NOW });
  assert.deepEqual(data.business.map(vertical => vertical.id), BUSINESS_VERTICALS.map(vertical => vertical.id));
  for (const panel of data.business) {
    const list = selectBusinessProjects(expected.projects, { business: panel.id, now: NOW });
    assert.equal(panel.count, list.length, panel.id);
    assert.deepEqual(panel.projects.map(p => p.fullName), list.map(p => p.fullName), panel.id);
  }
  const ecommerce = data.business.find(panel => panel.id === 'ecommerce');
  assert.ok(ecommerce.projects.some(p => p.fullName === 'test/shop-new'), '样例中的电商工程应被识别');
});

test('CLI 用 JSON 数据源写出预计算文件，dry-run 不落盘', t => {
  const root = tempRoot(t);
  const datasets = fixture();
  writeFixture(join(root, 'src/data'), datasets);
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
  const written = run('--root', root, '--source', 'json');
  assert.equal(written.status, 0, written.stderr);
  const summary = JSON.parse(written.stdout);
  assert.equal(summary.stage, 'precompute');
  assert.equal(summary.source, 'json');
  const output = join(root, 'src/data/precomputed.json');
  assert.ok(existsSync(output));
  const data = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(data.schemaVersion, 1);
  rmSync(output);
  const dry = run('--root', root, '--source', 'json', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).dryRun, true);
  assert.equal(existsSync(output), false);
  assert.equal(run('--root', root, '--source', 'nope').status, 1);
});

test('数据库数据源与 JSON 数据源产出一致', { skip: skipSqlite }, async t => {
  const root = tempRoot(t);
  const datasets = fixture();
  writeFixture(join(root, 'src/data'), datasets);
  assert.deepEqual(await loadDatasets({ root, source: 'json' }), { ...datasets, source: 'json' });
  const store = await openPulseStore({ root });
  try { await store.importJson(); } finally { store.close(); }
  const fromDb = await loadDatasets({ root, source: 'db' });
  assert.equal(fromDb.source, 'sqlite');
  assert.deepEqual(fromDb.snapshot, datasets.snapshot);
  assert.deepEqual(fromDb.starActivity, datasets.starActivity);
  const result = await writePrecomputed({ root, source: 'db', now: NOW });
  assert.equal(result.source, 'sqlite');
  assert.ok(result.bytes > 0);
  const auto = await loadDatasets({ root, source: 'auto' });
  assert.equal(auto.source, 'sqlite');
});

test('预计算新鲜度：过期生成时间或过旧统计日界不可用于首屏', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const fresh = { generatedAt: new Date(now - 60_000).toISOString(), windowEnd: new Date(now - 3_600_000).toISOString() };
  assert.equal(isPrecomputedFresh(fresh, { now }), true);
  assert.equal(isPrecomputedFresh({ ...fresh, generatedAt: new Date(now - 7 * 3_600_000).toISOString() }, { now }), false);
  assert.equal(isPrecomputedFresh({ ...fresh, windowEnd: new Date(now - 3 * 86_400_000).toISOString() }, { now }), false);
  assert.equal(isPrecomputedFresh({ ...fresh, windowEnd: null }, { now }), true);
  assert.equal(isPrecomputedFresh({ generatedAt: 'not-a-date' }, { now }), false);
  assert.equal(isPrecomputedFresh(null, { now }), false);
});
