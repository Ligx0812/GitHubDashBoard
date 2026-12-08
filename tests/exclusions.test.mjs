import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUpdateQueue, syncData } from '../scripts/sync-github-data.mjs';
import { historyCoverage } from '../scripts/fill-star-history.mjs';
import { assembleSnapshot } from '../src/data/github-data.js';
import { EXCLUDED_REPOSITORIES, isExcludedRepository } from '../src/data/repository-exclusions.js';

const NOW = '2026-09-28T08:00:00.000Z';
const OLD = '2026-09-24T08:00:00.000Z';
const excluded = EXCLUDED_REPOSITORIES[0];
const project = (fullName, githubId, overrides = {}) => ({
  fullName, githubId, fetchedAt: OLD, stars: 100, availability: 'available',
  createdAt: '2026-06-12T13:49:36Z', weekAdded: null, monthAdded: null, activityWindowEnd: null, ...overrides,
});

test('永久排除同时按稳定 ID 与仓库全名匹配', () => {
  assert.equal(isExcludedRepository(excluded.fullName.toUpperCase()), true);
  assert.equal(isExcludedRepository({ fullName: 'renamed/repository', githubId: excluded.githubId }), true);
  assert.equal(isExcludedRepository({ fullName: 'owner/normal', githubId: 42 }), false);
});

test('排除项不进入元数据刷新队列，也不进入历史覆盖与看板快照', () => {
  const rows = [project(excluded.fullName, excluded.githubId), project('owner/normal', 42)];
  const queue = buildUpdateQueue(rows, NOW);
  assert.deepEqual(queue.map(repo => repo.fullName), ['owner/normal']);

  const coverage = historyCoverage(rows, { repositories: {}, status: {} }, Date.parse(NOW));
  assert.equal(coverage.report.available, 1);

  const assembled = assembleSnapshot(rows, { now: Date.parse(NOW) });
  assert.deepEqual(assembled.projects.map(row => row.fullName), ['owner/normal']);
});

test('采集器从注册表移除排除项，且不会向它发请求', async () => {
  const seen = [];
  const snapshot = { schemaVersion: 1, projects: [project(excluded.fullName, excluded.githubId), project('owner/normal', 42)] };
  const result = await syncData({ snapshot, discover: false, now: () => NOW, budget: 10,
    fetchImpl: async url => {
      const path = new URL(url).pathname;
      seen.push(path);
      assert.ok(!path.includes(excluded.fullName));
      return new Response(JSON.stringify({ id: 42, full_name: 'owner/normal', name: 'normal', private: false, visibility: 'public',
        description: 'Actual description', stargazers_count: 120, forks_count: 20, open_issues_count: 3,
        license: { spdx_id: 'MIT' }, topics: [], language: 'JavaScript', created_at: '2026-06-12T13:49:36Z',
        pushed_at: '2026-09-27T13:00:00Z', updated_at: '2026-09-28T07:30:00Z' }), { status: 200 });
    } });
  assert.deepEqual(seen, ['/repos/owner/normal']);
  assert.deepEqual(result.snapshot.projects.map(row => row.fullName), ['owner/normal']);
  assert.equal(result.snapshot.sync.refreshed, 1);
});
