import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { atomicWriteJson, acquireSyncLock, releaseSyncLock, buildUpdateQueue, discoveryQueries, openPrimaryStore, parseArguments,
  recordDailySample, syncData, toSnapshotProject, translateDescriptions, writeDataManifest } from '../scripts/sync-github-data.mjs';
import { DATA_FILES } from '../src/data/pulse-store.mjs';
import { calculateGrowth } from '../src/data/history.js';
import { CATEGORY_VERSION } from '../src/data/github-data.js';

const require = createRequire(import.meta.url);
let sqliteAvailable = true;
try { require('node:sqlite'); } catch { sqliteAvailable = false; }
const skipSqlite = sqliteAvailable ? false : 'node:sqlite 需要 Node 22.13+';

const NOW = '2026-09-28T08:00:00.000Z';
const OLD = '2026-09-24T08:00:00.000Z';
const fixtureIds = new Map();
const repository = (name, stars = 120) => ({ id: fixtureIds.get(name) || (fixtureIds.set(name, fixtureIds.size + 1), fixtureIds.get(name)), full_name: name, name: name.split('/')[1],
  private: false, visibility: 'public', description: 'Actual description', stargazers_count: stars,
  forks_count: 20, open_issues_count: 3, license: { spdx_id: 'MIT' }, topics: ['tools'],
  language: 'JavaScript', created_at: '2024-06-12T13:49:36Z',
  pushed_at: '2026-09-27T13:00:00Z', updated_at: '2026-09-28T07:30:00Z' });
const project = (fullName, fetchedAt = null) => ({ fullName, fetchedAt, stars: 100, availability: 'available' });
const registry = (projects) => ({ schemaVersion: 1, fetchedAt: OLD, projects });
const response = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const options = (snapshot, overrides = {}) => ({ snapshot, discover: false, now: () => NOW, ...overrides });

test('元数据实时剩余到达保留值即停并传递重置时间，不把核心预留量套到搜索桶', async () => {
  const reset = Date.parse(NOW) + 600000;
  const calls = [];
  const result = await syncData(options(registry([project('a/one'), project('a/two')]), {
    coreReserve: 100,
    fetchImpl: async url => {
      calls.push(url);
      return response(repository('a/one'), 200, { 'x-ratelimit-remaining': '100', 'x-ratelimit-reset': String(reset / 1000) });
    },
  }));
  assert.equal(calls.length, 1);
  assert.equal(Date.parse(result.snapshot.sync.retryAfter), reset);
  const search = await syncData(options({ ...registry([]), rateLimits: { search: { remaining: 20, resetAt: new Date(reset).toISOString() } } }, {
    discover: true, coreReserve: 100, budget: 1, fetchImpl: async () => response({ items: [] }),
  }));
  assert.equal(search.snapshot.sync.requests, 1);
});

test('same-day samples update their closing value but retain prior UTC day baselines', () => {
  const old = { 'owner/repo': { '2026-09-27': 100 } };
  const first = recordDailySample(old, 'owner/repo', 110, '2026-09-28T01:00:00Z');
  const second = recordDailySample(first, 'owner/repo', 125, '2026-09-28T20:00:00Z');
  assert.deepEqual(calculateGrowth(second['owner/repo'], 125, NOW), { todayStars: 25, weekStars: null, monthStars: null });
  assert.equal(second['owner/repo']['2026-09-27'], 100);
  assert.equal(old['owner/repo']['2026-09-28'], undefined);
});

test('定向业务种子只在关闭发现时补采白名单，不消耗其他待复核候选', async () => {
  const seen = [];
  const snapshot = { ...registry([]), discoveryQueue: [{ fullName: 'other/waiting' }] };
  const result = await syncData(options(snapshot, {
    discover: false, limit: 0, budget: 5, seedRepositories: [{ fullName: 'seed/live' }],
    fetchImpl: async (url) => { seen.push(new URL(url).pathname); return response(repository('seed/live')); },
  }));
  assert.deepEqual(seen, ['/repos/seed/live']);
  assert.ok(result.snapshot.projects.some(p => p.fullName === 'seed/live'));
  assert.ok(result.snapshot.discoveryQueue.some(p => p.fullName === 'other/waiting'));
});

test('补偿元数据只请求指定缺口，不消耗预算轮刷其他工程', async () => {
  const seen = [];
  const result = await syncData(options(registry([project('owner/a', OLD), project('owner/b', OLD)]), {
    metadataNames: ['owner/b'], fetchImpl: async url => { seen.push(new URL(url).pathname); return response(repository('owner/b')); },
  }));
  assert.deepEqual(seen, ['/repos/owner/b']);
  assert.equal(result.snapshot.projects.find(p => p.fullName === 'owner/a').fetchedAt, OLD);
  assert.equal(result.snapshot.projects.find(p => p.fullName === 'owner/b').fetchedAt, NOW);
});

test('长批元数据在中途保存可续跑检查点，已核验值和历史一致', async () => {
  const checkpoints = [];
  await syncData(options(registry([project('owner/a', OLD), project('owner/b', OLD)]), {
    checkpointEvery: 1, onCheckpoint: async state => checkpoints.push(structuredClone(state)),
    fetchImpl: async url => response(repository(new URL(url).pathname.slice(7))),
  }));
  assert.equal(checkpoints.length, 2);
  assert.equal(checkpoints[0].requests, 1);
  assert.equal(checkpoints[0].projects.filter(p => p.fetchedAt === NOW).length, 1);
  const changed = checkpoints[0].projects.find(p => p.fetchedAt === NOW);
  assert.equal(checkpoints[0].history[changed.fullName]['2026-09-28'], changed.stars);
  assert.equal(checkpoints[1].projects.filter(p => p.fetchedAt === NOW).length, 2);
});

test('UTC rollover uses yesterday, preserves negative growth, and never invents a 7/30-day baseline', () => {
  const history = recordDailySample({ 'owner/repo': { '2026-09-27': 100, '2026-09-21': 110, '2026-08-29': 120 } }, 'owner/repo', 95, NOW);
  assert.deepEqual(calculateGrowth(history['owner/repo'], 95, NOW), { todayStars: -5, weekStars: -15, monthStars: -25 });
  const next = recordDailySample(history, 'owner/repo', 98, '2026-09-29T00:01:00Z');
  assert.deepEqual(calculateGrowth(next['owner/repo'], 98, '2026-09-29'), { todayStars: 3, weekStars: null, monthStars: null });
});

test('case-variant history keys fold into the canonical current casing', () => {
  const old = {
    'aidanpark/openclaw-android': { '2026-10-18': 10 },
    'AidanPark/openclaw-android': { '2026-10-19': 12 },
  };
  const next = recordDailySample(old, 'AidanPark/openclaw-android', 15, '2026-10-20T01:00:00Z');
  assert.deepEqual(Object.keys(next), ['AidanPark/openclaw-android']);
  assert.deepEqual(next['AidanPark/openclaw-android'], { '2026-10-18': 10, '2026-10-19': 12, '2026-10-20': 15 });
});

