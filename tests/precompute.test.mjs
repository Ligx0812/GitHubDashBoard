import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assembleSnapshot, growthWindowEnd, CATEGORY_VERSION } from '../src/data/github-data.js';
import { selectBusinessProjects, BUSINESS_VERTICALS } from '../src/data/business-verticals.js';
import { DIRECTORY_CHUNK_SIZE, PROJECT_FIELDS, buildDirectoryChunks, isPrecomputedFresh, loadDatasets, orderDirectoryProjects, precomputeDashboard, writePrecomputed } from '../src/data/precompute.mjs';
import { openPulseStore } from '../src/data/pulse-store.mjs';
import { EXCLUDED_REPOSITORIES } from '../src/data/repository-exclusions.js';
import { historyCoverage } from '../scripts/fill-star-history.mjs';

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

test('发布的采集完成数与采集器一致，排除缺月历史、不同截止日和已过期窗口', () => {
  const datasets = fixture();
  const { projects } = datasets.snapshot;
  const { repositories } = datasets.starActivity;
  // 老仓库只有两周完整记录，新仓库的创建前日期仍能按规则补零。
  repositories['test/old-fast'].weeks = repositories['test/old-fast'].weeks.slice(1, 3);
  const older = repositories['test/new-0'];
  older.weeks.shift();
  older.fetchedAt = iso(END - DAY);
  for (const now of [NOW, NOW + DAY]) {
    const { metrics } = precomputeDashboard(datasets, { now });
    const { report } = historyCoverage(projects, datasets.starActivity, now);
    assert.equal(metrics.weekKnown, projects.length - 1);
    assert.equal(metrics.historyCompleteCount, now === NOW ? projects.length - 2 : 0);
    assert.equal(metrics.historyCompleteCount, report.available - report.pending);
  }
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

test('CLI 用 JSON 数据源写出预计算与按块目录，dry-run 不落盘', t => {
  const root = tempRoot(t);
  const datasets = fixture();
  writeFixture(join(root, 'src/data'), datasets);
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
  const written = run('--root', root, '--source', 'json');
  assert.equal(written.status, 0, written.stderr);
  const summary = JSON.parse(written.stdout);
  assert.equal(summary.stage, 'precompute');
  assert.equal(summary.source, 'json');
  assert.equal(summary.directoryChunks, 1);
  assert.ok(summary.directoryIndexBytes > 0);
  assert.ok(summary.directoryChunkBytes > 0);
  const output = join(root, 'src/data/precomputed.json');
  assert.ok(existsSync(output));
  const data = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(data.schemaVersion, 1);
  const directoryDirectory = join(root, 'src/data/directory');
  assert.ok(existsSync(join(directoryDirectory, 'index.json')));
  const index = JSON.parse(readFileSync(join(directoryDirectory, 'index.json'), 'utf8'));
  assert.equal(index.schemaVersion, 1);
  assert.equal(index.total, 15);
  assert.equal(index.chunkSize, DIRECTORY_CHUNK_SIZE);
  assert.deepEqual(readdirSync(directoryDirectory).filter((name) => name.startsWith('chunk-')).sort(), index.chunks.map((chunk) => chunk.path));
  // dry-run 不写任何文件：先清掉上一轮产物，再确认预计算、目录与块目录都没有重建。
  rmSync(output);
  rmSync(join(root, 'src/data/directory.json'));
  rmSync(directoryDirectory, { recursive: true, force: true });
  const dry = run('--root', root, '--source', 'json', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).dryRun, true);
  assert.equal(JSON.parse(dry.stdout).directoryChunks, 1);
  assert.equal(existsSync(output), false);
  assert.equal(existsSync(join(root, 'src/data/directory.json')), false);
  assert.equal(existsSync(directoryDirectory), false);
  assert.equal(run('--root', root, '--source', 'nope').status, 1);
});

test('按块目录：块内容拼接与页面 directoryProjects 的排序完全一致', () => {
  const projects = [
    { fullName: 'z/other-window', stars: 900, weekAdded: 5, activityWindowEnd: iso(END - DAY) },
    { fullName: 'b/high-growth', stars: 10, weekAdded: 40, activityWindowEnd: END },
    { fullName: 'a/same-growth', stars: 10, weekAdded: 40, activityWindowEnd: END },
    { fullName: 'c/low-growth', stars: 99999, weekAdded: 3, activityWindowEnd: END },
    { fullName: 'd/no-growth', stars: 500 },
  ];
  const built = buildDirectoryChunks(projects, { windowEnd: END, generatedAt: iso(NOW), chunkSize: 2 });
  // 与 app.js 的 directoryProjects 相同：共同截止日周新增 > 总 Stars > fullName。
  const expected = ['a/same-growth', 'b/high-growth', 'c/low-growth', 'z/other-window', 'd/no-growth'];
  assert.deepEqual(orderDirectoryProjects(projects, END).map(project => project.fullName), expected);
  assert.deepEqual(built.chunks.flatMap(chunk => chunk.projects.map(project => project.fullName)), expected);
  assert.equal(built.index.total, 5);
  assert.equal(built.index.chunkSize, 2);
  assert.deepEqual(built.index.chunks.map(chunk => chunk.path), ['chunk-000.json', 'chunk-001.json', 'chunk-002.json']);
  assert.deepEqual(built.index.chunks.map(chunk => chunk.count), [2, 2, 1]);
  assert.equal(built.index.chunks[0].first, 'a/same-growth');
  assert.equal(built.index.chunks[0].last, 'b/high-growth');
  assert.equal(built.index.chunks[2].first, 'd/no-growth');
  assert.equal(built.index.chunks[2].last, 'd/no-growth');
  assert.equal(built.index.windowEnd, END);
});

test('推送历史在完整目录和静态分块中一致，发布时清除过期与未来的记录', async t => {
  const root = tempRoot(t);
  const data = fixture();
  const row = data.snapshot.projects.find(project => project.fullName === 'test/old-fast');
  row.pushHistory = [iso(NOW - 2 * DAY), iso(NOW - 7 * DAY), iso(NOW + 1)];
  writeFixture(join(root, 'src/data'), data);
  const paths = await writePrecomputed({ root, source: 'json', now: NOW, chunkSize: 4 });
  const directory = JSON.parse(readFileSync(paths.directoryPath, 'utf8'));
  const index = JSON.parse(readFileSync(paths.directoryIndexPath, 'utf8'));
  const chunks = paths.directoryChunkPaths.flatMap(path => JSON.parse(readFileSync(path, 'utf8')));
  assert.ok(directory.projectFields.includes('pushHistory'));
  assert.ok(index.projectFields.includes('pushHistory'));
  for (const projects of [directory.projects, chunks]) {
    const saved = projects.find(project => project.fullName === row.fullName);
    assert.equal(saved.pushedAt, row.pushedAt);
    assert.deepEqual(saved.pushHistory, [row.pushedAt, iso(NOW - 2 * DAY)]);
  }
});

test('writePrecomputed 写出索引与块，块拼接等于目录页顺序，dry-run 不创建块目录', async t => {
  const root = tempRoot(t);
  writeFixture(join(root, 'src/data'), fixture());
  const result = await writePrecomputed({ root, source: 'json', now: NOW });
  assert.equal(result.directoryChunks, 1);
  assert.ok(result.directoryIndexBytes > 0);
  assert.ok(result.directoryChunkBytes > 0);
  const index = JSON.parse(readFileSync(result.directoryIndexPath, 'utf8'));
  const directory = JSON.parse(readFileSync(result.directoryPath, 'utf8'));
  assert.equal(index.total, directory.projects.length);
  assert.equal(index.windowEnd, result.windowEnd);
  assert.deepEqual(index.projectFields, [...PROJECT_FIELDS]);
  assert.deepEqual(index.chunks.map(chunk => chunk.path), [result.directoryChunkPaths[0].split(/[\\/]/).pop()]);
  const loaded = index.chunks.flatMap(chunk => JSON.parse(readFileSync(join(dirname(result.directoryIndexPath), chunk.path), 'utf8')).map(project => project.fullName));
  const growth = project => result.windowEnd && project.activityWindowEnd === result.windowEnd && Number.isFinite(project.weekAdded) ? project.weekAdded : -1;
  const stars = project => Number.isFinite(project.stars) ? project.stars : -1;
  const pageOrder = directory.projects.slice()
    .sort((a, b) => growth(b) - growth(a) || stars(b) - stars(a) || a.fullName.localeCompare(b.fullName))
    .map(project => project.fullName);
  assert.deepEqual(loaded, pageOrder);
  assert.equal(index.chunks.reduce((total, chunk) => total + chunk.count, 0), index.total);
  // dry-run：清掉块目录后只计算与报告，不重建任何块文件。
  rmSync(dirname(result.directoryIndexPath), { recursive: true, force: true });
  const dry = await writePrecomputed({ root, source: 'json', now: NOW, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.directoryChunks, 1);
  assert.equal(existsSync(dry.directoryIndexPath), false);
  assert.equal(existsSync(dirname(dry.directoryIndexPath)), false);
});

test('重新预计算会清理索引不再引用的旧块', async t => {
  const root = tempRoot(t);
  writeFixture(join(root, 'src/data'), fixture());
  const many = await writePrecomputed({ root, source: 'json', now: NOW, chunkSize: 4 });
  assert.equal(many.directoryChunks, 4);
  const directoryDirectory = dirname(many.directoryIndexPath);
  assert.equal(readdirSync(directoryDirectory).filter((name) => /^chunk-\d+\.json$/.test(name)).length, 4);
  const fewer = await writePrecomputed({ root, source: 'json', now: NOW, chunkSize: 10 });
  assert.equal(fewer.directoryChunks, 2);
  assert.deepEqual(readdirSync(directoryDirectory).filter((name) => /^chunk-\d+\.json$/.test(name)).sort(), ['chunk-000.json', 'chunk-001.json']);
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

test('陈旧 SQLite 不能让已采集的五个增星榜变空，自动预计算使用同一套最新数据', { skip: skipSqlite }, async t => {
  const root = tempRoot(t);
  const dir = join(root, 'src/data');
  const fresh = fixture();
  const stale = fixture();
  // 两边元数据相同。旧库即使刚刚写入、刚尝试过刷新，实际星史仍停在 17 天前。
  stale.starActivity.status.attemptedAt = iso(NOW);
  for (const record of Object.values(stale.starActivity.repositories)) {
    record.fetchedAt = iso(NOW - 17 * DAY);
    record.weeks.forEach(week => { week.week -= 21 * DAY / 1000; });
  }
  stale.history = { 'test/old-fast': { '2026-09-24': 10 } };
  writeFixture(dir, fresh);
  const store = await openPulseStore({ root });
  try {
    store.saveSnapshot(stale.snapshot);
    store.saveHistory(stale.history);
    store.saveActivity(stale.starActivity);
  } finally { store.close(); }
  const db = await loadDatasets({ root, source: 'db' });
  assert.equal(precomputeDashboard(db, { now: NOW }).windowEnd, null);
  const result = await writePrecomputed({ root, now: NOW });
  assert.equal(result.source, 'json');
  assert.equal(result.windowEnd, iso(END));
  const published = JSON.parse(readFileSync(join(dir, 'precomputed.json'), 'utf8'));
  assert.equal(published.metrics.weekKnown, fresh.snapshot.projects.length);
  for (const board of [...published.boards.surge, ...published.boards.newGrowth]) {
    assert.ok(board.projects.length && board.projects.every(row => Number.isFinite(row[board.field])), board.id);
  }
  for (const path of ['directory.json', 'directory/index.json']) {
    assert.equal(JSON.parse(readFileSync(join(dir, path), 'utf8')).windowEnd, published.windowEnd);
  }
  assert.deepEqual((await loadDatasets({ root, now: NOW })).history, fresh.history);
  const updated = await openPulseStore({ root });
  try { updated.saveActivity(fresh.starActivity); } finally { updated.close(); }
  writeFixture(dir, stale);
  assert.equal((await loadDatasets({ root, now: NOW })).source, 'sqlite', '旧 JSON 也不能盖过新数据库');
});

test('自动选源只比较实际装配后可排名的历史，接受改名前的有效别名', { skip: skipSqlite }, async t => {
  const root = tempRoot(t);
  const dir = join(root, 'src/data');
  const db = fixture();
  for (const record of Object.values(db.starActivity.repositories)) record.fetchedAt = iso(NOW - 60000);
  writeFixture(dir, db);
  const store = await openPulseStore({ root });
  try { await store.importJson(); } finally { store.close(); }

  const row = project('current', 120, { githubId: 42 });
  const record = { ...activity(row), githubId: row.githubId };
  const save = (current, key = current.fullName) => writeFixture(dir, {
    snapshot: { projects: [current], fetchedAt: iso(NOW) }, history: {},
    starActivity: { repositories: { [key]: record } },
  });
  for (const invalid of [
    { githubId: 43 }, { fullName: EXCLUDED_REPOSITORIES[0].fullName },
    { createdAt: iso(END - 1500 * DAY) }, { fetchedAt: null },
  ]) {
    save({ ...row, ...invalid });
    assert.equal((await loadDatasets({ root, now: NOW })).source, 'sqlite', JSON.stringify(invalid));
  }

  // 只有一条新观测使用另一个统计日界，实际发布时它不会进入周榜或月榜。
  const mixed = fixture();
  for (const item of Object.values(mixed.starActivity.repositories)) item.fetchedAt = iso(NOW - 120000);
  const outlier = mixed.starActivity.repositories['test/old-fast'];
  outlier.fetchedAt = iso(NOW);
  for (const week of outlier.weeks) week.week += 6 * 3600;
  writeFixture(dir, mixed);
  assert.equal((await loadDatasets({ root, now: NOW })).source, 'sqlite');

  save({ ...row, repositoryAliases: ['test/previous'] }, 'test/previous');
  const result = await writePrecomputed({ root, now: NOW });
  assert.equal(result.source, 'json');
  const published = JSON.parse(readFileSync(result.path, 'utf8'));
  assert.deepEqual(published.boards.surge[0].projects.map(p => p.fullName), [row.fullName]);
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
