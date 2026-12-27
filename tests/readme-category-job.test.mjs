import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fillReadmeCategories, runReadmeBackfill } from '../scripts/backfill-readme-categories.mjs';
import { readManifest, verifyManifest, writeManifest } from '../scripts/manifest.mjs';
import { CATEGORY_VERSION } from '../src/data/github-data.js';
import { DATA_FILES, SNAPSHOT_FILE } from '../src/data/pulse-store.mjs';

const start = Date.parse('2026-12-27T12:00:00.000Z');
const hour = 3600_000;
const iso = hours => new Date(start + hours * hour).toISOString();
const markdown = '# Aurora\n\nAurora is a 2D game engine for building multiplayer games.';
const options = (readme, hours = 0) => ({ now: () => start + hours * hour, pauseMs: 0, readme });
const project = (id, patch = {}) => ({
  githubId: id, fullName: `demo/aurora-${id}`, name: `aurora-${id}`, stars: 100 + id,
  availability: 'available', createdAt: iso(-720), pushedAt: iso(-24), fetchedAt: iso(-1),
  category: 'uncategorized', categoryVersion: CATEGORY_VERSION, categoryTags: [], ...patch,
});

test('仅补齐范围内可用且未分类的工程，成功后跨轮复用，推送后重查', async () => {
  const snapshot = { projects: [
    project(1), project(2, { category: 'data' }), project(3, { categoryOverride: 'gaming' }),
    project(4, { availability: 'unavailable' }), project(5, { fetchedAt: null }),
    project(6, { createdAt: '2009-01-01T00:00:00Z' }),
  ] };
  const calls = [];
  const fetch = name => { calls.push(name); return markdown; };
  assert.equal((await fillReadmeCategories(snapshot, options(fetch))).classified, 1);
  const { readmeCategory, ...original } = snapshot.projects[0];
  assert.equal(readmeCategory.category, 'gaming');
  assert.deepEqual(original, project(1));
  assert.equal((await fillReadmeCategories(snapshot, options(fetch))).attempted, 0);
  snapshot.projects[0].pushedAt = iso(1);
  assert.equal((await fillReadmeCategories(snapshot, options(fetch, 2))).classified, 1);
  assert.deepEqual(calls, ['demo/aurora-1', 'demo/aurora-1']);
});

test('缺失、弱信号和失败分别冷却，失败退避逐次延长，新推送解除冷却', async () => {
  const snapshot = { projects: [project(1), project(2), project(3)] };
  const readme = (_, row) => {
    if (row.githubId === 3) throw new Error('timeout');
    return row.githubId === 1 ? '' : 'Welcome to my project.';
  };
  const report = await fillReadmeCategories(snapshot, options(readme));
  assert.deepEqual([report.missing, report.unclear, report.failed], [1, 1, 1]);
  assert.deepEqual(snapshot.projects.map(p => p.readmeCategory.retryAt), [iso(7 * 24), iso(14 * 24), iso(2)]);
  assert.equal((await fillReadmeCategories(snapshot, options(readme, 1))).attempted, 0);
  assert.equal((await fillReadmeCategories(snapshot, options(readme, 2))).attempted, 1);
  assert.equal(snapshot.projects[2].readmeCategory.retryAt, iso(6));
  snapshot.projects[1].pushedAt = iso(2);
  assert.equal((await fillReadmeCategories(snapshot, options(() => markdown, 3))).classified, 1);
  assert.equal(snapshot.projects[1].readmeCategory.status, 'classified');
});

test('限流立即中止本批，下一轮仍遵守全局 Retry-After，期满恢复', async () => {
  const snapshot = { projects: [project(1), project(2)] };
  const limited = () => { throw Object.assign(new Error('429'), { deferred: true, retryAfter: '10800' }); };
  const report = await fillReadmeCategories(snapshot, options(limited));
  assert.equal(report.attempted, 1);
  assert.equal(report.deferredUntil, iso(3));
  const restored = JSON.parse(JSON.stringify(snapshot));
  assert.equal((await fillReadmeCategories(restored, options(() => markdown, 2))).attempted, 0);
  assert.equal((await fillReadmeCategories(restored, options(() => markdown, 3))).classified, 2);
});

test('并发补齐共用采集锁，原子替换快照并更新清单，再运行不重复写入', async t => {
  const root = mkdtempSync(join(tmpdir(), 'readme-job-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'src/data');
  mkdirSync(data, { recursive: true });
  const path = join(data, SNAPSHOT_FILE);
  const initial = JSON.stringify({ projects: [project(1)] });
  for (const file of DATA_FILES) writeFileSync(join(data, file), file === SNAPSHOT_FILE ? initial : '{}');
  await writeManifest({ root });
  // 保留旧文件的硬链接，原地覆写会使这份内容也发生变化。
  const old = join(root, 'previous.json');
  linkSync(path, old);
  const run = () => runReadmeBackfill({ root, ...options(() => markdown) });
  const [first, concurrent] = await Promise.all([run(), run()]);
  assert.equal(first.classified, 1);
  assert.equal(concurrent.skipped, 'busy');
  assert.equal(readFileSync(old, 'utf8'), initial);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).projects[0].readmeCategory.category, 'gaming');
  const manifest = await readManifest({ root });
  assert.ok((await verifyManifest({ root, manifest, required: DATA_FILES })).ok);
  assert.equal((await run()).attempted, 0);
  assert.deepEqual(await readManifest({ root }), manifest);
  assert.deepEqual(readdirSync(data).filter(name => name.endsWith('.tmp') || name === '.sync.lock'), []);
});