test('metadata comes only from REST, including creation timestamp and unknown contributor count', () => {
  const actual = toSnapshotProject({ ...repository('vuejs/core'), created_at: '2018-06-12T13:49:36Z' }, NOW, { createdAt: '2013-07-29', contributors: 999, descriptionSource: 'legacy-editorial' });
  assert.equal(actual.createdAt, '2018-06-12T13:49:36.000Z');
  assert.equal(actual.pushedAt, '2026-09-27T13:00:00.000Z');
  assert.equal(actual.contributors, null);
  assert.equal(actual.descriptionSource, 'github-rest');
  assert.equal(actual.fetchedAt, NOW);
  assert.equal(toSnapshotProject({ ...repository('a/b'), license: null }, NOW).license, null);
  assert.throws(() => toSnapshotProject({ full_name: 'a/b' }, NOW), /star count/);
});

test('metadata refresh stores current classification and secondary domain tags', () => {
  const actual = toSnapshotProject({
    ...repository('morluto/rea'), language: 'TypeScript',
    description: 'Reverse engineer anything with agents, from app behavior down to native binaries.',
    topics: ['agent-skills', 'ai-agents', 'binary-analysis', 'claude-code', 'cli', 'developer-tools', 'llm', 'mcp', 'reverse-engineering', 'static-analysis'],
  }, NOW);
  assert.equal(actual.category, 'ai');
  assert.equal(actual.categoryVersion, CATEGORY_VERSION);
  assert.ok(actual.categoryTags.includes('security'));
  assert.ok(actual.categoryTags.includes('developer-tools'));
});

test('元数据缺 ID 保留已知身份，不同有效 ID 不继承本地注解', () => {
  const previous = { githubId: 999, description: 'Actual description', descriptionZh: '旧译文', categoryOverride: 'tools' };
  const missingId = { ...repository('owner/repo'), id: undefined };
  assert.equal(toSnapshotProject(missingId, NOW, previous).githubId, 999);
  const replacement = toSnapshotProject({ ...repository('owner/repo'), id: 1000 }, NOW, previous);
  assert.equal(replacement.githubId, 1000);
  assert.equal(replacement.descriptionZh, null);
  assert.equal(replacement.categoryOverride, undefined);
});

test('采集推送历史按原采样时间核验，改名保留，不同身份与未核验候选不继承', async () => {
  const previous = { ...project('owner/original', OLD), githubId: 1200, pushedAt: '2026-09-24T07:00:00Z',
    pushHistory: ['2026-09-24T03:00:00Z', '2026-09-21T16:00:00Z', '2026-09-21T15:59:59Z', '2026-09-25T12:00:00Z'] };
  const data = { ...repository('owner/renamed'), id: previous.githubId };
  const expected = ['2026-09-27T13:00:00.000Z', '2026-09-24T07:00:00.000Z', '2026-09-21T16:00:00.000Z'];
  assert.deepEqual(toSnapshotProject(data, NOW, previous).pushHistory, expected);
  const synced = await syncData(options(registry([previous]), { fetchImpl: async () => response(data) }));
  assert.equal(synced.snapshot.projects.length, 1);
  const [current] = synced.snapshot.projects;
  assert.equal(current.fullName, data.full_name);
  assert.equal(current.pushedAt, expected[0]);
  assert.deepEqual(current.pushHistory, expected);
  assert.deepEqual(toSnapshotProject({ ...data, pushed_at: '2026-09-27T14:00:00Z' }, NOW, current).pushHistory,
    ['2026-09-27T14:00:00.000Z', ...expected.slice(1)]);
  assert.equal(toSnapshotProject({ ...data, id: 1300 }, NOW, current).pushHistory, undefined);
  for (const candidate of [{ ...previous, availability: 'unverified' }, { ...previous, fetchedAt: null }]) {
    assert.equal(toSnapshotProject(data, NOW, candidate).pushHistory, undefined);
  }
  assert.deepEqual(toSnapshotProject({ ...data, pushed_at: '2026-09-29T00:00:00Z' }, NOW, previous).pushHistory, expected.slice(1));
});

test('successive limited runs resume at the oldest successful sample instead of restarting', async () => {
  const called = [];
  const fetchImpl = async (url) => { const name = new URL(url).pathname.slice(7); called.push(name); return response(repository(name)); };
  const first = await syncData(options(registry([project('owner/a'), project('owner/b')]), { limit: 1, fetchImpl }));
  const second = await syncData(options(first.snapshot, { history: first.history, limit: 1, fetchImpl }));
  assert.deepEqual(called, ['owner/a', 'owner/b']);
  assert.equal(second.snapshot.coverage.pending, 0);
  assert.equal(second.history['owner/a']['2026-09-28'], 120);
  assert.equal(second.history['owner/b']['2026-09-28'], 120);
});

test('unknown metadata is prioritized only when successful sampling times tie', () => {
  const sorted = buildUpdateQueue([{ ...project('owner/a'), createdAt: OLD }, project('owner/z'),
    project('owner/new', NOW)], NOW);
  assert.deepEqual(sorted.map((p) => p.fullName), ['owner/z', 'owner/a', 'owner/new']);
});

test('hot history and 24h-boundary pushes boost queue priority over plain staleness', () => {
  const hotWeeks = Array.from({ length: 6 }, (_, i) => ({
    week: (Date.parse('2026-09-27T00:00:00Z') - i * 7 * 86400000) / 1000, total: 140, days: Array(7).fill(20) }));
  const activity = { repositories: { 'owner/hot': { source: 'github-star-history', fetchedAt: NOW, weeks: hotWeeks } } };
  const rows = [
    project('owner/stale', '2026-09-27T02:00:00.000Z'), // 30h stale, no boost
    { ...project('owner/hot', NOW), createdAt: '2020-01-01T00:00:00Z' }, // fresh but hot (+48)
    { ...project('owner/boundary', NOW), pushedAt: '2026-09-27T14:00:00.000Z' }, // push 18h old (+24)
    project('owner/fresh', '2026-09-28T04:00:00.000Z'), // 4h stale, no boost
  ];
  assert.deepEqual(buildUpdateQueue(rows, NOW, { activity }).map((p) => p.fullName),
    ['owner/hot', 'owner/stale', 'owner/boundary', 'owner/fresh']);
  // Without activity data the hot repository loses its boost; the boundary boost stays.
  assert.deepEqual(buildUpdateQueue(rows, NOW).map((p) => p.fullName),
    ['owner/stale', 'owner/boundary', 'owner/fresh', 'owner/hot']);
});

test('历史404优先复核仓库可用性，成功复核后不反复占用队首', () => {
  const until = new Date(Date.parse(NOW) + 7 * 86400000).toISOString();
  const activity = { repositories: {}, status: { historyUnavailable: { 'owner/check': until, 'owner/verified': until, 'owner/cooling': until } } };
  const rows = [project('owner/never'), project('owner/check', OLD),
    project('owner/verified', '2026-09-28T08:00:01Z'),
    { ...project('owner/cooling', OLD), nextRetryAt: until }];
  const queue = buildUpdateQueue(rows, NOW, { activity });
  assert.equal(queue[0].fullName, 'owner/check');
  assert.equal(queue[1].fullName, 'owner/never');
  assert.equal(queue.some(p => p.fullName === 'owner/cooling'), false);
});

