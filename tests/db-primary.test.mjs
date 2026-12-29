import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { openPulseStore } from '../src/data/pulse-store.mjs';
import { validateDataArtifact } from '../scripts/validate-data-artifact.mjs';

const require = createRequire(import.meta.url);
let sqliteAvailable = true;
try { require('node:sqlite'); } catch { sqliteAvailable = false; }
const skip = sqliteAvailable ? false : 'node:sqlite 需要 Node 22.13+';

// 采集器的真实入口固定以脚本所在仓库为根，所以把入口和它依赖的模块复制到临时仓库，
// 用假 fetch 注入，不发真实网络请求。
const COPIED_SCRIPTS = ['sync-github-data.mjs', 'manifest.mjs'];
const COPIED_DATA = ['github-data.js', 'classification.js', 'star-activity.js', 'history.js', 'repository-state.js', 'push-activity.js',
  'repository-exclusions.js', 'business-verticals.js', 'business-seeds.js', 'collection-coverage.js', 'pulse-store.mjs'];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pulse-db-primary-'));
  t.after(() => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'src/data'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  for (const name of COPIED_SCRIPTS) copyFileSync(new URL(`../scripts/${name}`, import.meta.url), join(root, 'scripts', name));
  for (const name of COPIED_DATA) copyFileSync(new URL(`../src/data/${name}`, import.meta.url), join(root, 'src/data', name));
  const old = new Date(Date.now() - 86_400_000).toISOString();
  writeFileSync(join(root, 'src/data/github-snapshot.json'), JSON.stringify({ schemaVersion: 1, fetchedAt: old, projects: [{
    fullName: 'test/repo', githubId: 1, stars: 10, availability: 'available', fetchedAt: old, createdAt: '2024-01-01T00:00:00Z',
  }] }));
  writeFileSync(join(root, 'src/data/star-history.json'), '{}');
  return { root, old };
}

function mockFetch(root, { unavailable = false } = {}) {
  writeFileSync(join(root, 'mock-fetch.mjs'), unavailable
    ? "globalThis.fetch = async () => new Response('{}', { status: 404 });"
    : `globalThis.fetch = async () => new Response(JSON.stringify({ id: 1, full_name: 'test/repo', stargazers_count: 12,
        private: false, created_at: '2024-01-01T00:00:00Z', pushed_at: '2024-01-02T00:00:00Z', updated_at: '2024-01-02T00:00:00Z' }), { status: 200 });`);
}

function collect(root) {
  return spawnSync(process.execPath, ['--import', './mock-fetch.mjs', 'scripts/sync-github-data.mjs',
    '--limit', '1', '--budget', '1', '--no-discover', '--no-translate'],
  { cwd: root, env: { ...process.env, GITHUB_TOKEN: 'test-only-token', GITHUB_PULSE_STORE: 'sqlite' }, encoding: 'utf8', windowsHide: true });
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

test('SQLite 主存储：空库用 JSON 冷启动，后续轮次优先读数据库并写回 JSON', { skip }, async t => {
  const { root } = fixture(t);
  mockFetch(root);
  const first = collect(root);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(readJson(join(root, 'src/data/github-snapshot.json')).projects[0].stars, 12);
  assert.ok(existsSync(join(root, 'src/data/pulse.db')));
  assert.ok(existsSync(join(root, 'src/data/data-manifest.json')), '非 dry 轮次后应刷新数据清单');

  const store = await openPulseStore({ root });
  try {
    const loaded = store.loadDatasets();
    assert.deepEqual(loaded.snapshot, readJson(join(root, 'src/data/github-snapshot.json')));
    assert.deepEqual(loaded.history, readJson(join(root, 'src/data/star-history.json')));
    assert.deepEqual(loaded.activity, readJson(join(root, 'src/data/star-activity.json')));
  } finally { store.close(); }

  // 只改数据库（JSON 仍是 12），下一轮必须从数据库读到 999，证明 SQLite 是主存储。
  const writer = await openPulseStore({ root });
  try {
    const snapshot = writer.loadDatasets().snapshot;
    writer.saveSnapshot({ ...snapshot, projects: snapshot.projects.map(project => ({ ...project, stars: 999 })) });
  } finally { writer.close(); }

  mockFetch(root, { unavailable: true });
  const second = collect(root);
  assert.equal(second.status, 1, second.stdout + second.stderr); // 404 没有新样本，但数据仍写回
  assert.match(second.stdout, /store-primary/);
  const rewritten = readJson(join(root, 'src/data/github-snapshot.json'));
  assert.equal(rewritten.projects[0].stars, 999);
  assert.equal(rewritten.projects[0].availability, 'unavailable');
  // JSON 与数据库在轮次结束后保持一致；清单也反映最终文件，artifact 校验通过。
  const verify = await openPulseStore({ root });
  try {
    assert.equal((await verify.verifyJson()).ok, true);
  } finally { verify.close(); }
  const artifact = await validateDataArtifact(join(root, 'src/data'));
  assert.equal(artifact.repositories, 1);
});
