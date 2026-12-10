import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ACTIVITY_FILE, HISTORY_FILE, SNAPSHOT_FILE, openPulseStore, projectKey } from '../src/data/pulse-store.mjs';

const require = createRequire(import.meta.url);
let sqliteAvailable = true;
try { require('node:sqlite'); } catch { sqliteAvailable = false; }
const skip = sqliteAvailable ? false : 'node:sqlite 需要 Node 22.13+';
const CLI = fileURLToPath(new URL('../scripts/pulse-store.mjs', import.meta.url));

function fixture() {
  return {
    snapshot: {
      schemaVersion: 1,
      source: 'cached',
      fetchedAt: '2026-12-10T00:00:00.000Z',
      coverage: { available: 2, nested: { list: [1, 2, 3], label: '覆盖' } },
      warnings: ['样例：真实数据'],
      warning: null,
      projects: [
        { id: 'owner/a', githubId: 101, fullName: 'owner/a', name: 'a', stars: 100, weekAdded: 12.5, topics: ['工具', 'ai'],
          description: '中文描述 😀', descriptionZh: '中文描述', createdAt: '2025-01-02T03:04:05.000Z', nested: { ok: true, empty: [] } },
        { id: 'owner/b', fullName: 'owner/b', name: 'b', stars: 0, weekAdded: null, topics: [], createdAt: null },
      ],
      discoveryQueue: [{ fullName: 'owner/c', discoveredAt: '2026-12-09T00:00:00.000Z' }],
      sync: { result: 'success', requests: 7 },
      rateLimits: { core: { remaining: 10, resetAt: '2026-12-10T01:00:00.000Z' } },
    },
    history: {
      'owner/a': { '2026-12-08': 90, '2026-12-09': 99, '2026-12-10': 100 },
      'owner/b': {},
    },
    activity: {
      schemaVersion: 1,
      repositories: {
        'owner/a': { source: 'github-star-history', fetchedAt: '2026-12-10T00:00:00.000Z',
          weeks: [{ week: 1765000000, total: 7, days: [1, 1, 1, 1, 1, 1, 1] }] },
      },
      status: { attemptedAt: '2026-12-10T00:00:00.000Z', requests: 3, historyAttempts: { 'owner/a': { errorKind: 'none' } } },
    },
  };
}

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'pulse-store-'));
  mkdirSync(join(root, 'src/data'), { recursive: true });
  return root;
}