test('历史404不会直接排除工程，仓库接口404后才标记不可用', async () => {
  const until = new Date(Date.parse(NOW) + 7 * 86400000).toISOString();
  const activity = { schemaVersion: 1, repositories: {}, status: { historyUnavailable: { 'owner/check': until } } };
  for (const status of [200, 404]) {
    const calls = [];
    const result = await syncData(options(registry([project('owner/never'), project('owner/check', OLD)]), {
      activity, limit: 1, fetchImpl: async url => { calls.push(new URL(url).pathname); return response(repository('owner/check'), status); },
    }));
    assert.deepEqual(calls, ['/repos/owner/check']);
    assert.equal(result.snapshot.projects.find(p => p.fullName === 'owner/check').availability, status === 404 ? 'unavailable' : 'available');
  }
});

test('recently sampled low-star repositories yield queue capacity to higher stars', () => {
  const rows = [
    { ...project('owner/low-fresh', '2026-09-28T04:00:00.000Z'), stars: 100 }, // 4h stale, demoted
    { ...project('owner/high-fresh', '2026-09-28T04:00:00.000Z'), stars: 5000 }, // 4h stale, keeps place
    { ...project('owner/low-stale', '2026-09-25T04:00:00.000Z'), stars: 100 }, // 76h stale, past the interval
    project('owner/never'), // never sampled: maximal staleness, never demoted
  ];
  assert.deepEqual(buildUpdateQueue(rows, NOW).map((p) => p.fullName),
    ['owner/never', 'owner/low-stale', 'owner/high-fresh', 'owner/low-fresh']);
});

test('failed repositories keep their last successful timestamps; successes still persist', async () => {
  const source = registry([project('owner/a', OLD), project('owner/b', OLD)]);
  const result = await syncData(options(source, { history: { 'owner/a': { '2026-09-24': 100 } },
    fetchImpl: async (url) => url.endsWith('/a') ? response({}, 503) : response(repository('owner/b', 150)) }));
  assert.equal(result.exitCode, 0);
  assert.equal(result.snapshot.sync.result, 'partial');
  assert.equal(result.snapshot.projects.find((p) => p.fullName === 'owner/a').fetchedAt, OLD);
  assert.equal(result.snapshot.projects.find((p) => p.fullName === 'owner/b').fetchedAt, NOW);
  assert.equal(result.history['owner/a']['2026-09-28'], undefined);
  assert.equal(result.history['owner/b']['2026-09-28'], 150);
  assert.match(result.snapshot.warnings[0], /503/);
});

test('total failure returns nonzero and preserves prior collection time and history', async () => {
  const history = { 'owner/repo': { '2026-09-24': 100 } };
  const result = await syncData(options(registry([project('owner/repo', OLD)]), { history,
    fetchImpl: async () => response({}, 503) }));
  assert.equal(result.exitCode, 1);
  assert.equal(result.snapshot.fetchedAt, OLD);
  assert.deepEqual(result.history, history);
  assert.equal(result.snapshot.sync.result, 'failed');
});

test('an upstream outage stops after five consecutive failures and retains earlier success', async () => {
  let calls = 0;
  const result = await syncData(options(registry(Array.from({ length: 20 }, (_, i) => project(`owner/repo-${String(i).padStart(2, '0')}`))), {
    fetchImpl: async (url) => { calls += 1; return calls === 1 ? response(repository('owner/repo-00')) : response({}, 503); } }));
  assert.equal(calls, 6);
  assert.equal(result.exitCode, 0);
  assert.equal(result.snapshot.sync.refreshed, 1);
  assert.equal(result.snapshot.sync.result, 'partial');
  assert.equal(result.history['owner/repo-00']['2026-09-28'], 120);
});

test('expired execution budget stops before issuing a request and does not advance sampling time', async () => {
  const result = await syncData(options(registry([project('owner/repo', OLD)]), { maxRuntimeMs: 0,
    fetchImpl: async () => { throw new Error('must not request'); } }));
  assert.equal(result.snapshot.sync.requests, 0);
  assert.equal(result.snapshot.fetchedAt, OLD);
  assert.equal(result.exitCode, 1);
});

test('404 excludes repositories and prevents repeated requests to the unavailable item', async () => {
  const result = await syncData(options(registry([project('owner/gone', OLD)]), { fetchImpl: async () => response({}, 404) }));
  assert.equal(result.snapshot.projects[0].availability, 'unavailable');
  assert.equal(result.snapshot.projects[0].accessIssue, 'not-found');
  assert.equal(result.snapshot.projects[0].fetchedAt, OLD);
  assert.equal(result.snapshot.coverage.unavailable, 1);
  assert.equal(buildUpdateQueue(result.snapshot.projects, NOW).length, 0);
  assert.equal(result.exitCode, 1);
});

test('明确的访问屏蔽隐藏仓库七天，保留成功采样，只记录受信的屏蔽原因', async () => {
  const name = 'owner/blocked';
  for (const reason of ['tos', 'untrusted detail']) {
    const result = await syncData(options(registry([{ ...project(name, OLD), githubId: 101 }]), {
      history: { [name]: { '2026-09-24': 100 } },
      fetchImpl: async () => response({ message: 'Repository access blocked', block: { reason } }, 403,
        { 'x-ratelimit-remaining': '4995' }),
    }));
    const [item] = result.snapshot.projects;
    assert.equal(item.availability, 'unavailable');
    assert.equal(item.accessIssue, 'blocked');
    assert.equal(item.accessReason, reason === 'tos' ? reason : undefined);
    assert.match(item.lastError, /403.*Repository access blocked/);
    assert.equal(item.fetchedAt, OLD);
    assert.equal(result.history[name]['2026-09-24'], 100);
    assert.equal(Date.parse(item.nextRetryAt), Date.parse(NOW) + 7 * 86400000);
    assert.equal(result.snapshot.sync.unavailable, 1);
    assert.equal(result.snapshot.sync.failures, 0);
    assert.equal(result.snapshot.sync.retryAfter, null);
    assert.ok(!JSON.stringify(result).includes('untrusted detail'));
  }
});

test('到期后按 ID 复核，改名恢复时两类历史随迁并解除旧冷却', async () => {
  const old = 'owner/blocked', current = 'new-owner/recovered';
  const later = '2026-09-29T00:00:00Z';
  const previous = { ...project(old, OLD), githubId: 101, availability: 'unavailable',
    accessIssue: 'blocked', accessReason: 'tos', lastAttemptAt: OLD, nextRetryAt: NOW };
  const calls = [];
  const result = await syncData(options(registry([previous]), {
    history: { [old]: { '2026-09-24': 100 } },
    activity: { repositories: { [old]: { githubId: 101, source: 'github-star-history', fetchedAt: OLD, weeks: [] } },
      status: { historyUnavailable: { [old]: later }, historyAttempts: { [old]: { at: OLD, retryAfter: later } } } },
    fetchImpl: async url => { calls.push(new URL(url).pathname); return response({ ...repository(current), id: 101 }); },
  }));
  assert.deepEqual(calls, ['/repositories/101']);
  const [restored] = result.snapshot.projects;
  assert.equal(restored.fullName, current);
  assert.equal(restored.availability, 'available');
  assert.equal(restored.accessIssue, undefined);
  assert.equal(restored.accessReason, undefined);
  assert.equal(restored.nextRetryAt, null);
  assert.deepEqual(result.history[current], { '2026-09-24': 100, '2026-09-28': 120 });
  assert.equal(result.starActivity.repositories[current].fetchedAt, OLD);
  assert.deepEqual(result.starActivity.status.historyUnavailable, {});
  assert.deepEqual(result.starActivity.status.historyAttempts, {});
});

test('仓库 404 后按原 ID 复核，身份不符或无公开性证明不能恢复', async () => {
  const name = 'owner/gone';
  const previous = { ...project(name, OLD), githubId: 101, availability: 'unavailable', accessIssue: 'not-found', nextRetryAt: NOW };
  for (const overrides of [{ id: 102 }, { id: 101, private: undefined, visibility: undefined }]) {
    const calls = [];
    const result = await syncData(options(registry([previous]), {
      fetchImpl: async url => { calls.push(new URL(url).pathname); return response({ ...repository(name), ...overrides }); },
    }));
    assert.deepEqual(calls, ['/repositories/101']);
    assert.equal(result.snapshot.projects[0].availability, 'unavailable');
    assert.equal(result.snapshot.projects[0].githubId, 101);
    assert.equal(result.snapshot.sync.refreshed, 0);
  }
});

test('搜索旧索引不能恢复屏蔽的 ID，同名新 ID 仍能独立收录', async () => {
  const name = 'owner/blocked';
  const previous = { ...project(name, OLD), githubId: 101, availability: 'unavailable', accessIssue: 'blocked' };
  for (const id of [101, 102]) {
    const result = await syncData(options(registry([previous]), {
      discover: true, limit: 0, budget: 1, history: { [name]: { '2026-09-24': 100 } },
      fetchImpl: async () => response({ total_count: 1, items: [{ ...repository(name), id }] }),
    }));
    const [item] = result.snapshot.projects;
    assert.equal(item.githubId, id);
    assert.equal(item.availability, id === 101 ? 'unavailable' : 'available');
    assert.equal(result.history[name]['2026-09-24'], id === 101 ? 100 : undefined);
  }
});

test('authoritative rate-limit headers stop requests, and the next reset resumes pending repositories', async () => {
  const calls = [];
  const first = await syncData(options(registry([project('owner/a'), project('owner/b')]), {
    fetchImpl: async (url) => { calls.push(url); return response(repository('owner/a'), 200, {
      'x-ratelimit-remaining': '5', 'x-ratelimit-reset': String(Date.parse(NOW) / 1000 + 3600), 'x-ratelimit-resource': 'core' }); } }));
  assert.equal(calls.length, 1);
  assert.equal(first.snapshot.sync.result, 'partial');
  const paused = await syncData(options(first.snapshot, { fetchImpl: async () => { throw new Error('must not request'); } }));
  assert.equal(paused.snapshot.sync.requests, 0);
  assert.equal(paused.exitCode, 1);
  const resumed = await syncData(options(first.snapshot, { now: () => '2026-09-28T10:00:00Z', history: first.history, limit: 1,
    fetchImpl: async (url) => { assert.ok(url.endsWith('/owner/b')); return response(repository('owner/b')); } }));
  assert.equal(resumed.snapshot.sync.refreshed, 1);
});

test('secondary-rate-limit retry-after stops immediately and survives the next run', async () => {
  let calls = 0;
  const first = await syncData(options(registry([project('owner/a'), project('owner/b')]), {
    fetchImpl: async () => { calls += 1; return response({}, 429, { 'retry-after': '120' }); } }));
  const second = await syncData(options(first.snapshot, { fetchImpl: async () => { calls += 1; return response({}); } }));
  assert.equal(calls, 1);
  assert.equal(second.exitCode, 1);
  assert.equal(second.snapshot.sync.requests, 0);
});

test('单个仓库 403 而额度仍充足时只冷却该仓库，不中止整轮元数据采集', async () => {
  const calls = [];
  const result = await syncData(options(registry([project('owner/a'), project('owner/b')]), {
    fetchImpl: async url => {
      calls.push(new URL(url).pathname);
      return url.endsWith('/owner/a')
        ? response({}, 403, { 'x-ratelimit-remaining': '4995', 'x-ratelimit-reset': String(Date.parse(NOW) / 1000 + 3600), 'x-ratelimit-resource': 'core' })
        : response(repository('owner/b'));
    } }));
  assert.deepEqual(calls, ['/repos/owner/a', '/repos/owner/b']); // 被拒仓库不拖停整轮
  assert.equal(result.snapshot.sync.refreshed, 1);
  assert.equal(result.snapshot.sync.retryAfter, null);           // 未写全局退避
  const cooled = result.snapshot.projects.find(p => p.fullName === 'owner/a');
  assert.equal(cooled.availability, 'available');                // 失败不覆盖已成功的可用状态
  assert.match(cooled.lastError, /403/);
  assert.ok(Date.parse(cooled.nextRetryAt) > Date.parse(NOW));    // 只冷却这一个仓库
  assert.equal(cooled.fetchedAt, null);                          // 不伪造采样时刻
});

test('五个永久被封的仓库不会拖停整轮元数据采集', async () => {
  const names = ['owner/a', 'owner/b', 'owner/c', 'owner/d', 'owner/e', 'owner/f'];
  const blocked = { 'owner/a': 403, 'owner/b': 403, 'owner/c': 451, 'owner/d': 451, 'owner/e': 403 };
  const result = await syncData(options(registry(names.map(n => project(n))), {
    fetchImpl: async url => {
      const name = new URL(url).pathname.replace('/repos/', '');
      const status = blocked[name];
      return status ? response({}, status, { 'x-ratelimit-remaining': '4800', 'x-ratelimit-reset': String(Date.parse(NOW) / 1000 + 3600) })
        : response(repository('owner/f'));
    } }));
  assert.equal(result.snapshot.sync.requests, 6);                // 六项全部尝试，没有第五次就停机
  assert.equal(result.snapshot.sync.refreshed, 1);
  assert.equal(result.snapshot.sync.unavailable, 2);             // 451 视为永久不可用
  const forbidden = result.snapshot.projects.find(p => p.fullName === 'owner/a');
  assert.equal(forbidden.availability, 'available');             // 403 保留可用性
  assert.equal(forbidden.lastError, 'HTTP 403');
  assert.ok(Date.parse(forbidden.nextRetryAt) > Date.parse(NOW) + 6 * 86400000); // 冷却七天
  assert.equal(result.snapshot.projects.find(p => p.fullName === 'owner/c').availability, 'unavailable');
});