function writeFixture(dir, data = fixture()) {
  for (const [file, value] of [[SNAPSHOT_FILE, data.snapshot], [HISTORY_FILE, data.history], [ACTIVITY_FILE, data.activity]]) {
    writeFileSync(join(dir, file), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  }
  return data;
}

function cleanup(t, root, store) {
  t.after(() => {
    try { store?.close(); } catch { /* 测试里已经关闭。 */ }
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  });
}

test('SQLite 导入后逐字节还原三个 JSON', { skip }, async t => {
  const root = tempRoot(t);
  const dir = join(root, 'src/data');
  const data = writeFixture(dir);
  const store = await openPulseStore({ root });
  cleanup(t, root, store);
  const imported = await store.importJson();
  assert.equal(imported.projects, 2);
  assert.equal(imported.historyRepositories, 2);
  assert.equal(imported.historyEntries, 3);
  assert.equal(imported.activityRepositories, 1);
  const verification = await store.verifyJson();
  assert.equal(verification.ok, true);
  for (const file of verification.files) assert.equal(file.equal, true, file.file);
  assert.equal(verification.files.find(file => file.file === SNAPSHOT_FILE).expectedBytes, readFileSync(join(dir, SNAPSHOT_FILE)).length);
  assert.deepEqual(store.stats().projects, 2);
});

test('导出保留顶层键、项目与历史的原始顺序', { skip }, async t => {
  const root = tempRoot(t);
  const dir = join(root, 'src/data');
  const data = writeFixture(dir);
  const store = await openPulseStore({ root });
  cleanup(t, root, store);
  await store.importJson();
  const rendered = store.renderJson();
  const snapshot = JSON.parse(rendered[SNAPSHOT_FILE]);
  assert.deepEqual(Object.keys(snapshot), Object.keys(data.snapshot));
  assert.deepEqual(snapshot.projects.map(project => project.fullName), ['owner/a', 'owner/b']);
  assert.deepEqual(snapshot.projects[0].nested, { ok: true, empty: [] });
  assert.deepEqual(snapshot.discoveryQueue, data.snapshot.discoveryQueue);
  assert.deepEqual(JSON.parse(rendered[HISTORY_FILE]), data.history);
  assert.deepEqual(Object.keys(JSON.parse(rendered[HISTORY_FILE])), ['owner/a', 'owner/b']);
  assert.deepEqual(JSON.parse(rendered[ACTIVITY_FILE]), data.activity);
});

test('exportJson 写出的文件与原始 JSON 逐字节相同', { skip }, async t => {
  const root = tempRoot(t);
  const dir = join(root, 'src/data');
  const out = join(root, 'out');
  writeFixture(dir);
  const store = await openPulseStore({ root });
  cleanup(t, root, store);
  await store.importJson();
  const exported = await store.exportJson({ dir: out });
  assert.equal(exported.files.length, 3);
  for (const file of [SNAPSHOT_FILE, HISTORY_FILE, ACTIVITY_FILE]) {
    assert.ok(readFileSync(join(out, file)).equals(readFileSync(join(dir, file))), file);
  }
});

test('verify 发现 JSON 与数据库不一致并指出文件与偏移', { skip }, async t => {
  const root = tempRoot(t);
  const dir = join(root, 'src/data');
  writeFixture(dir);
  const store = await openPulseStore({ root });
  cleanup(t, root, store);
  await store.importJson();
  const path = join(dir, SNAPSHOT_FILE);
  writeFileSync(path, readFileSync(path, 'utf8').replace('owner/a', 'owner/z'), 'utf8');
  const verification = await store.verifyJson();
  assert.equal(verification.ok, false);
  const failing = verification.files.filter(file => !file.equal);
  assert.equal(failing.length, 1);
  assert.equal(failing[0].file, SNAPSHOT_FILE);
  assert.ok(Number.isSafeInteger(failing[0].firstDifference.offset));
});

test('再次导入会清空旧行，不残留上一份数据', { skip }, async t => {
  const root = tempRoot(t);
  const dir = join(root, 'src/data');
  writeFixture(dir);
  const store = await openPulseStore({ root });
  cleanup(t, root, store);
  await store.importJson();
  const smaller = fixture();
  smaller.snapshot.projects = [smaller.snapshot.projects[0]];
  smaller.history = { 'owner/a': smaller.history['owner/a'] };
  smaller.activity.repositories = { 'owner/a': smaller.activity.repositories['owner/a'] };
  writeFixture(dir, smaller);
  const imported = await store.importJson();
  assert.equal(imported.projects, 1);
  assert.equal(imported.historyRepositories, 1);
  assert.equal(store.stats().historyEntries, 3);
  assert.deepEqual(JSON.parse(store.renderJson()[SNAPSHOT_FILE]).projects.length, 1);
});

test('事务失败整体回滚', { skip }, async t => {
  const root = tempRoot(t);
  writeFixture(join(root, 'src/data'));
  const store = await openPulseStore({ root });
  cleanup(t, root, store);
  await store.importJson();
  const before = store.stats();
  assert.throws(() => store.transaction(db => {
    db.exec('DELETE FROM projects');
    throw new Error('事务内失败');
  }), /事务内失败/);
  assert.deepEqual(store.stats(), before);
});

test('导入校验失败时数据库保持上一份完整数据', { skip }, async t => {
  const root = tempRoot(t);
  const dir = join(root, 'src/data');
  writeFixture(dir);
  const store = await openPulseStore({ root });
  cleanup(t, root, store);
  await store.importJson();
  const before = store.stats();
  const broken = fixture();
  writeFixture(dir, broken);
  writeFileSync(join(dir, ACTIVITY_FILE), `${JSON.stringify({ schemaVersion: 1, repositories: [], status: {} }, null, 2)}\n`, 'utf8');
  await assert.rejects(store.importJson(), /repositories/);
  assert.deepEqual(store.stats(), before);
});

test('CLI import/verify/export 与退出码', { skip }, async t => {
  const root = tempRoot(t);
  const dir = join(root, 'src/data');
  writeFixture(dir);
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
  const imported = run('import', '--root', root);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(JSON.parse(imported.stdout).stage, 'store-import');
  const mirrored = run('mirror', '--root', root);
  assert.equal(mirrored.status, 0, mirrored.stderr);
  assert.equal(JSON.parse(mirrored.stdout).verification.ok, true);
  assert.equal(run('verify', '--root', root).status, 0);
  assert.equal(run('stats', '--root', root).status, 0);
  writeFileSync(join(dir, HISTORY_FILE), '{}\n', 'utf8');
  const failed = run('verify', '--root', root);
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stdout).ok, false);
  assert.equal(run('nope', '--root', root).status, 2);
});