test('元数据阶段识别无 Retry-After 的次级限流并停机，不当成单仓库失败', async () => {
  const calls = [];
  const body = JSON.stringify({ message: 'You have exceeded a secondary rate limit.' });
  const result = await syncData(options(registry([project('owner/a'), project('owner/b')]), {
    fetchImpl: async url => {
      calls.push(new URL(url).pathname);
      return new Response(body, { status: 403, headers: { 'x-ratelimit-remaining': '4800', 'x-ratelimit-reset': String(Date.parse(NOW) / 1000 + 3600) } });
    } }));
  assert.deepEqual(calls, ['/repos/owner/a']);   // 首个次级限流即停机，不连发
  assert.equal(result.snapshot.sync.refreshed, 0);
  assert.ok(Date.parse(result.snapshot.sync.retryAfter) > Date.parse(NOW));
  assert.equal(result.snapshot.projects[0].nextRetryAt, undefined);
  assert.equal(result.snapshot.projects[0].availability, 'available');
});

test('harvest splits star bands over the page cap and fully paginates each slice', async () => {
  const searches = [];
  // NOW is 2026-09-28, so the scope query must start at 2023-09-28.
  const counts = { 'stars:>=1000': 1500, 'stars:1000..1999': 800, 'stars:>=2000': 700 };
  const result = await syncData(options(registry([project('known/repo')]), {
    harvest: true, discover: false, limit: 0, budget: 100, harvestDelayMs: 0,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      const query = parsed.searchParams.get('q');
      searches.push(query);
      const stars = query.match(/stars:[^\s]+/)[0];
      const total = counts[stars] ?? 0;
      if (parsed.searchParams.get('per_page') === '1') return response({ total_count: total, incomplete_results: false, items: [] });
      const page = Number(parsed.searchParams.get('page'));
      const start = (page - 1) * 100;
      const items = Array.from({ length: Math.max(0, Math.min(100, total - start)) },
        (_, i) => repository(`harvest/${stars.replace(/\D+/g, '-')}-${start + i}`));
      return response({ total_count: total, incomplete_results: false, items });
    } }));
  assert.equal(result.snapshot.projects.length, 1 + 800 + 700);
  assert.ok(searches.every((q) => q.includes('created:>=2023-09-28') && q.includes('is:public')));
  assert.equal(result.snapshot.coverage.harvest.minStars, 1000);
  assert.equal(result.snapshot.coverage.harvest.fetched, 1500);
  assert.equal(result.snapshot.coverage.harvest.bands.length, 2);
  assert.ok(result.snapshot.coverage.harvest.bands.every((b) => !b.truncated));
  assert.equal(result.history['harvest/-1000-1999-0']['2026-09-28'], 120);
});

test('harvest flags an unsplittable over-cap band as truncated and skips out-of-scope items', async () => {
  // Every band containing star value 1000 reports 1500: recursion bottoms out
  // at the single-value band, which cannot be split further.
  const result = await syncData(options(registry([project('known/repo')]), {
    harvest: true, discover: false, limit: 0, budget: 100, harvestDelayMs: 0,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      const query = parsed.searchParams.get('q');
      const stars = query.match(/stars:[^\s]+/)[0];
      const covers1000 = />=1000/.test(stars) || (() => { const m = stars.match(/stars:(\d+)(?:\.\.(\d+))?/);
        return m && Number(m[1]) <= 1000 && (m[2] === undefined || Number(m[2]) >= 1000); })();
      const total = covers1000 ? 1500 : 0;
      if (parsed.searchParams.get('per_page') === '1') return response({ total_count: total, incomplete_results: false, items: [] });
      const page = Number(parsed.searchParams.get('page'));
      const items = Array.from({ length: 100 }, (_, i) => repository(`dense/r-${(page - 1) * 100 + i}`));
      items.push({ ...repository('ghost/ancient'), created_at: '2010-01-01T00:00:00Z' });
      return response({ total_count: total, incomplete_results: false, items });
    } }));
  const harvest = result.snapshot.coverage.harvest;
  const dense = harvest.bands.find((b) => b.stars === 'stars:1000');
  assert.ok(dense && dense.truncated);
  assert.equal(dense.fetched, 1000); // page cap 10 x 100
  assert.ok(!result.snapshot.projects.some((p) => p.fullName === 'ghost/ancient'));
  assert.ok(result.snapshot.warnings.some((w) => w.includes('truncat') || w.includes('dense') || w.includes('stars:1000')));
});

test('CLI parses --harvest and --harvest-min', () => {
  assert.deepEqual(parseArguments(['--harvest']).harvest, true);
  assert.equal(parseArguments(['--harvest']).harvestMinStars, 1000);
  assert.equal(parseArguments(['--harvest', '--harvest-min', '500']).harvestMinStars, 500);
  assert.equal(parseArguments([]).harvest, false);
});

test('分层打捞受新增上限约束，超出项保留候选队列，下一轮复核后继续入池', async () => {
  const first = await syncData(options(registry([project('known/repo', OLD)]), {
    harvest: true, harvestDelayMs: 0, limit: 0, budget: 10, maxNewRepositories: 2,
    fetchImpl: async url => new URL(url).searchParams.get('per_page') === '1'
      ? response({ total_count: 100, items: [] })
      : response({ total_count: 100, items: Array.from({ length: 100 }, (_, i) => repository(`deferred/r${i}`)) }),
  }));
  assert.equal(first.snapshot.projects.length, 3);
  assert.equal(first.snapshot.discoveryQueue.length, 98);
  assert.equal(first.snapshot.coverage.discoveryAdmission.admitted, 2);
  assert.equal(first.snapshot.coverage.harvest.admissionPaused, true);
  assert.equal(first.snapshot.coverage.harvest.completedAt, null);
  const calls = [];
  const second = await syncData(options(first.snapshot, { history: first.history, discover: true, maxNewRepositories: 2, limit: 0, budget: 10,
    fetchImpl: async url => { const path = new URL(url).pathname; calls.push(path); return response(repository(path.slice(7))); },
  }));
  assert.equal(second.snapshot.projects.length, 5);
  assert.equal(second.snapshot.discoveryQueue.length, 96);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(p => p.startsWith('/repos/')));
});

test('暂停发现时保留待入池候选，不偷偷扩大正式样本', async () => {
  const result = await syncData(options({ ...registry([project('known/repo', OLD)]), discoveryQueue: [{ fullName: 'waiting/repo', createdAt: '2026-01-01T00:00:00Z' }] }, {
    discover: true, harvest: true, maxNewRepositories: 0, limit: 1, budget: 10,
    fetchImpl: async url => { assert.ok(!url.includes('/search/')); return response(repository('known/repo')); },
  }));
  assert.equal(result.snapshot.projects.length, 1);
  assert.equal(result.snapshot.discoveryQueue.length, 1);
  assert.equal(result.snapshot.coverage.queuedCandidates, 1);
});

test('同名不同身份以替换方式修复收录，零新增预算不应留下旧身份', async () => {
  const old = { ...project('reused/repo', OLD), githubId: 90001 };
  const result = await syncData(options(registry([old]), {
    maxNewRepositories: 0, limit: 1, budget: 1,
    fetchImpl: async () => response({ ...repository('reused/repo'), id: 90002 }),
  }));
  assert.equal(result.snapshot.projects[0].githubId, 90002);
  assert.equal(result.snapshot.discoveryQueue.length, 0);
  assert.equal(result.snapshot.coverage.discoveryAdmission.identityReplacements, 1);
  assert.equal(result.snapshot.coverage.discoveryAdmission.admitted, 0);
});

test('discovery pages all bounded periods, deduplicates repositories, and discloses truncation', async () => {
  const queries = [];
  const result = await syncData(options(registry([project('known/repo')]), { discover: true, discoveryPages: 2, limit: 1,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname.startsWith('/repos/')) return response(repository('known/repo'));
      const query = parsed.searchParams.get('q');
      const page = Number(parsed.searchParams.get('page'));
      queries.push([query, page]);
      if (query.includes('2026-09-24')) return response({ total_count: 250, incomplete_results: page === 2,
        items: Array.from({ length: 100 }, (_, i) => repository(`new/repo-${i + (page - 1) * 100}`)) });
      return response({ total_count: 1, incomplete_results: false, items: [repository('new/repo-0')] });
    } }));
  assert.equal(queries.length, 11);
  assert.ok(queries.every(([query]) => query.includes('is:public')));
  assert.equal(result.snapshot.projects.length, 201);
  assert.equal(result.snapshot.coverage.discovery[0].fetched, 200);
  assert.equal(result.snapshot.coverage.discovery[0].truncated, true);
  assert.equal(result.snapshot.coverage.discovery[0].incomplete, true);
  assert.equal(result.snapshot.coverage.exhaustive, false);
  assert.equal(result.history['new/repo-199']['2026-09-28'], 120);
});

test('private metadata is erased instead of being published with a public cache', async () => {
  const result = await syncData(options(registry([{ ...project('owner/repo', OLD), description: 'old', topics: ['old'] }]), {
    history: { 'owner/repo': { '2026-09-24': 100 } },
    activity: { repositories: { 'owner/repo': { source: 'github-star-history', fetchedAt: OLD, weeks: [] } },
      status: { historyAttempts: { 'owner/repo': { at: OLD } }, historyUnavailable: { 'owner/repo': NOW } } },
    fetchImpl: async () => response({ ...repository('owner/repo'), private: true, description: 'SECRET' }) }));
  assert.equal(result.snapshot.projects[0].availability, 'unavailable');
  assert.equal(result.snapshot.projects[0].description, '');
  assert.equal(result.snapshot.projects[0].stars, null);
  assert.equal(result.history['owner/repo'], undefined);
  assert.deepEqual(result.starActivity.repositories, {});
  assert.deepEqual(result.starActivity.status.historyAttempts, {});
  assert.deepEqual(result.starActivity.status.historyUnavailable, {});
  assert.ok(!JSON.stringify(result).includes('SECRET'));
});

test('redirected repository names merge history and remove stale registry aliases', async () => {
  const result = await syncData(options(registry([project('owner/old', OLD)]), {
    history: { 'owner/old': { '2026-09-27': 100 } }, fetchImpl: async () => response(repository('owner/new')) }));
  assert.deepEqual(result.snapshot.projects.map((p) => p.fullName), ['owner/new']);
  assert.equal(result.history['owner/new']['2026-09-27'], 100);
  assert.equal(result.history['owner/old'], undefined);
});

test('Search 发现同 ID 新名时立即去重并迁移两类历史', async () => {
  const old = { ...project('owner/old', OLD), githubId: 999, description: 'Actual description', descriptionZh: '已有译文' };
  const cachedActivity = { schemaVersion: 1, repositories: { 'owner/old': { source: 'github-star-history', fetchedAt: OLD, weeks: [] } }, status: {} };
  const result = await syncData(options(registry([old]), { discover: true, limit: 0, budget: 1,
    history: { 'owner/old': { '2026-09-27': 100 } }, activity: cachedActivity,
    fetchImpl: async () => response({ total_count: 1, items: [{ ...repository('owner/new'), id: 999 }] }) }));
  assert.deepEqual(result.snapshot.projects.map(p => p.fullName), ['owner/new']);
  assert.equal(result.snapshot.projects[0].descriptionZh, '已有译文');
  assert.equal(result.history['owner/new']['2026-09-27'], 100);
  assert.equal(result.history['owner/old'], undefined);
  assert.equal(result.starActivity.repositories['owner/new'].fetchedAt, OLD);
  assert.equal(result.starActivity.repositories['owner/old'], undefined);
});

test('采集启动在无请求预算时也修复已存在的同 ID 双记录', async () => {
  const result = await syncData(options(registry([
    { ...project('owner/old', OLD), githubId: 999 }, { ...project('owner/new', NOW), githubId: 999 },
  ]), { limit: 0, budget: 0, history: { 'owner/old': { '2026-09-27': 100 } } }));
  assert.deepEqual(result.snapshot.projects.map(p => p.fullName), ['owner/new']);
  assert.equal(result.history['owner/new']['2026-09-27'], 100);
});

test('atomic JSON publication leaves a complete replacement and no temporary file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'github-sync-test-'));
  try {
    const target = join(directory, 'snapshot.json');
    atomicWriteJson(target, { previous: true });
    atomicWriteJson(target, { projects: [project('owner/repo')] });
    assert.equal(JSON.parse(readFileSync(target, 'utf8')).projects[0].fullName, 'owner/repo');
    assert.deepEqual(readdirSync(directory), ['snapshot.json']);
  } finally { rmSync(directory, { recursive: true }); }
});

test('persisted translations prefer hot repositories and survive unchanged metadata refreshes', async () => {
  const hotWeeks = Array.from({ length: 6 }, (_, i) => ({
    week: (Date.parse('2026-09-27T00:00:00Z') - i * 7 * 86400000) / 1000, total: 140, days: Array(7).fill(20) }));
  const activity = { repositories: { 'owner/hot': { source: 'github-star-history', fetchedAt: NOW, weeks: hotWeeks } } };
  const repos = [
    { ...project('owner/cold', OLD), description: 'Cold tool', stars: 9999, availability: 'available', createdAt: '2020-01-01T00:00:00Z' },
    { ...project('owner/hot', OLD), description: 'Hot tool', stars: 5, availability: 'available', createdAt: '2020-01-01T00:00:00Z' },
  ];
  const translated = [];
  const result = await translateDescriptions(repos, { now: () => NOW, limit: 1, activity, fetchImpl: async (url) => {
    if (!String(url).includes('translate.googleapis.com')) return response({}, 503); // chain prefers Google; only record fallback hits
    translated.push(new URL(url).searchParams.get('q'));
    return response([[['热门工具', 'Hot tool']], null, 'en']);
  } });
  assert.deepEqual(translated, ['Hot tool']); // hot beats cold despite fewer stars
  assert.equal(result.translated, 1);
  assert.equal(repos[1].descriptionZh, '热门工具');
  const kept = toSnapshotProject({ ...repository('owner/hot'), description: 'Hot tool' }, NOW, repos[1]);
  assert.equal(kept.descriptionZh, '热门工具');
  const changed = toSnapshotProject({ ...repository('owner/hot'), description: 'Rewritten text' }, NOW, repos[1]);
  assert.equal(changed.descriptionZh, null);
});