test('按数据集保存只替换自己的行，其他数据集保持完整', { skip }, async t => {
  const root = tempRoot(t);
  const dir = join(root, 'src/data');
  const data = writeFixture(dir);
  const store = await openPulseStore({ root });
  cleanup(t, root, store);
  assert.equal(store.loadDatasets(), null, '空库必须返回 null 让调用方回退 JSON');
  await store.importJson();
  assert.deepEqual(store.loadDatasets(), data);
  const nextSnapshot = { ...data.snapshot, fetchedAt: '2026-12-11T00:00:00.000Z', projects: [data.snapshot.projects[0]] };
  const snapshotCounts = store.saveSnapshot(nextSnapshot);
  assert.equal(snapshotCounts.projects, 1);
  assert.equal(snapshotCounts.historyRepositories, 2);
  assert.equal(snapshotCounts.historyEntries, 3);
  assert.equal(snapshotCounts.activityRepositories, 1);
  const afterSnapshot = store.loadDatasets();
  assert.deepEqual(afterSnapshot.snapshot, nextSnapshot);
  assert.deepEqual(afterSnapshot.history, data.history);
  assert.deepEqual(afterSnapshot.activity, data.activity);
  const nextHistory = { 'owner/a': { '2026-12-10': 101 } };
  assert.equal(store.saveHistory(nextHistory).historyEntries, 1);
  const afterHistory = store.loadDatasets();
  assert.deepEqual(afterHistory.history, nextHistory);
  assert.deepEqual(afterHistory.snapshot, nextSnapshot);
  assert.deepEqual(afterHistory.activity, data.activity);
  const nextActivity = { schemaVersion: 1, repositories: {}, status: { requests: 0 } };
  assert.equal(store.saveActivity(nextActivity).activityRepositories, 0);
  const afterActivity = store.loadDatasets();
  assert.deepEqual(afterActivity.activity, nextActivity);
  assert.deepEqual(afterActivity.snapshot, nextSnapshot);
  assert.deepEqual(afterActivity.history, nextHistory);
});

test('按数据集保存失败时回滚，旧数据与其他数据集不受影响', { skip }, async t => {
  const root = tempRoot(t);
  const dir = join(root, 'src/data');
  const data = writeFixture(dir);
  const store = await openPulseStore({ root });
  cleanup(t, root, store);
  await store.importJson();
  const before = store.stats();
  assert.throws(() => store.saveHistory({ 'owner/a': { '2026-12-10': 1.5 } }), /安全整数/);
  assert.throws(() => store.saveSnapshot({ schemaVersion: 1, projects: 'broken' }), /projects/);
  assert.throws(() => store.saveActivity({ schemaVersion: 1, repositories: [] }), /repositories/);
  assert.deepEqual(store.stats(), before);
  assert.deepEqual(store.loadDatasets(), data);
});

test('loadDatasets 在数据库内容不完整时返回 null 供调用方回退 JSON', { skip }, async t => {
  const root = tempRoot(t);
  writeFixture(join(root, 'src/data'));
  const store = await openPulseStore({ root });
  cleanup(t, root, store);
  await store.importJson();
  store.transaction(db => db.exec("DELETE FROM meta WHERE scope = 'snapshot' AND kind = 'projects'"));
  assert.equal(store.loadDatasets(), null);
});

test('projectKey 优先稳定 githubId，缺失时回退小写全名', () => {
  assert.equal(projectKey({ githubId: 42, fullName: 'Owner/Repo' }), 'id:42');
  assert.equal(projectKey({ fullName: 'Owner/Repo' }), 'name:owner/repo');
  assert.equal(projectKey({}), 'name:');
});