test('translation queue orders hot repositories by weekly additions before total stars', async () => {
  const week = (amount) => Array.from({ length: 6 }, (_, i) => ({
    week: (Date.parse('2026-09-27T00:00:00Z') - i * 7 * 86400000) / 1000, total: amount, days: Array(7).fill(amount / 7) }));
  const activity = { repositories: {
    'owner/high-star-slower': { source: 'github-star-history', fetchedAt: NOW, weeks: week(140) },
    'owner/low-star-faster': { source: 'github-star-history', fetchedAt: NOW, weeks: week(7000) },
  } };
  const repos = [
    { ...project('owner/high-star-slower', OLD), description: 'Slower project', stars: 999999, availability: 'available', createdAt: '2020-01-01T00:00:00Z' },
    { ...project('owner/low-star-faster', OLD), description: 'Faster project', stars: 10, availability: 'available', createdAt: '2020-01-01T00:00:00Z' },
  ];
  const translated = [];
  await translateDescriptions(repos, { now: () => NOW, limit: 1, activity, fetchImpl: async (url) => {
    if (!String(url).includes('translate.googleapis.com')) return response({}, 503); // chain prefers Google; only record fallback hits
    translated.push(new URL(url).searchParams.get('q'));
    return response([[['更快项目', 'Faster project']], null, 'en']);
  } });
  assert.deepEqual(translated, ['Faster project']); // bigger weekly surge wins despite far fewer total stars
});

test('retranslate replaces non-Google persisted translations and records the provider', async () => {
  const repos = [
    { ...project('owner/google', OLD), description: 'Kept text', descriptionZh: '旧谷歌译文', descriptionZhProvider: 'google', availability: 'available' },
    { ...project('owner/legacy', OLD), description: 'Legacy text', descriptionZh: '旧机翻', descriptionZhProvider: 'mymemory', availability: 'available' },
    { ...project('owner/fresh', OLD), description: 'Fresh text', availability: 'available' },
  ];
  const seen = [];
  const result = await translateDescriptions(repos, { now: () => NOW, limit: 5, retranslate: true, fetchImpl: async (url) => {
    seen.push(String(url));
    return response([[['全新译文', 'x']], null, 'en']);
  } });
  assert.equal(result.translated, 2); // legacy retranslated + fresh translated
  assert.equal(repos[0].descriptionZh, '旧谷歌译文'); // Google translations survive retranslation runs untouched.
  assert.equal(repos[1].descriptionZh, '全新译文');
  assert.equal(repos[1].descriptionZhProvider, 'google');
  assert.equal(repos[2].descriptionZhProvider, 'google');
  assert.ok(seen.every((url) => url.includes('translate.googleapis.com')));
  assert.equal(parseArguments(['--retranslate']).retranslate, true);
  assert.equal(parseArguments([]).retranslate, false);
});

test('unchanged metadata keeps the translation provider, changed text clears it', () => {
  const previous = { ...project('owner/repo', OLD), description: 'Actual description', descriptionZh: '译文', descriptionZhProvider: 'google' };
  const kept = toSnapshotProject(repository('owner/repo'), NOW, previous);
  assert.equal(kept.descriptionZh, '译文');
  assert.equal(kept.descriptionZhProvider, 'google');
  const changed = toSnapshotProject({ ...repository('owner/repo'), description: 'Rewritten text' }, NOW, previous);
  assert.equal(changed.descriptionZh, null);
  assert.equal(changed.descriptionZhProvider, null);
});

test('translation pacing sleeps between requests so daily runs stay under provider limits', async () => {
  const repos = [
    { ...project('owner/one', OLD), description: 'First tool', availability: 'available' },
    { ...project('owner/two', OLD), description: 'Second tool', availability: 'available' },
    { ...project('owner/three', OLD), description: 'Third tool', availability: 'available' },
  ];
  const sleeps = [];
  const result = await translateDescriptions(repos, { now: () => NOW, limit: 3, delayMs: 400,
    sleepImpl: async (ms) => { sleeps.push(ms); },
    fetchImpl: async () => response([[['译文', 'x']], null, 'en']) });
  assert.equal(result.translated, 3);
  assert.deepEqual(sleeps, [400, 400]); // no sleep before the first request
  assert.equal(parseArguments(['--translate-delay', '400']).translateDelay, 400);
  assert.equal(parseArguments([]).translateDelay, 0);
  assert.throws(() => parseArguments(['--translate-delay', '-5']), /positive integer/);
});

test('translation service failure stops the batch and keeps originals for the next run', async () => {
  const repos = [{ ...project('owner/a', OLD), description: 'Alpha', availability: 'available' },
    { ...project('owner/b', OLD), description: 'Beta', availability: 'available' }];
  const result = await translateDescriptions(repos, { now: () => NOW, fetchImpl: async () => response({ responseStatus: 403, responseData: {} }) });
  assert.equal(result.translated, 0);
  assert.equal(result.stopped, true);
  assert.equal(repos[0].descriptionZh, undefined);
  assert.equal(parseArguments(['--no-translate']).translate, false);
  assert.equal(parseArguments(['--translate-limit', '5']).translateLimit, 5);
});

test('sync prunes repositories that aged out of the rolling three-year scope', async () => {
  // NOW is 2026-09-28, so the scope cutoff is 2023-09-28.
  const registryWithOld = registry([
    { ...project('owner/fresh', OLD), createdAt: '2024-01-01T00:00:00Z', availability: 'available' },
    { ...project('owner/aged-out', OLD), createdAt: '2022-05-01T00:00:00Z', availability: 'available' },
    { ...project('owner/unknown-age', OLD), createdAt: null, availability: 'available' },
  ]);
  const result = await syncData(options(registryWithOld, {
    history: { 'owner/aged-out': { '2026-09-27': 500 }, 'owner/fresh': { '2026-09-27': 100 },
      'ghost/repo': { '2026-09-27': 42 } }, // orphan history without a registry entry
    limit: 0, budget: 0, // no network: pruning happens before any request
  }));
  assert.deepEqual(result.snapshot.projects.map((p) => p.fullName), ['owner/fresh', 'owner/unknown-age']);
  assert.equal(result.history['owner/aged-out'], undefined);
  assert.equal(result.history['ghost/repo'], undefined);
  assert.equal(result.history['owner/fresh']['2026-09-27'], 100);
});

test('sync lock rejects live collectors beyond the old TTL and releases only its own claim', () => {
  const directory = mkdtempSync(join(tmpdir(), 'github-sync-lock-'));
  try {
    const lockPath = join(directory, 'sync.lock');
    assert.equal(acquireSyncLock(lockPath, { now: () => '2026-09-28T08:00:00.000Z' }), true);
    assert.equal(acquireSyncLock(lockPath, { now: () => '2026-09-28T08:05:00.000Z' }), false); // held by another run
    assert.equal(acquireSyncLock(lockPath, { now: () => '2026-09-28T08:45:00.000Z', isProcessAlive: () => true }), false);
    releaseSyncLock(lockPath);
    assert.equal(acquireSyncLock(lockPath, { now: () => '2026-09-28T08:46:00.000Z' }), true);
    releaseSyncLock(lockPath);
    assert.deepEqual(readdirSync(directory), []);
  } finally { rmSync(directory, { recursive: true }); }
});

test('sync lock recovers a dead legacy holder but never releases a replacement owner', () => {
  const directory = mkdtempSync(join(tmpdir(), 'github-sync-lock-'));
  try {
    const lockPath = join(directory, 'sync.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, acquiredAt: OLD }));
    assert.equal(acquireSyncLock(lockPath, { now: () => NOW, isProcessAlive: () => false }), true);
    assert.ok(JSON.parse(readFileSync(lockPath, 'utf8')).owner);
    writeFileSync(lockPath, JSON.stringify({ pid: 222, acquiredAt: NOW, owner: 'replacement' }));
    assert.equal(releaseSyncLock(lockPath), false);
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).owner, 'replacement');
  } finally { rmSync(directory, { recursive: true }); }
});

test('接管前重新检查锁，避免删除并发替换的活跃持有者', () => {
  const directory = mkdtempSync(join(tmpdir(), 'github-sync-lock-'));
  try {
    const lockPath = join(directory, 'sync.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, acquiredAt: OLD }));
    assert.equal(acquireSyncLock(lockPath, { now: () => NOW, isProcessAlive: () => {
      writeFileSync(lockPath, JSON.stringify({ pid: 222, acquiredAt: NOW, owner: 'concurrent' }));
      return false;
    } }), false);
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).owner, 'concurrent');
  } finally { rmSync(directory, { recursive: true }); }
});

test('CLI rejects malformed limits instead of silently skipping work', () => {
  assert.throws(() => parseArguments(['--limit', 'NaN']), /positive integer/);
  assert.throws(() => parseArguments(['--budget', '-1']), /positive integer/);
  assert.throws(() => parseArguments(['--discovery-pages', '11']), /at most 10/);
  assert.equal(parseArguments(['--no-discover', '--limit', '3', '--dry']).discover, false);
  assert.equal(discoveryQueries(NOW).length, 10);
  assert.equal(discoveryQueries(NOW).filter((q) => q.kind === 'surge').length, 3);
});

test('未设置 GITHUB_PULSE_STORE=sqlite 时采集器不打开数据库', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-primary-off-'));
  mkdirSync(join(root, 'src/data'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const warnings = [];
  assert.equal(await openPrimaryStore({ root, env: {}, warn: message => warnings.push(message) }), null);
  assert.equal(await openPrimaryStore({ root, env: { GITHUB_PULSE_STORE: 'json' }, warn: message => warnings.push(message) }), null);
  assert.deepEqual(warnings, []);
  assert.equal(existsSync(join(root, 'src/data/pulse.db')), false);
});

test('主存储打开失败或写入失败时只告警一次并整轮退回 JSON 模式', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-primary-fail-'));
  try {
    const openWarnings = [];
    assert.equal(await openPrimaryStore({ root, env: { GITHUB_PULSE_STORE: 'sqlite' }, warn: message => openWarnings.push(message),
      storeModule: { openPulseStore: async () => { throw new Error('boom'); } } }), null);
    assert.equal(openWarnings.length, 1);
    assert.match(openWarnings[0], /JSON only/);

    let writes = 0;
    const fake = { openPulseStore: async () => ({
      dbPath: 'fake.db',
      loadDatasets: () => null,
      saveSnapshot: () => { writes += 1; throw new Error('disk full'); },
      saveHistory: () => { writes += 1; },
      saveActivity: () => { writes += 1; },
      verifyJson: async () => ({ ok: true }),
      close: () => {},
    }) };
    const warnings = [];
    const primary = await openPrimaryStore({ root, env: { GITHUB_PULSE_STORE: 'sqlite' }, warn: message => warnings.push(message), storeModule: fake });
    assert.ok(primary);
    assert.equal(primary.seed({ snapshot: {}, history: {}, activity: {} }), false);
    assert.equal(primary.enabled, false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /seed failed.*disk full/);
    assert.equal(primary.saveHistory({}), false);
    assert.equal(primary.saveActivity({}), false);
    assert.equal(writes, 1, '降级后不再触达数据库');
    assert.equal(primary.load(), null);
    assert.equal(warnings.length, 1, '整轮只告警一次');
    primary.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('SQLite 主存储按数据集往返，保存一个数据集不影响其他数据集', { skip: skipSqlite }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-primary-roundtrip-'));
  mkdirSync(join(root, 'src/data'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const warnings = [];
  const primary = await openPrimaryStore({ root, env: { GITHUB_PULSE_STORE: 'sqlite' }, warn: message => warnings.push(message) });
  assert.ok(primary);
  t.after(() => primary.close());
  assert.equal(primary.load(), null, '空库必须回退 JSON');
  const snapshot = { schemaVersion: 1, fetchedAt: OLD, projects: [project('owner/a', OLD)] };
  const history = { 'owner/a': { '2026-09-27': 100 } };
  const activity = { schemaVersion: 1, repositories: {}, status: { requests: 0 } };
  assert.equal(primary.seed({ snapshot, history, activity }), true);
  assert.deepEqual(primary.load(), { snapshot, history, activity });
  primary.saveSnapshot({ ...snapshot, fetchedAt: NOW, projects: [] });
  const afterSnapshot = primary.load();
  assert.deepEqual(afterSnapshot.snapshot.projects, []);
  assert.deepEqual(afterSnapshot.history, history);
  assert.deepEqual(afterSnapshot.activity, activity);
  primary.saveActivity({ schemaVersion: 1, repositories: {}, status: { requests: 7 } });
  assert.deepEqual(primary.load().activity.status.requests, 7);
  assert.deepEqual(primary.load().history, history);
  await primary.store.exportJson({ dir: join(root, 'src/data') });
  assert.equal((await primary.verify()).ok, true);
  primary.close();
  assert.deepEqual(warnings, []);
});

test('采集器在非 dry 轮次后刷新数据清单，dry 不写', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-manifest-'));
  mkdirSync(join(root, 'src/data'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, value] of Object.entries({
    'github-snapshot.json': { schemaVersion: 1, projects: [] },
    'star-history.json': {},
    'star-activity.json': { schemaVersion: 1, repositories: {}, status: {} },
  })) writeFileSync(join(root, 'src/data', file), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  assert.equal(await writeDataManifest({ root, dry: true, log: () => {}, warn: () => {} }), null);
  assert.equal(existsSync(join(root, 'src/data/data-manifest.json')), false);
  const manifest = await writeDataManifest({ root, log: () => {}, warn: () => {} });
  assert.deepEqual(manifest.files.map(file => file.name), DATA_FILES);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'src/data/data-manifest.json'), 'utf8')), manifest);
  assert.equal(await writeDataManifest({ root: join(root, 'missing'), log: () => {}, warn: () => {} }), null, '清单写入失败只告警');
});
